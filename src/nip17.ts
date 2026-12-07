/**
 * NIP-17 envelope for ReGBY: a kind 14 message, sealed (kind 13, signed by the
 * sender, NIP-44 encrypted to the recipient) and gift wrapped (kind 1059,
 * signed by a one-time key, NIP-44 encrypted again). Relays see only the
 * wrap's recipient; the sender, intent, code and pairing tags travel inside.
 *
 * Built here rather than with nostr-tools' `nip59`, for two reasons:
 *   - its `unwrapEvent` decrypts both layers but checks neither the seal's
 *     signature nor that the seal's signer wrote the inner message, so on its
 *     own anyone could put words in another pubkey's mouth;
 *   - its wraps and seals are backdated up to two days at random, and ReGBY
 *     wraps carry the real time instead: the broker reads wraps with the same
 *     recent-only `since` as kind 4, and the relay sees each wrap arrive
 *     anyway, so backdating would hide little and cost a two-day replay.
 */
import { nip44 } from 'nostr-tools';
import {
  finalizeEvent,
  generateSecretKey,
  getEventHash,
  validateEvent,
  verifyEvent,
  type Event,
  type VerifiedEvent,
} from 'nostr-tools/pure';

export const GIFT_WRAP_KIND = 1059;
const SEAL_KIND = 13;
const CHAT_KIND = 14;

/**
 * Wrap content longer than this is dropped before any decrypt. The relays
 * cap a whole event at 4096 bytes, so no real request comes near it; the
 * bound only stops a flood of huge wraps from costing decrypt time.
 */
const MAX_WRAP_CONTENT = 32_768;

/** The inner kind 14 message, opened and checked. `id` is recomputed, never taken from the sender. */
export interface Rumor {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

/** What a reply's inner message carries; the sender and kind are filled in here. */
export interface RumorTemplate {
  created_at: number;
  tags: string[][];
  content: string;
}

type Unsigned = Omit<Rumor, 'id'>;

/** An unsigned event's fields, typed: what `getEventHash` needs to hash it. */
function isUnsigned(value: unknown): value is Unsigned {
  return validateEvent(value) && Number.isSafeInteger(value.created_at);
}

/** A signed event's shape; whether the signature holds is `verifyEvent`'s to say. */
export function isSignedEvent(value: unknown): value is Event {
  if (!isUnsigned(value)) return false;
  const v = value as unknown as Record<string, unknown>;
  return typeof v.id === 'string' && typeof v.sig === 'string';
}

/** NIP-44 plaintext of `payload` from `senderPubkey`, parsed as JSON; throws on any failure. */
function decryptJson(payload: string, secretKey: Uint8Array, senderPubkey: string): unknown {
  return JSON.parse(nip44.decrypt(payload, nip44.getConversationKey(secretKey, senderPubkey)));
}

function encryptJson(value: unknown, secretKey: Uint8Array, recipientPubkey: string): string {
  return nip44.encrypt(JSON.stringify(value), nip44.getConversationKey(secretKey, recipientPubkey));
}

/** The kind 14 `author` sends for `template`, with its id. */
export function rumorOf(template: RumorTemplate, author: string): Rumor {
  const unsigned: Unsigned = { ...template, kind: CHAT_KIND, pubkey: author };
  return { ...unsigned, id: getEventHash(unsigned) };
}

/**
 * A wrap's two layers, decrypted and shaped like events, with no check of who
 * wrote what: `openGiftWrap` adds those. Null for an oversized or
 * undecryptable layer.
 */
export function unwrapLayers(wrap: Event, secretKey: Uint8Array): { seal: Event; rumor: Rumor } | null {
  // The seal sits inside the wrap's content, so this bounds both layers.
  if (wrap.kind !== GIFT_WRAP_KIND || wrap.content.length > MAX_WRAP_CONTENT) return null;
  try {
    const seal = decryptJson(wrap.content, secretKey, wrap.pubkey);
    if (!isSignedEvent(seal)) return null;
    const inner = decryptJson(seal.content, secretKey, seal.pubkey);
    if (!isUnsigned(inner)) return null;
    const unsigned: Unsigned = {
      pubkey: inner.pubkey,
      created_at: inner.created_at,
      kind: inner.kind,
      tags: inner.tags,
      content: inner.content,
    };
    return { seal, rumor: { ...unsigned, id: getEventHash(unsigned) } };
  } catch {
    return null;
  }
}

/**
 * A gift wrap's inner message, or null for an oversized or undecryptable
 * layer, a seal that is not validly signed, or an inner message that is not
 * kind 14 or was not written by the seal's signer. Says nothing of whom it is
 * addressed to: a sender copy names its recipient, not its holder.
 */
export function openSealed(wrap: Event, secretKey: Uint8Array): Rumor | null {
  const layers = unwrapLayers(wrap, secretKey);
  if (layers === null) return null;
  const { seal, rumor } = layers;
  if (seal.kind !== SEAL_KIND || !verifyEvent(seal)) return null;
  if (rumor.kind !== CHAT_KIND || rumor.pubkey !== seal.pubkey) return null;
  return rumor;
}

/**
 * `openSealed`, and addressed to `publicKey` alone: the inner message of a
 * request to this key, or null. A group message is dropped on purpose: its
 * other recipients have seen it, the code included.
 */
export function openGiftWrap(wrap: Event, secretKey: Uint8Array, publicKey: string): Rumor | null {
  const rumor = openSealed(wrap, secretKey);
  if (rumor === null) return null;
  const recipients = rumor.tags.filter((tag) => tag[0] === 'p');
  if (recipients.length !== 1 || recipients[0]?.[1] !== publicKey) return null;
  return rumor;
}

/**
 * Seal `rumor` with `secretKey` and wrap it for `recipientPubkey`, at the
 * rumor's own time. The seal's signer is taken as the author: passing a rumor
 * that claims someone else builds a forgery, which only a test should want.
 * `wrapTags` go on the wrap, the only tags a relay sees besides the recipient.
 */
export function sealAndWrap(
  rumor: Rumor,
  secretKey: Uint8Array,
  recipientPubkey: string,
  wrapTags: readonly string[][],
): VerifiedEvent {
  const seal = finalizeEvent(
    { kind: SEAL_KIND, created_at: rumor.created_at, tags: [], content: encryptJson(rumor, secretKey, recipientPubkey) },
    secretKey,
  );
  const oneTimeKey = generateSecretKey();
  return finalizeEvent(
    {
      kind: GIFT_WRAP_KIND,
      created_at: rumor.created_at,
      tags: [['p', recipientPubkey], ...wrapTags],
      content: encryptJson(seal, oneTimeKey, recipientPubkey),
    },
    oneTimeKey,
  );
}

/**
 * The kind 14 for `template`, with its wraps' NIP-40 expiration on it too.
 * Relays read it on the wrap; a client that keeps opened messages, a sender
 * copy included, sees only the message. The seal stays bare: NIP-59 wants its
 * tags empty, which outweighs NIP-17's suggestion to repeat it there.
 */
function expiringRumor(template: RumorTemplate, author: string, wrapTags: readonly string[][]): Rumor {
  const expiration = wrapTags.filter((tag) => tag[0] === 'expiration');
  return rumorOf({ ...template, tags: [...template.tags, ...expiration] }, author);
}

/**
 * Seal and wrap a kind 14 message from `secretKey` (whose public key is
 * `senderPubkey`) to `recipientPubkey`. The message also carries `wrapTags`'
 * expiration.
 */
export function giftWrap(
  template: RumorTemplate,
  secretKey: Uint8Array,
  senderPubkey: string,
  recipientPubkey: string,
  wrapTags: readonly string[][],
): VerifiedEvent {
  return sealAndWrap(expiringRumor(template, senderPubkey, wrapTags), secretKey, recipientPubkey, wrapTags);
}

/**
 * One kind 14 message wrapped twice, as NIP-17 asks of every sender: `wrap`
 * for the recipient and `copy` for the sender's own key, each under its own
 * one-time key. Both open to the same message, id and expiration included.
 */
export function giftWrapWithCopy(
  template: RumorTemplate,
  secretKey: Uint8Array,
  senderPubkey: string,
  recipientPubkey: string,
  wrapTags: readonly string[][],
): { wrap: VerifiedEvent; copy: VerifiedEvent } {
  const rumor = expiringRumor(template, senderPubkey, wrapTags);
  return {
    wrap: sealAndWrap(rumor, secretKey, recipientPubkey, wrapTags),
    copy: sealAndWrap(rumor, secretKey, senderPubkey, wrapTags),
  };
}
