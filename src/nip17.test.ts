import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nip17, nip44, nip59 } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, type Event } from 'nostr-tools/pure';
import { GIFT_WRAP_KIND, giftWrap, giftWrapWithCopy, openGiftWrap, openSealed, unwrapLayers } from './nip17.ts';

const BROKER_SK = generateSecretKey();
const BROKER = getPublicKey(BROKER_SK);
const SENDER_SK = generateSecretKey();
const SENDER = getPublicKey(SENDER_SK);
const NOW = 1_795_000_000;

/** A ReGBY request from SENDER to the broker, wrapped as `giftWrap` builds it. */
function request(tags: string[][] = [['p', BROKER], ['i', 'request_regby_code']], content = 'hello'): Event {
  return giftWrap({ created_at: NOW, tags, content }, SENDER_SK, SENDER, BROKER, [['client', 'test']]);
}

/** Seal `inner` with `sealKey` and wrap it for the broker, skipping every check `giftWrap` makes. */
function forged(inner: object, sealKey: Uint8Array, tamper: (seal: Event) => Event = (seal) => seal): Event {
  const seal = finalizeEvent(
    {
      kind: 13,
      created_at: NOW,
      tags: [],
      content: nip44.encrypt(JSON.stringify(inner), nip44.getConversationKey(sealKey, BROKER)),
    },
    sealKey,
  );
  return nip59.createWrap(tamper(seal), BROKER);
}

function inner(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { pubkey: SENDER, created_at: NOW, kind: 14, tags: [['p', BROKER]], content: '', ...overrides };
}

test('a wrap opens to the message it carries, at its real time, from a one-time key', () => {
  const wrap = request();
  assert.equal(wrap.kind, GIFT_WRAP_KIND);
  assert.equal(wrap.created_at, NOW, 'not backdated');
  assert.notEqual(wrap.pubkey, SENDER, 'the wrap is signed by a one-time key');
  assert.deepEqual(wrap.tags, [['p', BROKER], ['client', 'test']]);

  const rumor = openGiftWrap(wrap, BROKER_SK, BROKER);
  assert.ok(rumor);
  assert.equal(rumor.pubkey, SENDER);
  assert.equal(rumor.created_at, NOW);
  assert.equal(rumor.kind, 14);
  assert.deepEqual(rumor.tags, [['p', BROKER], ['i', 'request_regby_code']]);
  assert.equal(rumor.content, 'hello');
  const { id, ...unsigned } = rumor;
  assert.equal(id, getEventHash(unsigned));
});

test('a reply is wrapped for its recipient and for the sender too, under separate one-time keys', () => {
  const tags = [['p', SENDER], ['e', 'a'.repeat(64)], ['i', 'regby_code']];
  const { wrap, copy } = giftWrapWithCopy({ created_at: NOW, tags, content: 'text' }, BROKER_SK, BROKER, SENDER, [
    ['client', 'test'],
  ]);
  assert.deepEqual(wrap.tags, [['p', SENDER], ['client', 'test']]);
  assert.deepEqual(copy.tags, [['p', BROKER], ['client', 'test']]);
  assert.equal(copy.created_at, NOW);
  assert.notEqual(copy.pubkey, wrap.pubkey);

  const received = openGiftWrap(wrap, SENDER_SK, SENDER);
  const kept = openSealed(copy, BROKER_SK);
  assert.ok(received && kept);
  assert.equal(kept.pubkey, BROKER, 'sealed and written by the broker');
  assert.deepEqual(kept, received, 'the same message, id included');
  // Back on the broker's own inbox it is no request: it names someone else.
  assert.equal(openGiftWrap(copy, BROKER_SK, BROKER), null);
});

test("the message repeats its wrap's expiration, for copy and recipient alike; the seal stays bare", () => {
  const expiration = ['expiration', String(NOW + 60)];
  const tags = [['p', SENDER], ['e', 'a'.repeat(64)], ['i', 'regby_code']];
  const { wrap, copy } = giftWrapWithCopy({ created_at: NOW, tags, content: '' }, BROKER_SK, BROKER, SENDER, [
    expiration,
    ['client', 'test'],
  ]);
  assert.deepEqual(wrap.tags, [['p', SENDER], expiration, ['client', 'test']]);
  assert.deepEqual(openGiftWrap(wrap, SENDER_SK, SENDER)?.tags, [...tags, expiration]);
  assert.deepEqual(openSealed(copy, BROKER_SK)?.tags, [...tags, expiration]);
  assert.deepEqual(unwrapLayers(wrap, SENDER_SK)?.seal.tags, [], 'NIP-59: a seal carries no tags');
});

test('empty content travels as it is inside the wrap', () => {
  assert.equal(openGiftWrap(request(undefined, ''), BROKER_SK, BROKER)?.content, '');
});

test('a wrap from a standard NIP-17 client opens too, backdated or not', () => {
  const wrap = nip17.wrapEvent(SENDER_SK, { publicKey: BROKER }, 'from another client');
  assert.equal(openGiftWrap(wrap, BROKER_SK, BROKER)?.content, 'from another client');
});

test('the inner id is recomputed, never taken from the sender', () => {
  const rumor = openGiftWrap(forged(inner({ id: 'f'.repeat(64) }), SENDER_SK), BROKER_SK, BROKER);
  assert.ok(rumor);
  assert.notEqual(rumor.id, 'f'.repeat(64));
});

test('a message the seal signer did not write is dropped', () => {
  const impostor = generateSecretKey();
  assert.equal(openGiftWrap(forged(inner(), impostor), BROKER_SK, BROKER), null);
});

test('a seal with a broken signature is dropped', () => {
  const wrap = forged(inner(), SENDER_SK, (seal) => ({ ...seal, sig: '0'.repeat(128) }));
  assert.equal(openGiftWrap(wrap, BROKER_SK, BROKER), null);
});

test('only a kind 14 addressed to the broker alone opens', () => {
  const other = getPublicKey(generateSecretKey());
  for (const [label, overrides] of [
    ['kind 4 inside', { kind: 4 }],
    ['no recipient', { tags: [] }],
    ['someone else', { tags: [['p', other]] }],
    ['a group', { tags: [['p', BROKER], ['p', other]] }],
  ] as const) {
    assert.equal(openGiftWrap(forged(inner(overrides), SENDER_SK), BROKER_SK, BROKER), null, label);
  }
});

test('a wrap for another key, a non-wrap or an oversized one is dropped', () => {
  const stranger = generateSecretKey();
  assert.equal(openGiftWrap(request(), stranger, getPublicKey(stranger)), null);
  assert.equal(openGiftWrap({ ...request(), kind: 4 }, BROKER_SK, BROKER), null);
  assert.equal(openGiftWrap({ ...request(), content: 'x'.repeat(40_000) }, BROKER_SK, BROKER), null);
});
