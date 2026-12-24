/**
 * ReGBY wire protocol - the single source of truth for the encrypted DM shapes
 * exchanged between the app and this middleman, mirroring `utils/regby.ts` in
 * the wallet app.
 *
 * ReGBY is a transport: it carries one peer's content to another behind an
 * eight-digit code, then pairs the two peers. The content is opaque here -
 * any text, empty included, only bytes are refused. Judging it (a `defito://`
 * invoice, say) is the RECIPIENT's job, never this server's.
 *
 * Transport is a standard encrypted DM, in either of two specs (`DmSpec`):
 * a NIP-04 **kind 4**, or a NIP-17 gift wrap (kind 1059 around a kind 13 seal
 * around a kind 14 message, see `nip17.ts`). The broker answers every request
 * in the spec it came in, and sends a merchant's notices in the spec of that
 * merchant's code request, stored with the code. Everything below holds for
 * both; in NIP-17 the tags and content sit inside the wrap. Design:
 *   - `content` is the merchant's **raw text** on the code request, the code
 *     reply, the content reply and the delivered notice. No JSON wrapper. It
 *     is never the code. Empty content is `""`, and so is the content of the
 *     redeem request, the conflict notice and every failure. Under NIP-04 the
 *     text is encrypted and an empty one travels raw, never encrypted
 *     (`EMPTY_CONTENT`); under NIP-17 the whole inner message is encrypted, so
 *     the content is plain text inside it.
 *   - the code rides only in the plaintext `CODE_TAG`: the broker sets it on
 *     every reply about a code and reads it from the redeem request.
 *   - the message **intent** rides a plaintext `['i', <intent>]` tag -
 *     single-letter `i` is relay-indexable, so for kind 4 the server
 *     subscribes `#i:INBOUND_INTENTS` and pulls only inbound regby traffic.
 *     A wrap hides its intent, so every wrap to the broker is read.
 *   - replies carry `['e', <request-event-id>]` (Nostr-native reply linkage)
 *     so the client matches a reply to the request it published - no in-band
 *     correlation id needed.
 *   - a failure reply names the outcome in its intent (`FAILURE_INTENT`,
 *     e.g. `regby_code_expired`) and carries empty `content` and no pairing
 *     tag. Empty content alone means nothing: a success may carry empty
 *     content too, so the client reads the intent first.
 *   - relay retention is bounded by NIP-40 `['expiration', unixSec]`.
 *
 * Tags are authenticated: by the event signature under NIP-04, by the seal's
 * signature under NIP-17. Under NIP-04 only the content is private and the
 * code is readable by relays in `CODE_TAG`; under NIP-17 relays see only the
 * wrap's recipient.
 */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { giftWrap } from './nip17.ts';
import { nowSeconds } from './time.ts';

/** NIP-04 encrypted DM kind: NIP-04 envelope and NIP-04 ciphertext. */
export const REGBY_KIND = 4;

/** The two DM specs ReGBY rides, in the order they were adopted. */
export const DM_SPECS = ['nip04', 'nip17'] as const;
export type DmSpec = (typeof DM_SPECS)[number];

/** How each spec is named to people: logs, reports, docs. */
export const SPEC_LABEL: Record<DmSpec, string> = { nip04: 'NIP-04', nip17: 'NIP-17' };

/**
 * Empty content on the wire, in both directions: sent as-is, never encrypted,
 * and read back as empty without a decrypt. NIP-04 of `""` would still be a
 * full ciphertext block, so a raw `""` is what lets anyone see "no content".
 */
export const EMPTY_CONTENT = '';

/** Codes are exactly eight decimal digits. */
export const REGBY_CODE_RE = /^\d{8}$/;

/**
 * Decrypted content that is bytes, not text. NIP-04 decrypt decodes UTF-8
 * leniently (nostr-tools' non-fatal `TextDecoder`), so encrypted bytes never
 * fail: they arrive as a string with `U+FFFD` where a byte sequence was not
 * valid UTF-8, and NULs and other C0 controls pass through. Either is treated
 * as bytes. That also catches a wrong-key decrypt that happens to pass PKCS7
 * padding (about 1 in 256).
 *
 * The C0 range minus the whitespace controls (tab, LF, VT, FF, CR), which are
 * text, plus `U+FFFD`. It applies to the RAW characters only: an escaped `%00`
 * is text, and the recipient's to judge.
 */
const BINARY_RE = /[\u0000-\u0008\u000E-\u001F\uFFFD]/;

/**
 * Upper bound on decrypted content, raw characters, checked before anything
 * costlier. Not what fits on a relay: `fitsRelays` decides that, and allows
 * far less.
 */
export const MAX_CONTENT_LENGTH = 4096;

/** The DM relays refuse an event whose JSON is longer than this, in bytes
 *  (`blocked: event exceeds size limit`), probed 2026-11-29. */
export const RELAY_MAX_EVENT_BYTES = 4096;

/** The furthest NIP-40 expiration the spec allows on a request or reply. Our
 *  own limit: the DM relays take a later one. */
export const MAX_EXPIRY_SECONDS = 72 * 60 * 60;

/**
 * The DM relays REJECT any write without a `client` tag
 * (`invalid: missing required tag: client`), so every event we publish carries
 * one. The app tags its own events the same way (`clientTag()` in the app's
 * `config/nostr.ts`).
 */
export const CLIENT_TAG: string[] = ['client', 'regby-middleware'];

/** Intent tag key. */
export const INTENT_TAG = 'i';

/** The first value of the first `name` tag. */
export function tagValue(tags: readonly string[][], name: string): string | undefined {
  return tags.find((tag) => tag[0] === name)?.[1];
}

/**
 * The tags the relays read and enforce, in either spec: on the kind 4 itself,
 * or on the wrap around a NIP-17 message.
 */
export function relayTags(expiresAt: number): string[][] {
  return [['expiration', String(expiresAt)], CLIENT_TAG];
}

/** Inbound intents as a value list. Feeds the relay `#i` subscription filter
 *  and `extractIntent`, so the type and the runtime check cannot drift. */
export const INBOUND_INTENTS = ['request_regby_code', 'request_regby_content'] as const;

/** The two intents the middleman accepts from clients. */
export type InboundIntent = (typeof INBOUND_INTENTS)[number];

/** The success intent that answers each inbound request. */
export const REPLY_INTENT = {
  request_regby_code: 'regby_code',
  request_regby_content: 'regby_content',
} as const satisfies Record<InboundIntent, string>;

/**
 * The intent of every failure reply, sent with empty content. `busy` answers a
 * `request_regby_code` (no free code to mint), the rest a
 * `request_regby_content`, one per state of the code (see `store.ts`): used by
 * another pubkey inside its minute, lapsed (used or not), held back from
 * reuse, unknown. The app must know each one: an intent it does not recognise
 * never matches its pending request, so a new failure needs an app release
 * first. Pinned against the app's `utils/regby.ts` by the parity test in
 * `protocol.test.ts`.
 */
export const FAILURE_INTENT = {
  notFound: 'regby_code_not_found',
  expired: 'regby_code_expired',
  redeemed: 'regby_code_already_redeemed',
  locked: 'regby_code_locked',
  busy: 'regby_code_busy',
} as const;

/**
 * Unsolicited notice to the MERCHANT that their code was redeemed (content = the
 * content the customer received, `e` = the merchant's own `request_regby_code`
 * event, `to` = that customer). Sent once per code, not again when the same
 * customer fetches the content again. "Delivered" means the server released the
 * content and used up the code, not that the customer's reply reached a relay.
 * Not a reply to the merchant's latest message, so it has its own intent: an
 * app that predates it drops an unknown intent instead of reading it as a
 * second `regby_code`.
 */
export const CONTENT_DELIVERED_INTENT = 'regby_content_delivered';

/**
 * A conflict: a customer sent a code inside its validity after ANOTHER pubkey
 * redeemed it. A notice to the MERCHANT only (`e` = their own
 * `request_regby_code`, empty content, no `to`), once per distinct customer
 * pubkey; the refused customer gets the plain `regby_code_already_redeemed`
 * failure. Whoever got the content may have read the code off a screen and
 * beaten the real customer to it, so the merchant's app must show it as a
 * warning, not a routine notice. The wording is the app's own: the broker
 * sends no text, as on a failure.
 */
export const CONFLICT_INTENT = 'regby_conflict';

export type FailureIntent = (typeof FAILURE_INTENT)[keyof typeof FAILURE_INTENT];

/** Every intent the middleman emits. */
export type OutboundIntent =
  | (typeof REPLY_INTENT)[InboundIntent]
  | FailureIntent
  | typeof CONTENT_DELIVERED_INTENT
  | typeof CONFLICT_INTENT;

/**
 * Plaintext tags naming the counterparty by hex pubkey (as `p` does), so each
 * side learns who the server paired them with: `from` (the merchant) on the
 * customer's `regby_content`, `to` (the customer) on the merchant's
 * `regby_content_delivered`. Under NIP-04 they are NOT encrypted, unlike the
 * content, and stay private only because the DM relays serve a kind 4 to its
 * author and recipient alone (docs/protocol.md, "Read access"). Under NIP-17
 * they travel inside the wrap.
 */
export const FROM_TAG = 'from';
export const TO_TAG = 'to';

/**
 * Plaintext tag carrying the code, the only place it travels: on every reply
 * about one (all but `regby_code_busy`, where none was minted), and on the
 * `request_regby_content`, where it is required and is what the broker reads.
 * Under NIP-04 it is NOT encrypted: safe only on relays that serve a kind 4 to
 * its author and recipient alone, since on a public relay any subscriber could
 * race the customer to a live code. Under NIP-17 it travels inside the wrap.
 */
export const CODE_TAG = 'regby_code';

/** A validated inbound message: a merchant code request, or a customer redeem. */
export type InboundMessage =
  | { intent: 'request_regby_code'; content: string }
  | { intent: 'request_regby_content'; code: string };

/**
 * Outcome of parsing an inbound request.
 *  - `ok`       → a message to dispatch. Any text that fits is a valid
 *    `request_regby_code`.
 *  - `silent`   → dropped without a reply: a redeem without an eight-digit code
 *    in its `CODE_TAG`.
 *  - `binary`   → the decrypted content is bytes, not text (an image, a file, a
 *    wrong-key decrypt).
 *  - `too-long` → a text some reply carrying it could not fit on the relays
 *    (`fitsRelays`).
 * `binary` and `too-long` are dropped like `silent`, kept apart so operators
 * can see them in the log.
 */
export type ParseFailure = 'silent' | 'binary' | 'too-long';

export type ParseResult = { ok: true; message: InboundMessage } | { ok: false; reason: ParseFailure };

/**
 * Read the inbound intent from an event's tags. Returns the first recognised
 * `['i', 'request_regby_code' | 'request_regby_content']`, or null when
 * absent/unknown. Outbound intents are NOT accepted here, so an echoed-back
 * reply never enters processing.
 */
export function extractIntent(tags: string[][]): InboundIntent | null {
  for (const tag of tags) {
    if (tag[0] !== INTENT_TAG) continue;
    const match = INBOUND_INTENTS.find((intent) => intent === tag[1]);
    if (match) return match;
  }
  return null;
}

/**
 * The tags every reply opens with, in either spec: its recipient, the request
 * it answers in `e`, its intent. The code, `from` and `to` follow. One builder
 * for `reply` and for `fitsRelays`, so the size check measures what is sent.
 */
export function replyHead(recipient: string, requestId: string, intent: OutboundIntent): string[][] {
  return [['p', recipient], ['e', requestId], [INTENT_TAG, intent]];
}

/**
 * JSON bytes of the largest reply carrying `content`: `regby_content_delivered`
 * as a NIP-17 wrap, the longest intent with the code and `to` tags, encrypted
 * twice. Built with a throwaway key; only the lengths matter.
 */
function largestReplyBytes(content: string): number {
  const key = generateSecretKey();
  const pubkey = getPublicKey(key);
  const now = nowSeconds();
  const tags = [...replyHead(pubkey, pubkey, CONTENT_DELIVERED_INTENT), [CODE_TAG, '00000000'], [TO_TAG, pubkey]];
  const wrap = giftWrap({ created_at: now, tags, content }, key, pubkey, pubkey, relayTags(now));
  return Buffer.byteLength(JSON.stringify(wrap));
}

/**
 * The most JSON bytes a text may take for its largest reply to fit the relays.
 * That reply's size depends on nothing but this length (keys, ids and stamps
 * are fixed width; NIP-44 pads in steps but never shrinks), so it is found
 * once, by bisection, instead of building a wrap for every code request: that
 * would cost six curve operations per request, ahead of the global mint limit.
 */
const MAX_TEXT_JSON_BYTES = ((): number => {
  let fits = 0;
  let fails = RELAY_MAX_EVENT_BYTES;
  while (fails - fits > 1) {
    const mid = Math.floor((fits + fails) / 2);
    if (largestReplyBytes('x'.repeat(mid)) <= RELAY_MAX_EVENT_BYTES) fits = mid;
    else fails = mid;
  }
  // `JSON.stringify` of `fits` ASCII letters adds the two quotes.
  return fits + 2;
})();

/**
 * Whether every reply carrying `content` fits the relays (`RELAY_MAX_EVENT_BYTES`),
 * in either spec. A code is minted before anyone knows the customer's spec,
 * and a reply refused for its size would come after the code is spent, so the
 * largest carrier decides for all. Measured as the relays measure it, in JSON
 * bytes, so line breaks, quotes and non-ASCII text count for what they take.
 */
export function fitsRelays(content: string): boolean {
  return Buffer.byteLength(JSON.stringify(content)) <= MAX_TEXT_JSON_BYTES;
}

/**
 * Read the decrypted content of a `request_regby_code` (see `ParseResult`).
 * Only the envelope is checked - bytes, size - never what the content says:
 * that is the recipient's to judge.
 */
export function parseCodeRequest(content: string): ParseResult {
  if (BINARY_RE.test(content)) return { ok: false, reason: 'binary' };
  if (content.length > MAX_CONTENT_LENGTH || !fitsRelays(content)) return { ok: false, reason: 'too-long' };
  return { ok: true, message: { intent: 'request_regby_code', content } };
}

/**
 * Read a `request_regby_content` from its tags alone: the code is the first
 * `CODE_TAG`, trimmed. The content is empty by protocol and never read, so it
 * needs no decrypt.
 */
export function parseRedeem(tags: string[][]): ParseResult {
  const code = tagValue(tags, CODE_TAG)?.trim();
  if (code === undefined || !REGBY_CODE_RE.test(code)) return { ok: false, reason: 'silent' };
  return { ok: true, message: { intent: 'request_regby_content', code } };
}
