import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nip04 } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { giftWrap, openSealed } from '../nip17.ts';
import type { StoredEvent } from './mock-relay.ts';
import {
  buildReport,
  KeyRing,
  REPORT_MARKER,
  renderMarkdown,
  wireChanges,
  type CheckResult,
  type FlowSpec,
  type WireFlow,
} from './report.ts';

const T = 1_795_000_000;
const TEXT = 'defito://invoice';
const merchantKey = generateSecretKey();
const brokerKey = generateSecretKey();
const MERCHANT = getPublicKey(merchantKey);
const BROKER = getPublicKey(brokerKey);

function ring(): KeyRing {
  const keys = new KeyRing();
  keys.add('merchant', merchantKey);
  keys.add('broker', brokerKey);
  return keys;
}

const stored = (event: Event, receivedAt = event.created_at): StoredEvent[] =>
  ['dm1-like', 'dm2-like'].map((relay, seq) => ({ event, relay, seq, receivedAt }));

function kind4Exchange(): { request: Event; reply: Event } {
  const request = finalizeEvent(
    {
      kind: 4,
      created_at: T,
      tags: [['p', BROKER], ['i', 'request_regby_code'], ['expiration', String(T + 300)], ['client', 'regby-e2e']],
      content: nip04.encrypt(merchantKey, BROKER, TEXT),
    },
    merchantKey,
  );
  const reply = finalizeEvent(
    {
      kind: 4,
      created_at: T + 1,
      tags: [
        ['p', MERCHANT],
        ['e', request.id],
        ['i', 'regby_code'],
        ['expiration', String(T + 21)],
        ['client', 'regby-middleware'],
        ['regby_code', '12345678'],
      ],
      content: nip04.encrypt(brokerKey, MERCHANT, TEXT),
    },
    brokerKey,
  );
  return { request, reply };
}

function report(events: StoredEvent[], requests: string[], checks: CheckResult[] = []) {
  const flow: FlowSpec = { title: 'Flow', note: null, expanded: true, requests };
  return buildReport({
    commit: null,
    relays: 'mock relays',
    durationSeconds: 1,
    eventExpirySeconds: 20,
    checks,
    flows: [flow],
    stored: events,
    keys: ring(),
  });
}

function onlyFlow(flows: WireFlow[] | null): WireFlow {
  const [flow] = flows ?? [];
  assert.ok(flow);
  return flow;
}

describe('buildReport', () => {
  it('replaces keys, ids, codes, times and ciphertext with placeholders', () => {
    const { request, reply } = kind4Exchange();
    const flow = onlyFlow(report([...stored(request), ...stored(reply)], [request.id]).wire);
    const [first, second] = flow.events;
    assert.ok(first && second);
    assert.equal(first.key, '1 request_regby_code merchant → broker');
    assert.deepEqual(first.relays, ['dm1-like', 'dm2-like']);
    assert.deepEqual(first.layers[0]?.body, {
      id: '<event 1 id>',
      pubkey: '<merchant>',
      created_at: '<t>',
      kind: 4,
      tags: [['p', '<broker>'], ['i', 'request_regby_code'], ['expiration', '<t + 5 min>'], ['client', 'regby-e2e']],
      content: `<NIP-04 ciphertext, ${request.content.length} chars>`,
      sig: '<sig>',
    });
    assert.equal(first.layers[1]?.body, TEXT);
    const replyTags = (second.layers[0]?.body as { tags: string[][] }).tags;
    assert.deepEqual(replyTags, [
      ['p', '<merchant>'],
      ['e', '<event 1 id>'],
      ['i', 'regby_code'],
      ['expiration', '<t + 20 s>'],
      ['client', 'regby-middleware'],
      ['regby_code', '<code>'],
    ]);
  });

  it('opens a gift wrap into wrap, seal and message', () => {
    const message = { created_at: T, tags: [['p', BROKER], ['i', 'request_regby_code']], content: TEXT };
    const wrap = giftWrap(message, merchantKey, MERCHANT, BROKER, [
      ['expiration', String(T + 300)],
      ['client', 'regby-e2e'],
    ]);
    assert.equal(onlyFlow(report(stored(wrap), []).wire).events.length, 0, 'only the flow\'s own requests and replies');

    // A NIP-17 request's id is its inner message's, which replies name in `e`.
    const id = openSealed(wrap, brokerKey)?.id;
    assert.ok(id);
    const [event] = onlyFlow(report(stored(wrap), [id]).wire).events;
    assert.ok(event);
    assert.equal(event.spec, 'nip17');
    const [onRelay, seal, inner] = event.layers.map((l) => l.body as Record<string, unknown>);
    assert.equal(onRelay?.pubkey, '<one-time key>');
    assert.equal(onRelay?.id, '<wrap id>');
    assert.equal(seal?.pubkey, '<merchant>');
    assert.equal(inner?.id, '<event 1 id>');
    assert.equal(inner?.content, TEXT);
    assert.equal(event.stamp, null);
  });

  it('notes a stamp far from when the relay got the event', () => {
    const { request } = kind4Exchange();
    const [event] = onlyFlow(report(stored(request, T + 2 * 86_400), [request.id]).wire).events;
    assert.equal(event?.stamp, 'stamped 2 d before it reached the relay');
  });
});

describe('wireChanges', () => {
  it('finds nothing between two runs of the same protocol', () => {
    const a = kind4Exchange();
    const b = kind4Exchange();
    const before = report([...stored(a.request), ...stored(a.reply)], [a.request.id]).wire ?? [];
    const after = report([...stored(b.request), ...stored(b.reply)], [b.request.id]).wire ?? [];
    assert.equal(wireChanges(after, before), 'No event changed.');
  });

  it('shows a dropped tag as a removed line', () => {
    const a = kind4Exchange();
    const before = report([...stored(a.request), ...stored(a.reply)], [a.request.id]).wire ?? [];
    const after = structuredClone(before);
    const replyBody = after[0]?.events[1]?.layers[0]?.body as { tags: string[][] };
    replyBody.tags = replyBody.tags.filter((t) => t[0] !== 'client');
    const changes = wireChanges(after, before);
    assert.match(changes, /event 2 `regby_code` to merchant/);
    const removed = changes.indexOf('-     ["client", "regby-middleware"]');
    assert.ok(removed > 0, changes);
  });
});

describe('renderMarkdown', () => {
  it('starts with the marker CI updates the comment by, and leaves flows past the budget out', () => {
    const { request, reply } = kind4Exchange();
    const checks: CheckResult[] = [{ section: 'S', label: 'l', ok: false, detail: '"x"' }];
    const r = report([...stored(request), ...stored(reply)], [request.id], checks);
    const full = renderMarkdown(r, { branch: 'staging', report: null });
    assert.ok(full.startsWith(REPORT_MARKER));
    assert.match(full, /❌ 1 of 1 checks failed/);
    assert.match(full, /### Wire changes vs `staging`\n\nNo baseline: `staging` has no report yet\./);
    const short = renderMarkdown(r, undefined, 1_000);
    assert.doesNotMatch(short, /Wire changes/);
    assert.match(short, /1 more flows are in the `e2e-report` artifact/);
  });
});
