/**
 * Nostr transport: relay pool, both DM specs, and regby event build/publish.
 * The middleman secret key never leaves this module's closure.
 *
 * Two specs, one per request (`DmSpec`): a NIP-04 kind 4, or a NIP-17 gift
 * wrap (`nip17.ts`). A reply goes out in the spec its target names, so a
 * client is always answered in the spec it speaks. A NIP-17 reply is also
 * wrapped for the broker's own key, as NIP-17 asks of every sender; that copy
 * comes back on the broker's subscription and is dropped here by id.
 *
 * NIP-04 is unauthenticated (AES-256-CBC, no MAC), so a successful decrypt is
 * NOT evidence of who wrote the ciphertext. A kind 4's authorship rests on the
 * event signature, which the pool verifies, plus the `p`-tag filter. A NIP-17
 * request's rests on its seal's signature, checked in `openGiftWrap`. Nothing
 * here may treat "it decrypted" as "the sender is who they claim".
 */
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import { type EventTemplate, finalizeEvent, type VerifiedEvent } from 'nostr-tools/pure';
import { nip04 } from 'nostr-tools';
import type { Event, Filter } from 'nostr-tools';
import WebSocket from 'ws';
import {
  CLIENT_TAG,
  EMPTY_CONTENT,
  REGBY_KIND,
  INBOUND_INTENTS,
  relayTags,
  replyHead,
  type DmSpec,
  type OutboundIntent,
} from './protocol.ts';
import { GIFT_WRAP_KIND, giftWrapWithCopy, openGiftWrap } from './nip17.ts';
import { BoundedMap } from './bounded-map.ts';
import { DeletionQueue } from './deletion-queue.ts';
import { nowSeconds } from './time.ts';
import { errorMessage, logger } from './logger.ts';

/** NIP-09 deletion request kind. */
const DELETION_KIND = 5;

/** Max `e` refs per deletion event - chunk larger batches across events. */
const MAX_DELETE_REFS = 500;

/**
 * Sender copies remembered so they skip the unwrap budget when the relays echo
 * them back. A copy only comes back while a subscription's `since` covers it,
 * minutes at most, so this is far past any real reply rate; one evicted early
 * is still unwrapped and dropped, as it is not addressed to the broker.
 */
const OWN_COPIES_MAX = 10_000;

// nostr-tools' SimplePool needs a WebSocket implementation in Node.
useWebSocketImplementation(WebSocket);

export interface ReplyTarget {
  /** Pubkey to encrypt + address the reply to. */
  recipientPubkey: string;
  /** Id of the request this reply answers - goes in the `e` tag. */
  requestEventId: string;
  /** The spec the reply is sent in: the request's own, or for a merchant notice the code request's. */
  spec: DmSpec;
}

/** A request as the broker reads it, whichever spec carried it. */
export interface InboundRequest {
  spec: DmSpec;
  /** What replies name in `e`: the kind 4's id, or the NIP-17 inner message's. */
  id: string;
  /** The verified sender: the kind 4's signer, or the seal's (who wrote the inner message). */
  pubkey: string;
  /** The sender's own time: the kind 4's, or the inner message's. */
  createdAt: number;
  tags: string[][];
  /** NIP-04 ciphertext (or a raw `""`), or NIP-17 plain text: read it through `open`. */
  content: string;
}

/** A kind 4 as a request: its signature, already verified by the pool, is the sender's. */
export function kind4Request(event: Event): InboundRequest {
  return {
    spec: 'nip04',
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    tags: event.tags,
    content: event.content,
  };
}

export interface ReplyOptions {
  /** Plaintext tags appended after the standard ones. */
  extraTags?: readonly string[][];
  /**
   * Unix seconds for `created_at`, which also anchors the NIP-40 expiration.
   * Defaults to now. Set when the stamp carries meaning: a customer's reply
   * listing before the merchant notice it causes, and a code's notices in
   * arrival order.
   */
  createdAt?: number;
}

export interface ReGBYTransport {
  /**
   * Subscribe to inbound events addressed to the middleman: regby kind 4s and
   * every gift wrap (a wrap's kind and intent only show once it is opened).
   */
  subscribe(onEvent: (event: Event) => void): { close: () => void };
  /**
   * Encrypt + sign + publish a raw-content reply of `intent` to a target, in
   * the target's spec (see `ReplyOptions`). Resolves true when at least one
   * relay accepted it; relay failures resolve false rather than reject. A
   * NIP-17 reply's sender copy follows once the reply is out, best effort and
   * not awaited, so it never delays the next message in a flow.
   */
  reply(target: ReplyTarget, intent: OutboundIntent, content: string, options?: ReplyOptions): Promise<boolean>;
  /** Open a gift wrap into the request it carries; null when it fails any check (see `openGiftWrap`). */
  unwrap(wrap: Event): InboundRequest | null;
  /** A request's content as plain text: NIP-04 decrypted, NIP-17 as it is. Throws when it does not decrypt. */
  open(request: InboundRequest): string;
  /** Publish NIP-09 deletions for our reply events whose expiry has passed. */
  purgeExpired(): Promise<void>;
  close(): void;
}

interface Rejection {
  relay: string;
  reason: string;
}

/**
 * Per-relay rejection reasons from a `pool.publish` settle. A relay's OK:false
 * message, an AUTH refusal, or a socket failure all land here - without them an
 * `accepted: 0` publish says nothing about why.
 */
function collectRejections(results: PromiseSettledResult<unknown>[], relays: string[]): Rejection[] {
  return results.flatMap((r, i) =>
    r.status === 'rejected'
      ? [{ relay: relays[i] ?? 'unknown', reason: errorMessage(r.reason) }]
      : [],
  );
}

export function createTransport(
  secretKey: Uint8Array,
  publicKey: string,
  relays: string[],
  eventExpirySeconds: number,
): ReGBYTransport {
  // Ping is on so a socket the relay (or a NAT in between) dropped silently is
  // noticed and closed, instead of swallowing every REQ/EVENT written to it for
  // the life of the process. Reconnect stays off: the subscription's resubscribe
  // timer already re-opens a closed relay, and a second reconnect path racing
  // `ensureRelay` for the same URL would buy nothing but two sockets.
  const pool = new SimplePool({ enablePing: true });
  const deletions = new DeletionQueue();
  const ownCopies = new BoundedMap<string, true>(OWN_COPIES_MAX);

  // The DM relays gate write (and may gate read) operations behind NIP-42 AUTH.
  // On a relay's `auth-required` challenge, sign its kind-22242 template with the
  // middleman key so publish/subscribe is authorised. Fires only on an actual
  // challenge - an open relay never invokes it, so this is safe if AUTH is off.
  const onauth = (evt: EventTemplate): Promise<VerifiedEvent> =>
    Promise.resolve(finalizeEvent(evt, secretKey));

  // AUTH must complete BEFORE the first REQ/EVENT, not merely be reachable.
  // nostr-tools sends a subscription's REQ (and a publish's EVENT) the moment
  // the socket opens and only auths reactively, when the relay's `AUTH` frame
  // arrives (abstract-relay `case "AUTH"`). The two DM relays refuse an
  // unauthenticated kind-4 read differently, and only one of the refusals is
  // recoverable on its own:
  //   - dm1 (ORLY) CLOSEs the sub with `auth-required:`, which nostr-tools
  //     answers by authing and re-issuing the REQ internally.
  //   - dm2 (nostr-rs-relay) returns a plain EOSE with zero events. No error,
  //     no CLOSED - so nothing tells nostr-tools to redo the REQ and the
  //     subscription stays deaf for the life of that connection.
  // Waiting for the challenge and awaiting `relay.auth` first makes both
  // behave. `connect()` clears `challenge`/`authPromise` per connection and
  // `auth()` returns the in-flight promise, so this is idempotent and cheap
  // once authed.
  const AUTH_WAIT_MS = 3_000;
  const AUTH_POLL_MS = 50;

  // EVERY relay step is bounded, because an unbounded one hung replies in
  // production: requests arrived and codes were minted, but no reply was ever
  // published and nothing was logged. `ensureRelay` used to be called with no
  // connection timeout, and `connect()` hands any later caller the same
  // in-flight `connectionPromise` whatever timeout THAT caller asked for, so a
  // socket whose handshake never completed stalled every auth and publish on
  // that relay. `relay.auth` is memoised the same way and never settles if its
  // signer throws. And since a reply waited on all relays before publishing to
  // any, one stuck relay silenced the healthy one too.
  const CONNECT_TIMEOUT_MS = 5_000;
  const AUTH_SETTLE_MS = 8_000;
  const PUBLISH_SETTLE_MS = 15_000;

  /** Rejects with `reason` if `promise` has not settled within `ms`. */
  const within = async <T>(promise: Promise<T>, ms: number, reason: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(reason)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // A timed-out auth or publish means the socket's memoised promises are dead,
  // and only a fresh connection clears them. Closing drops it from the pool so
  // the next `ensureRelay` builds a new one.
  const dropRelay = (url: string, reason: string): void => {
    logger.warn('Dropping wedged relay socket', { relay: url, reason });
    pool.close([url]);
  };

  // `relay.challenge` is private in nostr-tools' types, so poll `auth()` itself:
  // before the challenge lands it throws "can't perform auth, no challenge was
  // received", which is a retry, not a failure.
  const isMissingChallenge = (err: unknown): boolean =>
    err instanceof Error && err.message.includes('no challenge');

  const authenticateRelay = async (url: string): Promise<void> => {
    const relay = await pool.ensureRelay(url, { connectionTimeout: CONNECT_TIMEOUT_MS });
    const deadline = Date.now() + AUTH_WAIT_MS;
    for (;;) {
      try {
        await within(relay.auth(onauth), AUTH_SETTLE_MS, 'relay auth never settled');
        return;
      } catch (err) {
        if (err instanceof Error && err.message === 'relay auth never settled') {
          dropRelay(url, err.message);
          throw err;
        }
        if (!isMissingChallenge(err)) throw err;
        // Still no challenge by the deadline: an open relay (AUTH never
        // offered) or one too slow. Proceed unauthenticated rather than stall
        // the broker - a gated relay then refuses, and the caller logs it.
        if (Date.now() >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, AUTH_POLL_MS));
      }
    }
  };

  const ensureAuthed = async (): Promise<void> => {
    const results = await Promise.allSettled(relays.map(authenticateRelay));
    const failures = collectRejections(results, relays);
    if (failures.length > 0) logger.warn('Relay AUTH failed', { failures });
  };

  /**
   * Auth then publish on ONE relay, bounded end to end. Each relay runs this
   * independently, so a stuck relay costs only its own copy of the event.
   */
  const publishToRelay = async (url: string, event: VerifiedEvent): Promise<string> => {
    // An auth failure is not fatal here: publish anyway and let the relay's
    // own refusal be the reason we report.
    await authenticateRelay(url).catch((err: unknown) => {
      logger.warn('Relay AUTH failed', { relay: url, reason: errorMessage(err) });
    });
    const [attempt] = pool.publish([url], event, { onauth });
    if (!attempt) throw new Error('no publish attempt');
    let reason: string;
    try {
      reason = await within(attempt, PUBLISH_SETTLE_MS, 'publish never settled');
    } catch (err) {
      if (err instanceof Error && err.message === 'publish never settled') dropRelay(url, err.message);
      throw err;
    }
    // nostr-tools RESOLVES a relay it could not connect to with this string
    // rather than rejecting, which would otherwise count as an acceptance.
    if (reason.startsWith('connection failure')) throw new Error(reason);
    return reason;
  };

  const publishToAll = (event: VerifiedEvent): Promise<PromiseSettledResult<string>[]> =>
    Promise.allSettled(relays.map((url) => publishToRelay(url, event)));

  /** `publishToAll`, logged at debug as `message` with `fields`, how many relays took it and why the rest refused. */
  const publishLogged = async (
    event: VerifiedEvent,
    message: string,
    fields: Record<string, unknown>,
  ): Promise<{ accepted: number; rejections: Rejection[] }> => {
    const results = await publishToAll(event);
    const accepted = results.filter((r) => r.status === 'fulfilled').length;
    const rejections = collectRejections(results, relays);
    logger.debug(message, { ...fields, accepted, ...(rejections.length > 0 ? { rejections } : {}) });
    return { accepted, rejections };
  };

  // No conversation-key cache under NIP-04: `nip04.encrypt`/`decrypt` take the
  // secret key and the peer pubkey and do the ECDH internally, with no API for
  // a precomputed key. That is one ECDH per message rather than one per peer -
  // paid deliberately rather than worked around, since the alternative is
  // assembling the cipher here by hand.

  // Publish NIP-09 kind-5 deletions for `ids`, chunked one event per batch.
  const deleteEventIds = async (ids: string[]): Promise<void> => {
    for (let i = 0; i < ids.length; i += MAX_DELETE_REFS) {
      const batch = ids.slice(i, i + MAX_DELETE_REFS);
      const event = finalizeEvent(
        {
          kind: DELETION_KIND,
          created_at: nowSeconds(),
          tags: [['k', String(REGBY_KIND)], ...batch.map((id) => ['e', id]), CLIENT_TAG],
          content: 'regby expired',
        },
        secretKey,
      );
      await publishLogged(event, 'Published deletion', { count: batch.length });
    }
  };

  return {
    subscribe(onEvent) {
      // A single long-lived REQ goes deaf when a relay drops the idle
      // connection - nostr-tools won't re-establish it. So we re-subscribe on a
      // timer (which re-opens any dropped relay socket). The new REQ uses an
      // overlapping `since` so no event falls in the gap; re-delivered events
      // are filtered by the broker's seen-id set, so the overlap can't
      // double-mint. Open the replacement before closing the old one.
      const RESUB_INTERVAL_MS = 120_000;
      const OVERLAP_SECONDS = Math.floor(RESUB_INTERVAL_MS / 1000) + 15;

      // A sender copy is addressed to the broker, so it matches the wrap
      // filter; its id alone marks it, before any decrypt.
      const deliver = (event: Event): void => {
        if (!ownCopies.has(event.id)) onEvent(event);
      };

      // One REQ per spec, same `since`: ReGBY wraps carry the real time (see
      // `nip17.ts`). A wrap hides its intent, so all of ours are read.
      const openSub = (since: number, initial: boolean): { close: () => void } => {
        const filters: Filter[] = [
          { kinds: [REGBY_KIND], '#p': [publicKey], '#i': [...INBOUND_INTENTS], since },
          { kinds: [GIFT_WRAP_KIND], '#p': [publicKey], since },
        ];
        logger[initial ? 'info' : 'debug']('Subscribing', { relays, since });
        const subs = filters.map((filter) =>
          pool.subscribeMany(relays, filter, {
            onauth,
            onevent: deliver,
            oneose: () => logger.debug('Relays reached end of stored events', { kind: filter.kinds?.[0] }),
          }),
        );
        return { close: () => subs.forEach((sub) => sub.close()) };
      };

      let current: { close: () => void } | null = null;
      let closed = false;

      // `since` is stamped BEFORE the AUTH wait so an event that arrives while
      // we are authenticating is still delivered as a stored event.
      const startedAt = nowSeconds();
      void ensureAuthed().then(() => {
        if (closed) return;
        current = openSub(startedAt, true);
      });

      const timer = setInterval(() => {
        void ensureAuthed().then(() => {
          if (closed) return;
          const next = openSub(nowSeconds() - OVERLAP_SECONDS, false);
          current?.close();
          current = next;
        });
      }, RESUB_INTERVAL_MS);
      timer.unref?.();

      return {
        close: () => {
          closed = true;
          clearInterval(timer);
          current?.close();
        },
      };
    },

    unwrap(wrap) {
      const rumor = openGiftWrap(wrap, secretKey, publicKey);
      if (rumor === null) return null;
      return {
        spec: 'nip17',
        id: rumor.id,
        pubkey: rumor.pubkey,
        createdAt: rumor.created_at,
        tags: rumor.tags,
        content: rumor.content,
      };
    },

    open(request) {
      // NIP-17 content was decrypted with the wrap. A kind 4's is keyed by
      // its author, whose signature the pool verified; a decrypt that succeeds
      // says only that the writer held the ECDH secret (see this module's note).
      if (request.spec === 'nip17' || request.content === EMPTY_CONTENT) return request.content;
      return nip04.decrypt(secretKey, request.pubkey, request.content);
    },

    async reply(target, intent, content, { extraTags = [], createdAt = nowSeconds() } = {}) {
      // Raw outbound content before encryption (the carried content). Debug only.
      logger.debug('Outbound plaintext', {
        intent,
        spec: target.spec,
        to: target.recipientPubkey.slice(0, 12),
        content,
      });
      const expiresAt = createdAt + eventExpirySeconds;
      const head = replyHead(target.recipientPubkey, target.requestEventId, intent);
      let event: VerifiedEvent;
      let copy: VerifiedEvent | null = null;
      if (target.spec === 'nip17') {
        // Relays see only the wrap's tags: the recipient, the expiry they
        // enforce, and the `client` tag they require on every write. A wrap is
        // signed by a one-time key, so it can't be deleted by NIP-09 later;
        // its expiry alone removes it.
        const wrapped = giftWrapWithCopy(
          { created_at: createdAt, tags: [...head, ...extraTags], content },
          secretKey,
          publicKey,
          target.recipientPubkey,
          relayTags(expiresAt),
        );
        event = wrapped.wrap;
        copy = wrapped.copy;
      } else {
        const ciphertext =
          content === EMPTY_CONTENT ? EMPTY_CONTENT : nip04.encrypt(secretKey, target.recipientPubkey, content);
        event = finalizeEvent(
          { kind: REGBY_KIND, created_at: createdAt, tags: [...head, ...relayTags(expiresAt), ...extraTags], content: ciphertext },
          secretKey,
        );
        // Track for active NIP-09 deletion once the advisory expiry lapses.
        deletions.add(event.id, expiresAt);
      }
      // Same ordering rule as the subscription: a write on these relays is
      // AUTH-gated too, and `publish` neither waits for AUTH nor retries after
      // an `auth-required` OK:false. Auth runs per relay inside `publishToAll`,
      // so a stuck relay cannot hold the reply back from a healthy one.
      const { accepted, rejections } = await publishLogged(event, 'Published reply', {
        intent,
        spec: target.spec,
        to: target.recipientPubkey.slice(0, 12),
        attempted: relays.length,
      });
      if (accepted === 0) {
        // Carry the per-relay reason: a bounced reply is otherwise a silent
        // dead-end for the customer, with no clue whether a relay guard
        // (kind/size/expiry/AUTH/write policy) or a dead socket dropped it.
        logger.warn('Reply accepted by no relay', { intent, spec: target.spec, rejections });
      } else if (copy !== null) {
        // Only for a reply that went out, so it never records a message nobody
        // received; best effort, as store and audit are the broker's record.
        // Remembered first: a relay may echo it before confirming it.
        ownCopies.set(copy.id, true);
        void publishLogged(copy, 'Published sender copy', { intent });
      }
      return accepted > 0;
    },

    async purgeExpired() {
      const due = deletions.takeDue(nowSeconds());
      if (due.length > 0) await deleteEventIds(due);
    },

    close() {
      pool.close(relays);
    },
  };
}
