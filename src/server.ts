/**
 * ReGBY broker. Wires the transport, store, and rate limiter together and
 * dispatches inbound events:
 *   request_regby_code    → mint a code, reply `i:regby_code` (content = the
 *                           merchant's own content back)
 *   request_regby_content → read the code from `CODE_TAG`, reply
 *                           `i:regby_content` (content = the stored content,
 *                           single-use, served again to the same customer
 *                           inside its minute) and tell the merchant
 *                           `i:regby_content_delivered` (the stored content).
 *                           Any other customer inside the minute gets
 *                           `i:regby_code_already_redeemed`, and the merchant
 *                           `i:regby_conflict` (empty content, no `to`), once
 *                           per such customer. The delivered notice is tagged
 *                           `to` = the customer who got the content.
 * Content is opaque: never judged here, only carried (see `protocol.ts`).
 * A failure replies with its own `FAILURE_INTENT` and empty content. Every
 * reply links to the request via the `e` tag, and every reply about a code
 * names it in `CODE_TAG`, the only place the code travels.
 *
 * Requests arrive in either DM spec, NIP-04 or NIP-17 (see `nostr.ts`). The
 * spec never changes the outcome, only the envelope: a reply goes out in its
 * request's spec, a merchant notice in the spec of the merchant's code
 * request, stored with the code.
 */
import type { Event } from 'nostr-tools';
import type { Config } from './config.ts';
import {
  createTransport,
  kind4Request,
  type InboundRequest,
  type ReGBYTransport,
  type ReplyOptions,
  type ReplyTarget,
} from './nostr.ts';
import { GIFT_WRAP_KIND } from './nip17.ts';
import {
  RotatingCodeStore,
  type CodeStoreLike,
  type MerchantNotice,
  type RedeemFailureReason,
} from './store.ts';
import { RateLimiter } from './rate-limit.ts';
import { Blacklist } from './blacklist.ts';
import { BoundedMap } from './bounded-map.ts';
import { nowSeconds } from './time.ts';
import {
  CODE_TAG,
  CONFLICT_INTENT,
  CONTENT_DELIVERED_INTENT,
  EMPTY_CONTENT,
  extractIntent,
  FROM_TAG,
  parseCodeRequest,
  parseRedeem,
  FAILURE_INTENT,
  REPLY_INTENT,
  TO_TAG,
  type FailureIntent,
  type InboundIntent,
  type InboundMessage,
  type OutboundIntent,
  type ParseFailure,
  type ParseResult,
} from './protocol.ts';
import { HttpAuditSink, NO_AUDIT, type AuditEntry, type AuditSink } from './audit-sender.ts';
import { errorMessage, logger } from './logger.ts';

/** What a call site adds to an audit record; the target supplies the rest. */
type AuditFields = Omit<AuditEntry, 'pubkey' | 'requestEvent' | 'spec'>;

/** Log line for each request dropped without a reply that operators should see. */
const DROP_LOG: Record<Exclude<ParseFailure, 'silent'>, string> = {
  binary: 'Binary content - dropping',
  'too-long': 'Text too long for the relays - dropping',
};

/** Remember processed event ids so a relay re-delivery can't double-mint. */
const SEEN_MAX = 50_000;

/** Reply intent per redeem refusal, each sent with empty content (see `FAILURE_INTENT`). */
const REDEEM_REFUSAL: Record<RedeemFailureReason, FailureIntent> = {
  redeemed: FAILURE_INTENT.redeemed,
  expired: FAILURE_INTENT.expired,
  locked: FAILURE_INTENT.locked,
  'not-found': FAILURE_INTENT.notFound,
};

/**
 * Refusals that count as a guess toward the blacklist: a number no live code
 * holds. `locked` counts too - a real customer does not type a code over an
 * hour old, a guesser landing on a recently issued number does.
 */
const GUESS_REASONS: ReadonlySet<RedeemFailureReason> = new Set(['not-found', 'locked']);

/** Collaborators a test can swap; production builds each from `Config`. */
export interface BrokerDeps {
  transport: ReGBYTransport;
  store: CodeStoreLike;
  auditSink: AuditSink;
}

/** A merchant notice: its intent, content and tags, and what its audit row adds to the code. */
interface MerchantMessage {
  intent: OutboundIntent;
  content: string;
  extraTags: readonly string[][];
  record: Pick<AuditFields, 'content' | 'reason'>;
}

/**
 * The notice about a refused customer. Bare: no content and no `to`, the
 * intent alone is the warning, so its row records no content. Both notices
 * audit as `merchant_notified`, since a sink validates event names against its
 * own build; this one is told apart by `reason`, which is free text.
 */
const CONFLICT_NOTICE: MerchantMessage = {
  intent: CONFLICT_INTENT,
  content: EMPTY_CONTENT,
  extraTags: [],
  record: { reason: 'conflict' },
};

/** Single bucket key for the global (all-sender) limiters. */
const GLOBAL_KEY = 'all';

export class ReGBYBroker {
  private readonly transport: ReGBYTransport;
  private readonly store: CodeStoreLike;
  private readonly limiter: RateLimiter;
  // Aggregate caps across every sender: a per-pubkey limit alone can't bind an
  // attacker who rotates through free, fresh pubkeys (see `Config`).
  private readonly mintLimiter: RateLimiter;
  private readonly redeemLimiter: RateLimiter;
  // Per-sender not-found redeem strikes; exceeding the cap blacklists a guesser.
  private readonly redeemFails: RateLimiter;
  // Gift wraps opened per second, all senders: see `Config.unwrapRateMax`.
  private readonly unwrapLimiter: RateLimiter;
  private readonly blacklist: Blacklist;
  private readonly auditSink: AuditSink;
  private readonly seen = new BoundedMap<string, true>(SEEN_MAX);
  private subscription: { close: () => void } | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: Config,
    deps: Partial<BrokerDeps> = {},
  ) {
    this.transport =
      deps.transport ??
      createTransport(config.secretKey, config.publicKey, config.relays, config.eventExpirySeconds);
    this.store =
      deps.store ??
      new RotatingCodeStore(config.codeTtlSeconds, config.codeRetainSeconds, config.storeMax, config.dbPath);
    this.limiter = new RateLimiter(config.rateMax, config.rateWindowSeconds);
    this.mintLimiter = new RateLimiter(config.mintRateMax, config.mintRateWindowSeconds);
    this.redeemLimiter = new RateLimiter(config.redeemRateMax, config.redeemRateWindowSeconds);
    this.redeemFails = new RateLimiter(config.redeemFailMax, config.redeemRateWindowSeconds);
    this.unwrapLimiter = new RateLimiter(config.unwrapRateMax, 1);
    this.blacklist = new Blacklist(config.blacklistSeconds);
    this.auditSink = deps.auditSink ?? (config.audit ? new HttpAuditSink(config.audit) : NO_AUDIT);
  }

  start(): void {
    this.subscription = this.transport.subscribe((event) => {
      // A throw past the consume (the code already burnt) must cost this one
      // event, not crash the process for every other merchant and customer.
      this.handleEvent(event).catch((err: unknown) => {
        logger.error('Event handling failed', { id: event.id.slice(0, 12), error: errorMessage(err) });
      });
    });
    // Periodic store/limiter/blacklist hygiene + NIP-09 deletion of our expired
    // replies. Codes persist across restarts, so earlier replies stay valid.
    this.sweepTimer = setInterval(() => {
      this.store.sweep();
      for (const l of [this.limiter, this.mintLimiter, this.redeemLimiter, this.redeemFails, this.unwrapLimiter]) {
        l.sweep();
      }
      this.blacklist.sweep();
      void this.transport.purgeExpired();
    }, 60_000);
    this.sweepTimer.unref?.();
    logger.info('Broker started', { pubkey: this.config.publicKey });
  }

  /** Async only for the audit's last flush; everything else closes at once. */
  async stop(): Promise<void> {
    this.subscription?.close();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.transport.close();
    this.store.close();
    await this.auditSink.close();
    logger.info('Broker stopped');
  }

  private markSeen(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.set(id, true); // BoundedMap evicts the oldest id once at capacity.
    return true;
  }

  private async handleEvent(event: Event): Promise<void> {
    // Ignore our own replies and any relay re-delivery of a handled event.
    if (event.pubkey === this.config.publicKey) return;
    if (!this.markSeen(event.id)) return;

    const request = this.read(event);
    if (request === null) return;
    const from = request.pubkey.slice(0, 12);

    // Blacklisted senders are dropped before any further work: a kind 4 before
    // its decrypt, a wrap (whose sender shows only once opened) before parsing.
    if (this.blacklist.blocked(request.pubkey)) {
      logger.debug('Dropped event from blacklisted sender', { from });
      return;
    }

    const intent = extractIntent(request.tags);
    if (intent === null) return;

    if (!this.limiter.allow(request.pubkey)) {
      logger.warn('Rate limited', { from });
      return;
    }

    const parsed = this.parse(intent, request);
    if (parsed === null) return;
    const target: ReplyTarget = { recipientPubkey: request.pubkey, requestEventId: request.id, spec: request.spec };
    if (!parsed.ok) {
      if (parsed.reason !== 'silent') {
        // Bytes, or a text too long for the relays: no reply, nothing stored.
        // Info, not warn: any signer can send either, and a flood must not
        // drown the warn log.
        logger.info(DROP_LOG[parsed.reason], { id: request.id.slice(0, 12), from, intent });
        return;
      }
      logger.debug('Unusable request - dropping', { id: request.id.slice(0, 12), intent });
      return;
    }

    await this.dispatch(target, parsed.message, request.createdAt);
  }

  /**
   * The request an event carries, or null when there is none to answer. A
   * kind 4 is one as it stands. A gift wrap is opened only within the unwrap
   * budget: its sender shows only after both layers are decrypted, so no
   * per-sender limit can act first. Its inner message is the request, so a
   * second wrap around one already handled is a re-delivery too.
   */
  private read(event: Event): InboundRequest | null {
    if (event.kind !== GIFT_WRAP_KIND) return kind4Request(event);
    if (!this.unwrapLimiter.allow(GLOBAL_KEY)) {
      logger.warn('Global unwrap rate limit hit - dropping', { id: event.id.slice(0, 12) });
      return null;
    }
    const request = this.transport.unwrap(event);
    if (request === null) {
      logger.debug('Gift wrap failed to open - dropping', { id: event.id.slice(0, 12) });
      return null;
    }
    if (request.pubkey === this.config.publicKey || !this.markSeen(request.id)) return null;
    return request;
  }

  /**
   * A redeem is read from its `CODE_TAG` alone: its content is empty by
   * protocol, so it is never decrypted. A code request's content is the
   * merchant's text. Null when that content does not decrypt.
   */
  private parse(intent: InboundIntent, request: InboundRequest): ParseResult | null {
    if (intent === 'request_regby_content') return parseRedeem(request.tags);
    let plaintext: string;
    try {
      plaintext = this.transport.open(request);
    } catch {
      logger.debug('Decrypt failed - dropping', { id: request.id.slice(0, 12) });
      return null;
    }
    // Raw decrypted merchant content. Debug only - sensitive.
    logger.debug('Inbound plaintext', { intent, from: request.pubkey.slice(0, 12), plaintext });
    return parseCodeRequest(plaintext);
  }

  /**
   * Clamp a request's `created_at` to the server clock, so a sender's stamp
   * can't be abused where the broker builds on it. A future-dated stamp snaps
   * to now: as a code's TTL anchor it would never expire, and a reply dated
   * past it could land beyond what relays accept. A stale stamp is capped to
   * `now - skew`, which `loadConfig` keeps under the TTL so a code is still
   * live when minted. Within tolerance the sender's value passes through,
   * keeping the POS and server countdowns in sync.
   */
  private clampToClock(createdAt: number): number {
    const now = nowSeconds();
    const skew = this.config.clockSkewSeconds;
    if (createdAt > now + skew) return now;
    if (createdAt < now - skew) return now - skew;
    return createdAt;
  }

  /**
   * A second past the request's (clamped) `created_at`, never before now:
   * clients list by `created_at`, and a NIP-17 chat shows the sender's own
   * copy of the request beside the reply, so a tie can list the reply first.
   */
  private replyTime(requestAt: number): number {
    return Math.max(nowSeconds(), requestAt + 1);
  }

  private async dispatch(
    target: ReplyTarget,
    message: InboundMessage,
    createdAt: number,
  ): Promise<void> {
    const from = target.recipientPubkey.slice(0, 12);
    const requestAt = this.clampToClock(createdAt);
    const replyAt = this.replyTime(requestAt);
    if (message.intent === 'request_regby_code') {
      // No reply past the ceiling: answering would publish one event per
      // flooded request, the very load the ceiling exists to stop.
      if (!this.mintLimiter.allow(GLOBAL_KEY)) {
        logger.warn('Global mint rate limit hit - dropping', { from });
        return;
      }
      const minted = this.store.mint(message.content, requestAt, {
        merchantPubkey: target.recipientPubkey,
        requestEvent: target.requestEventId,
        spec: target.spec,
      });
      if (!minted) {
        logger.warn('Mint failed (store full / no free code)', { size: this.store.size });
        await this.answer(
          target,
          FAILURE_INTENT.busy,
          EMPTY_CONTENT,
          { event: 'regby_busy', content: message.content },
          { createdAt: replyAt },
        );
        return;
      }
      logger.info('Minted code', {
        from,
        expiresAt: minted.expiresAt,
      });
      // The merchant's own content back; the code rides in `CODE_TAG` only.
      await this.answer(
        target,
        REPLY_INTENT.request_regby_code,
        message.content,
        { event: 'code_issued', code: minted.code, content: message.content },
        { createdAt: replyAt },
      );
      return;
    }

    // request_regby_content (redeem, single-use). A global ceiling bounds total
    // guess rate regardless of how many pubkeys an attacker rotates through.
    if (!this.redeemLimiter.allow(GLOBAL_KEY)) {
      logger.warn('Global redeem rate limit hit - dropping', {
        from,
      });
      return;
    }

    // The reply's date goes in, so the merchant notice it causes lists after it.
    const result = this.store.redeem(message.code, target.recipientPubkey, replyAt);
    if (!result.ok) {
      // A guess (see `GUESS_REASONS`) is a miss against the code space. Count
      // strikes per sender and blacklist a persistent guesser; return no reply
      // so the failure isn't an enumeration oracle.
      if (GUESS_REASONS.has(result.reason) && !this.redeemFails.allow(target.recipientPubkey)) {
        this.blacklist.block(target.recipientPubkey);
        logger.warn('Blacklisted sender - repeated code guessing', {
          from,
        });
        this.audit(target, { event: 'blacklisted', code: message.code, reason: 'guessing' });
        return;
      }
      logger.info('Redeem rejected', {
        from,
        reason: result.reason,
      });
      await this.answer(
        target,
        REDEEM_REFUSAL[result.reason],
        EMPTY_CONTENT,
        { event: 'redeem_refused', code: message.code, reason: result.reason },
        { createdAt: replyAt },
      );
      // A refused customer the merchant has not heard of yet: tell the
      // merchant, so they can see their code reached more than one key.
      if (result.reason === 'redeemed' && result.notice) {
        await this.notifyMerchant(result.notice, message.code, CONFLICT_NOTICE);
      }
      return;
    }
    logger.info(result.repeat ? 'Served code again to its customer' : 'Redeemed code', { from });
    // Consume-before-publish is the at-most-once order, so a reply no relay
    // took has already burnt the code: only this customer's retry inside the
    // minute is served again; past it the merchant must re-mint. Surface it,
    // or it looks like user error.
    const delivered = await this.answer(
      target,
      REPLY_INTENT.request_regby_content,
      result.content,
      { event: 'redeem', code: message.code, content: result.content, ...(result.repeat ? { reason: 'repeat' } : {}) },
      {
        extraTags: result.origin ? [[FROM_TAG, result.origin.merchantPubkey]] : [],
        createdAt: replyAt,
      },
    );
    if (!delivered) {
      logger.warn('Code consumed but its reply reached no relay', {
        from,
      });
    }
    // After the customer's reply, on purpose: the customer is the one waiting
    // on screen. Sent whether or not that reply landed: the code is burnt
    // either way, and the merchant must know it is gone to re-mint.
    if (result.notice) {
      await this.notifyMerchant(result.notice, message.code, {
        intent: CONTENT_DELIVERED_INTENT,
        content: result.content,
        extraTags: [[TO_TAG, target.recipientPubkey]],
        record: { content: result.content },
      });
    }
  }

  /**
   * Tell the merchant a customer sent their code, on the thread of their own
   * request: delivered (with the content, `to` the customer) for the one who
   * got it, a bare conflict for each one refused after. Dated the store's
   * `notice.at`, so the notices of a code keep the order their customers
   * arrived in, each listed after the customer's own reply.
   * Sent in the spec the merchant asked for the code in, whatever the customer's.
   */
  private async notifyMerchant(
    notice: MerchantNotice,
    code: string,
    message: MerchantMessage,
  ): Promise<void> {
    const target: ReplyTarget = {
      recipientPubkey: notice.origin.merchantPubkey,
      requestEventId: notice.origin.requestEvent,
      spec: notice.origin.spec,
    };
    const delivered = await this.answer(
      target,
      message.intent,
      message.content,
      { event: 'merchant_notified', code, ...message.record },
      { extraTags: message.extraTags, createdAt: notice.at },
    );
    if (!delivered) {
      logger.warn('Merchant notice reached no relay', {
        to: notice.origin.merchantPubkey.slice(0, 12),
      });
    }
  }

  /**
   * Reply, then record the request with whether the reply reached a relay: one
   * record per answered request (plus one per merchant notice), so a reply no
   * relay took keeps its content and code on record (for a redeem, the code is
   * already burnt). The code tag is derived from the audit fields, so reply and
   * record agree on the code.
   */
  private async answer(
    target: ReplyTarget,
    intent: OutboundIntent,
    content: string,
    fields: AuditFields,
    options: ReplyOptions,
  ): Promise<boolean> {
    const extraTags = options.extraTags ?? [];
    const tags = fields.code ? [[CODE_TAG, fields.code], ...extraTags] : extraTags;
    const delivered = await this.transport.reply(target, intent, content, { ...options, extraTags: tags });
    this.audit(target, { ...fields, delivered });
    return delivered;
  }

  private audit(target: ReplyTarget, fields: AuditFields): void {
    this.auditSink.record({
      ...fields,
      pubkey: target.recipientPubkey,
      requestEvent: target.requestEventId,
      spec: target.spec,
    });
  }
}
