import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from 'nostr-tools';
import { ReGBYBroker } from './server.ts';
import { CodeStore } from './store.ts';
import type { Config } from './config.ts';
import type { InboundRequest, ReGBYTransport, ReplyOptions, ReplyTarget } from './nostr.ts';
import { GIFT_WRAP_KIND } from './nip17.ts';
import { MemoryAudit } from './audit.fixture.ts';
import { testConfig } from './config.fixture.ts';
import {
  CODE_TAG,
  CONFLICT_INTENT,
  CONTENT_DELIVERED_INTENT,
  FROM_TAG,
  TO_TAG,
  type DmSpec,
  type OutboundIntent,
} from './protocol.ts';
import { nowSeconds } from './time.ts';

const BROKER = 'f'.repeat(64);
const MERCHANT = 'a'.repeat(64);
const CUSTOMER = 'c'.repeat(64);
const SECOND_CUSTOMER = 'd'.repeat(64);
const INVOICE =
  'defito://base/0xabc&amount=USDT:1&order_id=9f2c14ab7e5d4083b6a1cc90de3f7721' +
  '&valid_until=1795219200&nostr=npub1e2yuky03caw4ke3zy68lg0fz3r4gkt94hx4fjmlelacyljgyk79svn3eef';

/** Replies to the merchant about a customer, on the thread of their code request. */
const NOTICE_INTENTS: ReadonlySet<OutboundIntent> = new Set([CONTENT_DELIVERED_INTENT, CONFLICT_INTENT]);

/** A test's short id (`'3'`) as a full 64-character event id. */
function eventId(short: string): string {
  return short.repeat(64).slice(0, 64);
}

interface SentReply {
  target: ReplyTarget;
  intent: OutboundIntent;
  content: string;
  extraTags: readonly string[][];
  createdAt: number;
}

/**
 * Content arrives as plaintext: `open` is the identity, so tests speak the
 * protocol directly. A NIP-17 request is a stand-in wrap whose id maps to the
 * request it carries; `unwrap` looks it up, as if both layers had opened.
 */
class FakeTransport implements ReGBYTransport {
  readonly sent: SentReply[] = [];
  /** Who the broker decrypted content from, in order. */
  readonly decryptedFrom: string[] = [];
  /** Per-recipient delivery outcome; unlisted recipients succeed. */
  readonly deliveredTo = new Map<string, boolean>();
  /** What each stand-in wrap opens to; a wrap missing here fails its checks. */
  readonly wraps = new Map<string, InboundRequest>();
  /** How many wraps the broker tried to open. */
  unwrapped = 0;
  /** Seconds added to each request's `created_at`, as a sender's clock may be off. */
  clientClockOffset = 0;
  private readonly requestTimes = new Map<string, number>();
  private onEvent: ((event: Event) => void) | null = null;

  subscribe(onEvent: (event: Event) => void): { close: () => void } {
    this.onEvent = onEvent;
    return { close: () => {} };
  }

  async reply(
    target: ReplyTarget,
    intent: OutboundIntent,
    content: string,
    { extraTags = [], createdAt }: ReplyOptions,
  ): Promise<boolean> {
    this.sent.push({ target, intent, content, extraTags, createdAt });
    return this.deliveredTo.get(target.recipientPubkey) ?? true;
  }

  unwrap(wrap: Event): InboundRequest | null {
    this.unwrapped++;
    return this.wraps.get(wrap.id) ?? null;
  }

  open(request: InboundRequest): string {
    this.decryptedFrom.push(request.pubkey);
    return request.content;
  }

  async purgeExpired(): Promise<void> {}

  close(): void {}

  /** The `created_at` that request `id` (as given to `inbound`) carried. */
  requestAt(id: string): number {
    const at = this.requestTimes.get(eventId(id));
    assert.ok(at !== undefined, `no request ${id}`);
    return at;
  }

  /** The broker's answer to request `id`: the first reply naming it, before any notice on its thread. */
  replyTo(id: string): SentReply {
    const reply = this.sent.find((r) => r.target.requestEventId === eventId(id));
    assert.ok(reply, `no reply to ${id}`);
    return reply;
  }

  /**
   * Deliver an inbound request in `spec` and let the broker finish handling
   * it. Its id is `id` repeated; under NIP-17 that is the inner message's, and
   * the wrap around it gets `wrapId` (default: the id with a `w` prefix).
   */
  async inbound(
    id: string,
    pubkey: string,
    intent: string,
    content: string,
    extraTags: readonly string[][] = [],
    spec: DmSpec = 'nip04',
    wrapId = `w${id}`,
  ): Promise<void> {
    assert.ok(this.onEvent, 'broker not started');
    const createdAt = nowSeconds() + this.clientClockOffset;
    const tags = [['p', BROKER], ['i', intent], ...extraTags];
    const requestId = eventId(id);
    this.requestTimes.set(requestId, createdAt);
    if (spec === 'nip04') {
      this.onEvent({ id: requestId, pubkey, kind: 4, created_at: createdAt, tags, content, sig: '' });
    } else {
      const wrap = eventId(wrapId);
      this.wraps.set(wrap, { spec, id: requestId, pubkey, createdAt, tags, content });
      this.emitWrap(wrap, createdAt);
    }
    // Every await in the broker resolves through this fake's promises, which
    // are all microtasks; one macrotask tick drains them.
    await new Promise((r) => setImmediate(r));
  }

  /** A wrap that opens to nothing, as one failing a check in `openGiftWrap` does. */
  async unopenableWrap(wrapId: string): Promise<void> {
    this.emitWrap(eventId(wrapId), nowSeconds());
    await new Promise((r) => setImmediate(r));
  }

  private emitWrap(id: string, createdAt: number): void {
    assert.ok(this.onEvent, 'broker not started');
    // The wrap's own signer is a one-time key, never the sender.
    this.onEvent({
      id,
      pubkey: '9'.repeat(64),
      kind: GIFT_WRAP_KIND,
      created_at: createdAt,
      tags: [['p', BROKER]],
      content: 'sealed',
      sig: '',
    });
  }

  /** A customer's redeem (event 3) as the protocol sends it: empty content, code in its tag. */
  redeem(id: string, pubkey: string, code: string, spec: DmSpec = 'nip04'): Promise<void> {
    return this.inbound(id, pubkey, 'request_regby_content', '', [[CODE_TAG, code]], spec);
  }
}

/** Only the limits and timings matter: transport, store and audit are injected. */
const CONFIG: Config = testConfig({ publicKey: BROKER });

/**
 * The store's clock: real now, plus an offset a test may move. The merchant's
 * `created_at` (real now) anchors each code, so a fixed clock still mints.
 */
function storeClock(): { now: () => number; advance: (s: number) => void } {
  const at = nowSeconds();
  let offset = 0;
  return { now: () => at + offset, advance: (s) => (offset += s) };
}

/** What the broker told the merchant about customers, in order. */
function merchantNotices(transport: FakeTransport): SentReply[] {
  return transport.sent.filter((r) => NOTICE_INTENTS.has(r.intent));
}

async function withBroker(
  fn: (transport: FakeTransport, audit: MemoryAudit) => Promise<void>,
  clock?: () => number,
  config: Config = CONFIG,
): Promise<void> {
  const transport = new FakeTransport();
  const audit = new MemoryAudit();
  const store = new CodeStore(
    CONFIG.codeTtlSeconds,
    CONFIG.codeRetainSeconds,
    CONFIG.storeMax,
    ':memory:',
    clock,
  );
  const broker = new ReGBYBroker(config, { transport, store, auditSink: audit });
  broker.start();
  try {
    await fn(transport, audit);
  } finally {
    await broker.stop();
  }
}

/**
 * Mint as the merchant (event 1) and return the issued code. Event 2 carries
 * the merchant's own content back; the code is only in its tag.
 */
async function mint(transport: FakeTransport, content = INVOICE, spec: DmSpec = 'nip04'): Promise<string> {
  await transport.inbound('1', MERCHANT, 'request_regby_code', content, [], spec);
  const reply = transport.sent.at(-1);
  assert.equal(reply?.intent, 'regby_code', 'no code issued');
  assert.equal(reply.content, content);
  const code = reply.extraTags.find((t) => t[0] === CODE_TAG)?.[1];
  assert.ok(code && /^\d{8}$/.test(code), 'no code tag');
  assert.deepEqual(reply.extraTags, [[CODE_TAG, code]]);
  return code;
}

test('a redeem names the merchant to the customer and notifies the merchant with the content', async () => {
  await withBroker(async (transport, audit) => {
    const code = await mint(transport);
    await transport.redeem('3', CUSTOMER, code);
    const requestAt = transport.requestAt('3');

    const [, toCustomer, toMerchant] = transport.sent;
    // Event 4: the invoice, tagged with who it is from, dated a second past
    // event 3 so the customer's client lists it after.
    assert.deepEqual(toCustomer, {
      target: { recipientPubkey: CUSTOMER, requestEventId: '3'.repeat(64), spec: 'nip04' },
      intent: 'regby_content',
      content: INVOICE,
      extraTags: [[CODE_TAG, code], [FROM_TAG, MERCHANT]],
      createdAt: requestAt + 1,
    });
    // Event 5: the same invoice to the merchant, on their own request's
    // thread, dated a second after event 4 so every client lists it after.
    assert.deepEqual(toMerchant, {
      target: { recipientPubkey: MERCHANT, requestEventId: '1'.repeat(64), spec: 'nip04' },
      intent: 'regby_content_delivered',
      content: INVOICE,
      extraTags: [[CODE_TAG, code], [TO_TAG, CUSTOMER]],
      createdAt: requestAt + 2,
    });
    assert.deepEqual(
      audit.entries.map((e) => [e.event, e.pubkey, e.content, e.delivered]),
      [
        ['code_issued', MERCHANT, INVOICE, true],
        ['redeem', CUSTOMER, INVOICE, true],
        ['merchant_notified', MERCHANT, INVOICE, true],
      ],
    );
  });
});

test('a redeem is read from its code tag alone and never decrypted', async () => {
  await withBroker(async (transport) => {
    // A stray tag on the mint changes nothing: the real code is issued and tagged.
    await transport.inbound('1', MERCHANT, 'request_regby_code', INVOICE, [[CODE_TAG, '00000000']]);
    const code = transport.sent.at(-1)?.extraTags.find((t) => t[0] === CODE_TAG)?.[1];
    assert.ok(code && code !== '00000000' && /^\d{8}$/.test(code), 'no code issued');
    // The code in content with no tag, as old app builds sent it: dropped, no reply.
    await transport.inbound('2', CUSTOMER, 'request_regby_content', code);
    assert.equal(transport.sent.length, 1);
    // The tag is what counts; whatever the content holds is ignored.
    await transport.inbound('3', CUSTOMER, 'request_regby_content', '12345678', [[CODE_TAG, code]]);
    const reply = transport.sent.find((s) => s.intent === 'regby_content');
    assert.equal(reply?.content, INVOICE);
    assert.deepEqual(reply?.extraTags, [[CODE_TAG, code], [FROM_TAG, MERCHANT]]);
    assert.deepEqual(transport.decryptedFrom, [MERCHANT]);
  });
});

test('the merchant is notified even when the customer\'s reply reached no relay', async () => {
  await withBroker(async (transport, audit) => {
    const code = await mint(transport);
    transport.deliveredTo.set(CUSTOMER, false);
    await transport.redeem('3', CUSTOMER, code);
    assert.deepEqual(
      transport.sent.map((r) => r.intent),
      ['regby_code', 'regby_content', 'regby_content_delivered'],
    );
    const redeem = audit.entries.find((e) => e.event === 'redeem');
    assert.equal(redeem?.delivered, false);
  });
});

test('a second customer inside the minute is refused as already redeemed, and the merchant gets a conflict', async () => {
  await withBroker(async (transport, audit) => {
    const code = await mint(transport);
    await transport.redeem('3', CUSTOMER, code);
    await transport.redeem('4', SECOND_CUSTOMER, code); // usually the same second
    const firstAt = transport.requestAt('3');
    // The refused customer gets a plain failure; only the merchant is warned.
    const refusal = transport.sent.find((r) => r.target.recipientPubkey === SECOND_CUSTOMER);
    assert.deepEqual(refusal, {
      target: { recipientPubkey: SECOND_CUSTOMER, requestEventId: '4'.repeat(64), spec: 'nip04' },
      intent: 'regby_code_already_redeemed',
      content: '',
      extraTags: [[CODE_TAG, code]],
      createdAt: transport.requestAt('4') + 1,
    });
    // The winner's notice echoes the content and names them; the conflict is
    // bare. Each is dated past its customer's reply and the code's previous
    // notice, so these hold even if request 4 lands a second later.
    assert.deepEqual(
      merchantNotices(transport).map((r) => [r.intent, r.target.requestEventId, r.content, r.extraTags, r.createdAt]),
      [
        ['regby_content_delivered', '1'.repeat(64), INVOICE, [[CODE_TAG, code], [TO_TAG, CUSTOMER]], firstAt + 2],
        ['regby_conflict', '1'.repeat(64), '', [[CODE_TAG, code]], firstAt + 3],
      ],
    );
    // Only the merchant's own text is recorded as content.
    assert.deepEqual(
      audit.entries.map((e) => [e.event, e.pubkey, e.reason, e.content]),
      [
        ['code_issued', MERCHANT, undefined, INVOICE],
        ['redeem', CUSTOMER, undefined, INVOICE],
        ['merchant_notified', MERCHANT, undefined, INVOICE],
        ['redeem_refused', SECOND_CUSTOMER, 'redeemed', undefined],
        ['merchant_notified', MERCHANT, 'conflict', undefined],
      ],
    );
  });
});

test('the winner asking again is served again; a refused customer is refused again; no second notices', async () => {
  await withBroker(async (transport, audit) => {
    const code = await mint(transport);
    await transport.redeem('3', CUSTOMER, code);
    await transport.redeem('4', SECOND_CUSTOMER, code);
    await transport.redeem('5', CUSTOMER, code); // the winner again
    await transport.redeem('6', SECOND_CUSTOMER, code); // the refused one again
    assert.deepEqual(transport.replyTo('5'), {
      target: { recipientPubkey: CUSTOMER, requestEventId: '5'.repeat(64), spec: 'nip04' },
      intent: 'regby_content',
      content: INVOICE,
      extraTags: [[CODE_TAG, code], [FROM_TAG, MERCHANT]],
      createdAt: transport.requestAt('5') + 1,
    });
    assert.equal(transport.replyTo('6').intent, 'regby_code_already_redeemed');
    assert.deepEqual(
      merchantNotices(transport).map((r) => r.intent),
      ['regby_content_delivered', 'regby_conflict'],
    );
    const redeems = audit.entries.filter((e) => e.event === 'redeem');
    assert.deepEqual(
      redeems.map((e) => [e.requestEvent, e.reason]),
      [
        ['3'.repeat(64), undefined],
        ['5'.repeat(64), 'repeat'],
      ],
    );
  });
});

test('every reply is dated a second past its request, so clients list the request first', async () => {
  await withBroker(async (transport) => {
    const code = await mint(transport, INVOICE, 'nip17');
    await transport.redeem('3', CUSTOMER, code, 'nip17');
    await transport.redeem('4', SECOND_CUSTOMER, code);
    await transport.redeem('5', CUSTOMER, '12345678');
    assert.deepEqual(
      ['1', '3', '4', '5'].map((id) => {
        const reply = transport.replyTo(id);
        return [reply.intent, reply.createdAt - transport.requestAt(id)];
      }),
      [
        ['regby_code', 1],
        ['regby_content', 1],
        ['regby_code_already_redeemed', 1],
        ['regby_code_not_found', 1],
      ],
    );
  });
});

test('a sender\'s clock running ahead inside the tolerance moves the reply, and its notice, with it', async () => {
  await withBroker(async (transport) => {
    transport.clientClockOffset = CONFIG.clockSkewSeconds - 5;
    const code = await mint(transport);
    await transport.redeem('3', CUSTOMER, code);
    const requestAt = transport.requestAt('3');
    assert.equal(transport.replyTo('3').createdAt, requestAt + 1);
    assert.deepEqual(
      merchantNotices(transport).map((r) => r.createdAt),
      [requestAt + 2],
    );
  });
});

test('a sender\'s clock past the tolerance, or behind, leaves the server clock to date the reply', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const now = nowSeconds();
  await withBroker(async (transport) => {
    // Too far ahead: the stamp snaps to now, so the relays still accept the reply.
    transport.clientClockOffset = CONFIG.clockSkewSeconds + 3600;
    await transport.inbound('4', MERCHANT, 'request_regby_code', INVOICE);
    assert.equal(transport.replyTo('4').createdAt, now + 1);
    // Behind: never dated in the past.
    transport.clientClockOffset = -10;
    await transport.inbound('5', MERCHANT, 'request_regby_code', INVOICE);
    assert.equal(transport.replyTo('5').createdAt, now);
  });
});

test('the winner asking again past the minute is refused as expired', async () => {
  const clock = storeClock();
  await withBroker(async (transport) => {
    const code = await mint(transport);
    await transport.redeem('3', CUSTOMER, code);
    clock.advance(CONFIG.codeTtlSeconds + CONFIG.clockSkewSeconds);
    await transport.redeem('4', CUSTOMER, code);
    assert.equal(transport.sent.at(-1)?.intent, 'regby_code_expired');
  }, clock.now);
});

test('a customer past the minute is refused and the merchant hears nothing', async () => {
  const clock = storeClock();
  await withBroker(async (transport) => {
    const code = await mint(transport);
    await transport.redeem('3', CUSTOMER, code);
    clock.advance(CONFIG.codeTtlSeconds + CONFIG.clockSkewSeconds);
    await transport.redeem('4', SECOND_CUSTOMER, code);
    assert.equal(transport.sent.at(-1)?.intent, 'regby_code_expired');
    assert.equal(transport.sent.filter((r) => r.intent === 'regby_content_delivered').length, 1);
  }, clock.now);
});

test('empty content runs the same five events, pairing the peers', async () => {
  await withBroker(async (transport, audit) => {
    const code = await mint(transport, '');
    await transport.redeem('3', CUSTOMER, code);
    assert.deepEqual(
      transport.sent.map((r) => [r.intent, r.content, r.extraTags]),
      [
        ['regby_code', '', [[CODE_TAG, code]]],
        ['regby_content', '', [[CODE_TAG, code], [FROM_TAG, MERCHANT]]],
        ['regby_content_delivered', '', [[CODE_TAG, code], [TO_TAG, CUSTOMER]]],
      ],
    );
    assert.deepEqual(
      audit.entries.map((e) => e.event),
      ['code_issued', 'redeem', 'merchant_notified'],
    );
  });
});

test('an unknown code is refused as not found, with empty content', async () => {
  await withBroker(async (transport) => {
    await transport.redeem('3', CUSTOMER, '12345678');
    assert.deepEqual(
      transport.sent.map((r) => [r.intent, r.content, r.extraTags]),
      [['regby_code_not_found', '', [[CODE_TAG, '12345678']]]],
    );
  });
});

test('a locked code is refused with empty content and counts as a guess', async () => {
  // The store's clock only: the merchant's `created_at` (real now) anchors the
  // code, and moving the store past the answer window makes it locked. The
  // skew covers a real second ticking over between the clock and the mint.
  const clock = storeClock();
  await withBroker(async (transport, audit) => {
    const code = await mint(transport);
    clock.advance(CONFIG.codeRetainSeconds + CONFIG.clockSkewSeconds);
    for (let i = 0; i <= CONFIG.redeemFailMax; i++) {
      await transport.redeem(`l${i}`, CUSTOMER, code);
    }
    const refusals = transport.sent.slice(1);
    assert.equal(refusals.length, CONFIG.redeemFailMax);
    for (const r of refusals) assert.deepEqual([r.intent, r.content, r.extraTags], ['regby_code_locked', '', [[CODE_TAG, code]]]);
    assert.equal(audit.entries.at(-1)?.event, 'blacklisted');
  }, clock.now);
});

/** Every reply as `[intent, recipient, spec]`, in order: who heard what, in which envelope. */
function envelopes(transport: FakeTransport): [OutboundIntent, string, DmSpec][] {
  return transport.sent.map((r) => [r.intent, r.target.recipientPubkey, r.target.spec]);
}

test('each request is answered in its own spec, and the merchant in the spec of its code request', async () => {
  await withBroker(async (transport, audit) => {
    const code = await mint(transport, INVOICE, 'nip04');
    await transport.redeem('3', CUSTOMER, code, 'nip17');
    await transport.redeem('4', SECOND_CUSTOMER, code, 'nip04');
    assert.deepEqual(envelopes(transport), [
      ['regby_code', MERCHANT, 'nip04'],
      ['regby_content', CUSTOMER, 'nip17'],
      ['regby_content_delivered', MERCHANT, 'nip04'],
      ['regby_code_already_redeemed', SECOND_CUSTOMER, 'nip04'],
      ['regby_conflict', MERCHANT, 'nip04'],
    ]);
    // A NIP-17 reply names the request's inner message, which is what its sender knows.
    assert.equal(transport.sent[1]?.target.requestEventId, '3'.repeat(64));
    assert.deepEqual(
      audit.entries.map((e) => [e.event, e.spec]),
      [
        ['code_issued', 'nip04'],
        ['redeem', 'nip17'],
        ['merchant_notified', 'nip04'],
        ['redeem_refused', 'nip04'],
        ['merchant_notified', 'nip04'],
      ],
    );
  });
});

test('a merchant on NIP-17 gets every notice as NIP-17, whatever the customers use', async () => {
  await withBroker(async (transport) => {
    const code = await mint(transport, INVOICE, 'nip17');
    await transport.redeem('3', CUSTOMER, code, 'nip04');
    await transport.redeem('4', SECOND_CUSTOMER, code, 'nip17');
    assert.deepEqual(envelopes(transport), [
      ['regby_code', MERCHANT, 'nip17'],
      ['regby_content', CUSTOMER, 'nip04'],
      ['regby_content_delivered', MERCHANT, 'nip17'],
      ['regby_code_already_redeemed', SECOND_CUSTOMER, 'nip17'],
      ['regby_conflict', MERCHANT, 'nip17'],
    ]);
  });
});

test('the spec never changes the outcome: a retry in the other spec is the same customer', async () => {
  await withBroker(async (transport) => {
    const code = await mint(transport);
    await transport.redeem('3', CUSTOMER, code, 'nip17');
    await transport.redeem('5', CUSTOMER, code, 'nip04');
    const retry = transport.sent.at(-1);
    assert.equal(retry?.intent, 'regby_content');
    assert.equal(retry.content, INVOICE);
    assert.equal(retry.target.spec, 'nip04');
    // Served again as a repeat: one delivered notice, no conflict.
    assert.deepEqual(
      transport.sent.filter((r) => r.target.recipientPubkey === MERCHANT).map((r) => r.intent),
      ['regby_code', 'regby_content_delivered'],
    );
  });
});

test('a wrap is opened once, and a second wrap around a handled request is a re-delivery', async () => {
  await withBroker(async (transport) => {
    await transport.inbound('1', MERCHANT, 'request_regby_code', INVOICE, [], 'nip17', 'a');
    await transport.inbound('1', MERCHANT, 'request_regby_code', INVOICE, [], 'nip17', 'a');
    assert.equal(transport.unwrapped, 1, 'the same wrap again is not opened');
    await transport.inbound('1', MERCHANT, 'request_regby_code', INVOICE, [], 'nip17', 'b');
    assert.equal(transport.unwrapped, 2);
    assert.equal(transport.sent.length, 1, 'one code for one request, however often it is wrapped');
  });
});

test('a wrap that fails its checks gets no reply, and neither does one from the broker itself', async () => {
  await withBroker(async (transport) => {
    await transport.inbound('1', MERCHANT, 'request_regby_code', INVOICE, [], 'nip17');
    await transport.unopenableWrap('2');
    await transport.inbound('3', BROKER, 'request_regby_code', INVOICE, [], 'nip17');
    assert.deepEqual(envelopes(transport), [['regby_code', MERCHANT, 'nip17']]);
  });
});

test('past the unwrap budget a wrap is dropped unopened', async () => {
  await withBroker(
    async (transport) => {
      for (const id of ['1', '2', '3']) {
        await transport.inbound(id, MERCHANT, 'request_regby_code', INVOICE, [], 'nip17');
      }
      assert.equal(transport.unwrapped, 2);
      assert.equal(transport.sent.length, 2);
      // Kind 4 has no unwrap step, so the budget never touches it.
      await transport.inbound('4', MERCHANT, 'request_regby_code', INVOICE);
      assert.equal(transport.sent.length, 3);
    },
    undefined,
    { ...CONFIG, unwrapRateMax: 2 },
  );
});

test('a text too long for the relays gets no code: its reply could never be delivered', async () => {
  await withBroker(async (transport, audit) => {
    await transport.inbound('1', MERCHANT, 'request_regby_code', 'x'.repeat(1026), [], 'nip17');
    await transport.inbound('2', MERCHANT, 'request_regby_code', 'x'.repeat(1026));
    // Length, not deepEqual: asserting `[]` would narrow the list to never[].
    assert.equal(transport.sent.length, 0);
    assert.equal(audit.entries.length, 0);
    await transport.inbound('3', MERCHANT, 'request_regby_code', 'x'.repeat(1025));
    assert.equal(transport.sent.at(-1)?.intent, 'regby_code');
  });
});
