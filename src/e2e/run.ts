/**
 * End-to-end run: a broker with a throwaway key, short timings and a temporary
 * store, and fresh client keys acting as merchants and customers in both
 * specs. Every case the protocol defines, checked on what actually comes back
 * over the wire.
 *
 *   npm run e2e                     two mock relays in process (`mock-relay.ts`)
 *   npm run e2e -- --report <dir>   also write the report (`report.ts`) there
 *     --baseline <file>             and compare its wire with that report's,
 *     --baseline-branch <name>      the last of branch <name> (default main)
 *   E2E_RELAYS=wss://a,wss://b      real relays instead, about two minutes
 *   E2E_RELAYS=... --slow           also wait for replies to expire on them
 *
 * On real relays its events expire within minutes. The broker key is new on
 * every run, so it never touches the staging or production broker's traffic.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { AuditEntry } from '../audit-sender.ts';
import { MemoryAudit } from '../audit.fixture.ts';
import type { Config } from '../config.ts';
import { testConfig } from '../config.fixture.ts';
import { configureLogger, errorMessage } from '../logger.ts';
import { CODE_TAG, DM_SPECS, fitsRelays, REGBY_CODE_RE, SPEC_LABEL, type DmSpec } from '../protocol.ts';
import { ReGBYBroker } from '../server.ts';
import { nowSeconds } from '../time.ts';
import { delay, E2EClient, Eavesdropper, senderCopies, tag, type BrokerMessage } from './client.ts';
import { MockRelay } from './mock-relay.ts';
import {
  buildReport,
  COMMENT_BUDGET,
  KeyRing,
  parseReport,
  renderMarkdown,
  type Baseline,
  type CheckResult,
  type FlowSpec,
} from './report.ts';

const LIVE_RELAYS = process.env.E2E_RELAYS?.split(',').map((r) => r.trim()).filter(Boolean) ?? [];
const LIVE = LIVE_RELAYS.length > 0;
const SLOW = process.argv.includes('--slow');

function option(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

/**
 * How long a reply may take, how long silence must last to count, and how
 * long the broker needs to log in and subscribe. Real relays are slow and
 * far; the mocks answer in milliseconds. The mocks also get a short expiry,
 * so the expiry check is cheap enough to run every time.
 */
const TIMING = LIVE
  ? { replyMs: 15_000, silenceMs: 8_000, warmupMs: 6_000, expiry: 60, expiryMarginMs: 15_000 }
  : { replyMs: 5_000, silenceMs: 2_500, warmupMs: 1_500, expiry: 20, expiryMarginMs: 2_000 };
const { replyMs: REPLY_MS, silenceMs: SILENCE_MS } = TIMING;

const TTL = 12;
const RETAIN = 24;

/** The longest ASCII text the broker takes, found the way the broker decides it. */
const TEXT_LIMIT = (() => {
  let n = 0;
  while (fitsRelays('x'.repeat(n + 1))) n++;
  return n;
})();

const mocks = LIVE ? [] : await Promise.all([MockRelay.start('dm1-like', 'closed'), MockRelay.start('dm2-like', 'eose')]);
const RELAYS = LIVE ? LIVE_RELAYS : mocks.map((m) => m.url);

// ---------- reporting ----------

const results: CheckResult[] = [];
const flows: FlowSpec[] = [];
const keys = new KeyRing();
let section = '';

function heading(title: string): void {
  section = title;
  console.log(`\n${title}`);
}

function check(label: string, ok: boolean, detail?: unknown): void {
  const shown = ok || detail === undefined ? null : JSON.stringify(detail);
  results.push({ section, label, ok, detail: shown });
  console.log(`  ${ok ? '✔' : '✖'} ${label}${shown === null ? '' : `: ${shown}`}`);
}

/** Show these requests and every reply naming them in the report's wire section. */
function flow(title: string, requests: (string | undefined)[], options: { note?: string; expanded?: boolean } = {}): void {
  flows.push({
    title,
    note: options.note ?? null,
    expanded: options.expanded ?? false,
    requests: requests.filter((r): r is string => r !== undefined),
  });
}

// ---------- broker ----------

interface RunningBroker {
  pubkey: string;
  /** Throwaway, held so the run can read what the broker wrapped for itself. */
  secretKey: Uint8Array;
  audit: MemoryAudit;
  stop: () => Promise<void>;
}

async function startBroker(overrides: Partial<Config> = {}): Promise<RunningBroker> {
  const secretKey = generateSecretKey();
  keys.add('broker', secretKey);
  const dir = mkdtempSync(join(tmpdir(), 'regby-e2e-'));
  const config = testConfig({
    secretKey,
    publicKey: getPublicKey(secretKey),
    relays: RELAYS,
    codeTtlSeconds: TTL,
    codeRetainSeconds: RETAIN,
    dbPath: join(dir, 'regby.db'),
    eventExpirySeconds: TIMING.expiry,
    clockSkewSeconds: 5,
    redeemRateMax: 300,
    mintRateMax: 300,
    redeemFailMax: 3,
    blacklistSeconds: 600,
    logLevel: 'warn',
    ...overrides,
  });
  const audit = new MemoryAudit();
  const broker = new ReGBYBroker(config, { auditSink: audit });
  broker.start();
  await delay(TIMING.warmupMs);
  return {
    pubkey: config.publicKey,
    secretKey,
    audit,
    stop: async () => {
      await broker.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------- helpers ----------

/** One started client per name, in the same order. */
async function clients<const Names extends readonly string[]>(
  broker: RunningBroker,
  ...names: Names
): Promise<{ [K in keyof Names]: E2EClient }> {
  const list = names.map((name) => new E2EClient(name, RELAYS, broker.pubkey));
  for (const c of list) keys.add(c.name, c.secretKey);
  await Promise.all(list.map((c) => c.start()));
  // `map` keeps the length and order of `names`, which the tuple type states.
  return list as { [K in keyof Names]: E2EClient };
}

/** A merchant text; the order id is fixed per flow so the report stays the same from run to run. */
const invoice = (orderId: string): string =>
  `defito://base/0x075eC7591B346391cBe5BdEc297bB1C80D335807&amount=EURC:1.00&order_id=${orderId}`;

/** Mint as `merchant` in `spec`; returns the code and the request id, or null if no code came. */
async function mint(merchant: E2EClient, spec: DmSpec, text: string): Promise<{ code: string; request: string } | null> {
  const request = await merchant.send(spec, 'request_regby_code', text);
  const [reply] = await merchant.waitForReplies(request, 1, REPLY_MS);
  const code = reply && tag(reply, 'i') === 'regby_code' ? tag(reply, CODE_TAG) : undefined;
  check(`code minted over ${SPEC_LABEL[spec]}`, code !== undefined && REGBY_CODE_RE.test(code), reply?.tags);
  return code ? { code, request } : null;
}

async function redeem(customer: E2EClient, spec: DmSpec, code: string): Promise<{ request: string; reply: BrokerMessage | undefined }> {
  const request = await customer.send(spec, 'request_regby_content', '', [[CODE_TAG, code]]);
  const [reply] = await customer.waitForReplies(request, 1, REPLY_MS);
  return { request, reply };
}

function expectReply(
  label: string,
  message: BrokerMessage | undefined,
  want: { intent: string; spec: DmSpec; content?: string; code?: string },
): void {
  check(`${label}: ${want.intent}`, tag(message ?? { tags: [] }, 'i') === want.intent, message?.tags);
  if (!message) return;
  check(`${label}: in ${SPEC_LABEL[want.spec]}`, message.spec === want.spec, message.spec);
  if (want.content !== undefined) check(`${label}: content`, message.content === want.content, message.content.slice(0, 60));
  if (want.code !== undefined) check(`${label}: code tag`, tag(message, CODE_TAG) === want.code, tag(message, CODE_TAG));
}

/** `later` dated after `earlierAt`: clients list by `created_at`, and a tie can list them either way. */
function expectDatedAfter(label: string, earlierAt: number | undefined, later: BrokerMessage | undefined): void {
  const ok = earlierAt !== undefined && later !== undefined && later.createdAt > earlierAt;
  check(label, ok, [earlierAt, later?.createdAt]);
}

async function expectSilence(label: string, client: E2EClient, request: string): Promise<void> {
  await delay(SILENCE_MS);
  check(`${label}: no reply`, client.repliesTo(request).length === 0, client.repliesTo(request).map((m) => tag(m, 'i')));
}

/**
 * The spec of the audit row for `event` on `requestEvent`. The broker writes it
 * once its publish has settled on every relay, which can be after a fast relay
 * already delivered the reply, so wait for it.
 */
async function auditSpec(audit: MemoryAudit, event: AuditEntry['event'], requestEvent: string): Promise<DmSpec | undefined> {
  const deadline = Date.now() + REPLY_MS;
  for (;;) {
    const entry = audit.entries.find((e) => e.event === event && e.requestEvent === requestEvent);
    if (entry || Date.now() >= deadline) return entry?.spec;
    await delay(100);
  }
}

// ---------- scenarios ----------

interface Kept {
  merchant: E2EClient;
  reply: BrokerMessage;
}

async function everyPairing(broker: RunningBroker): Promise<Kept[]> {
  const kept: Kept[] = [];
  for (const merchantSpec of DM_SPECS) {
    for (const customerSpec of DM_SPECS) {
      const pairing = `Merchant on ${SPEC_LABEL[merchantSpec]}, customer on ${SPEC_LABEL[customerSpec]}`;
      heading(pairing);
      const startedAt = nowSeconds();
      const [merchant, customer] = await clients(broker, 'merchant', 'customer');
      const stranger = new Eavesdropper(RELAYS);
      await stranger.start([merchant.pubkey, customer.pubkey], broker.pubkey);

      const text = invoice(`${merchantSpec}-${customerSpec}`);
      const minted = await mint(merchant, merchantSpec, text);
      if (!minted) continue;
      const [codeReply] = merchant.repliesTo(minted.request);
      expectReply('event 2', codeReply, { intent: 'regby_code', spec: merchantSpec, content: text });
      expectDatedAfter('event 2 dated after event 1', merchant.sentAt(minted.request), codeReply);
      if (codeReply) {
        check('event 2 served to the merchant from storage', await merchant.fetchable(codeReply.eventId));
        kept.push({ merchant, reply: codeReply });
      }

      const { request, reply } = await redeem(customer, customerSpec, minted.code);
      expectReply('event 4', reply, { intent: 'regby_content', spec: customerSpec, content: text, code: minted.code });
      check('event 4: from = merchant', reply !== undefined && tag(reply, 'from') === merchant.pubkey);
      expectDatedAfter('event 4 dated after event 3', customer.sentAt(request), reply);

      const notices = await merchant.waitForReplies(minted.request, 2, REPLY_MS);
      const delivered = notices.find((m) => tag(m, 'i') === 'regby_content_delivered');
      expectReply('event 5', delivered, { intent: 'regby_content_delivered', spec: merchantSpec, content: text, code: minted.code });
      check('event 5: to = customer', delivered !== undefined && tag(delivered, 'to') === customer.pubkey);
      expectDatedAfter('event 5 dated after event 4', reply?.createdAt, delivered);

      check('audit: code_issued in merchant spec', (await auditSpec(broker.audit, 'code_issued', minted.request)) === merchantSpec);
      check('audit: redeem in customer spec', (await auditSpec(broker.audit, 'redeem', request)) === customerSpec);
      check(
        'audit: merchant_notified in merchant spec',
        (await auditSpec(broker.audit, 'merchant_notified', minted.request)) === merchantSpec,
      );

      await delay(1500);
      check('a logged-in stranger saw none of it', stranger.seen.length === 0, stranger.seen.map((e) => e.kind));
      // NIP-17 has every sender wrap a copy for itself; the broker's land after
      // each reply, addressed to its own key. Kind 4 replies get none.
      const requests = [minted.request, request];
      const copies = (await senderCopies(RELAYS, broker.secretKey, startedAt))
        .filter((c) => requests.includes(tag(c, 'e') ?? ''))
        .map((c) => c.id)
        .sort();
      const wrapped = [codeReply, reply, delivered]
        .filter((m): m is BrokerMessage => m?.spec === 'nip17')
        .map((m) => m.messageId)
        .sort();
      check(
        'broker kept a copy of each NIP-17 reply, and only those',
        JSON.stringify(copies) === JSON.stringify(wrapped),
        { copies: copies.length, wrapped: wrapped.length },
      );
      stranger.close();
      customer.close();

      // Both on NIP-17 is the exchange clients make by default: the comment opens on it.
      const expected = merchantSpec === 'nip17' && customerSpec === 'nip17';
      flow(expected ? 'Expected flow: merchant and customer on NIP-17' : pairing, [minted.request, request], {
        expanded: expected,
        ...(expected ? { note: 'A merchant mints a code, a customer redeems it, the merchant is told. The flow both clients use by default.' } : {}),
      });
    }
  }
  return kept;
}

async function severalCustomers(broker: RunningBroker): Promise<void> {
  heading('Several customers, and a retry in the other spec');
  const [merchant, winner, second, third] = await clients(broker, 'merchant', 'winner', 'second', 'third');
  const text = invoice('several-customers');
  const minted = await mint(merchant, 'nip04', text);
  if (!minted) return;

  const won = await redeem(winner, 'nip17', minted.code);
  expectReply('winner', won.reply, { intent: 'regby_content', spec: 'nip17', content: text });

  const refused = await redeem(second, 'nip04', minted.code);
  expectReply('second customer', refused.reply, {
    intent: 'regby_code_already_redeemed',
    spec: 'nip04',
    content: '',
    code: minted.code,
  });
  const refused17 = await redeem(third, 'nip17', minted.code);
  expectReply('third customer', refused17.reply, { intent: 'regby_code_already_redeemed', spec: 'nip17', content: '' });

  const again = await redeem(winner, 'nip04', minted.code);
  expectReply('winner again, over the other spec', again.reply, { intent: 'regby_content', spec: 'nip04', content: text });

  const notices = await merchant.waitForReplies(minted.request, 4, REPLY_MS);
  await delay(2000);
  const intents = merchant.repliesTo(minted.request).map((m) => tag(m, 'i'));
  check(
    'merchant: code, one delivered, one conflict per refused customer, nothing for the retry',
    JSON.stringify(intents) === JSON.stringify(['regby_code', 'regby_content_delivered', 'regby_conflict', 'regby_conflict']),
    intents,
  );
  const conflicts = notices.filter((m) => tag(m, 'i') === 'regby_conflict');
  check('conflicts carry no to and no text, in the merchant spec', conflicts.every((m) => tag(m, 'to') === undefined && m.content === '' && m.spec === 'nip04'));
  const dates = merchant.repliesTo(minted.request).slice(1).map((m) => m.createdAt);
  check('notices dated in arrival order', dates.every((d, i) => i === 0 || d > (dates[i - 1] ?? 0)), dates);
  flow('Several customers, and a retry in the other spec', [minted.request, won.request, refused.request, refused17.request, again.request], {
    note: 'Merchant on NIP-04. The winner redeems over NIP-17 and again over NIP-04; two more customers are refused.',
  });
  for (const c of [merchant, winner, second, third]) c.close();
}

async function byAge(broker: RunningBroker): Promise<void> {
  heading(`A code by its age (valid ${TTL} s, answered ${RETAIN} s)`);
  const [merchant, customer] = await clients(broker, 'merchant', 'customer');
  const minted = await mint(merchant, 'nip17', invoice('by-age'));
  if (!minted) return;
  await delay((TTL + 1) * 1000);
  const late = await redeem(customer, 'nip17', minted.code);
  expectReply('past its minute', late.reply, { intent: 'regby_code_expired', spec: 'nip17', content: '' });
  check('no merchant notice for a late customer', merchant.repliesTo(minted.request).length === 1);
  await delay((RETAIN - TTL) * 1000);
  const locked = await redeem(customer, 'nip04', minted.code);
  expectReply('past its answer window', locked.reply, { intent: 'regby_code_locked', spec: 'nip04', content: '' });
  flow('A code by its age: expired, then locked', [minted.request, late.request, locked.request], {
    note: `The test broker keeps a code valid ${TTL} s and answers for it ${RETAIN} s (production: 1 min and 1 h).`,
  });
  merchant.close();
  customer.close();
}

async function guessing(broker: RunningBroker): Promise<void> {
  heading('Guessing codes: not found, then blacklisted');
  const [merchant, guesser] = await clients(broker, 'merchant', 'guesser');
  const minted = await mint(merchant, 'nip04', invoice('guessing'));
  const requests: string[] = [];
  for (let i = 0; i < 3; i++) {
    const spec: DmSpec = i % 2 === 0 ? 'nip17' : 'nip04';
    const guess = await redeem(guesser, spec, String(10_000_000 + Math.floor(Math.random() * 89_999_999)));
    expectReply(`guess ${i + 1}`, guess.reply, { intent: 'regby_code_not_found', spec });
    requests.push(guess.request);
  }
  const fourth = await guesser.send('nip04', 'request_regby_content', '', [[CODE_TAG, '12345678']]);
  await expectSilence('fourth guess, now blacklisted', guesser, fourth);
  requests.push(fourth);
  if (minted) {
    const real = await guesser.send('nip17', 'request_regby_content', '', [[CODE_TAG, minted.code]]);
    await expectSilence('even a real code, in the other spec', guesser, real);
    requests.push(real);
  }
  flow('Guessing codes: not found, then blacklisted', requests, {
    note: 'Three wrong codes, then a fourth and a real one: the guesser is blacklisted and gets no reply.',
  });
  merchant.close();
  guesser.close();
}

async function content(broker: RunningBroker): Promise<void> {
  heading('Content: empty, at the limit, too long, binary');
  const [merchant, customer] = await clients(broker, 'merchant', 'customer');
  for (const spec of DM_SPECS) {
    const empty = await mint(merchant, spec, '');
    if (empty) {
      const { request, reply } = await redeem(customer, spec, empty.code);
      expectReply(`empty text over ${SPEC_LABEL[spec]}`, reply, { intent: 'regby_content', spec, content: '' });
      flow(`Empty text over ${SPEC_LABEL[spec]}`, [empty.request, request]);
    }
  }
  const atLimit = 'x'.repeat(TEXT_LIMIT);
  const big = await mint(merchant, 'nip04', atLimit);
  if (big) {
    const { request, reply } = await redeem(customer, 'nip17', big.code);
    expectReply(`${TEXT_LIMIT} characters, wrapped for a NIP-17 customer`, reply, { intent: 'regby_content', spec: 'nip17', content: atLimit });
    flow(`A text at the limit: ${TEXT_LIMIT} characters`, [big.request, request], {
      note: 'Merchant on NIP-04, customer on NIP-17. The largest event, a NIP-17 event 5, still fits the relays.',
    });
  }
  const dropped: string[] = [];
  for (const spec of DM_SPECS) {
    const long = await merchant.send(spec, 'request_regby_code', 'x'.repeat(TEXT_LIMIT + 1));
    await expectSilence(`${TEXT_LIMIT + 1} characters over ${SPEC_LABEL[spec]}`, merchant, long);
    const binary = await merchant.send(spec, 'request_regby_code', 'a\u0000b');
    await expectSilence(`binary over ${SPEC_LABEL[spec]}`, merchant, binary);
    dropped.push(long, binary);
  }
  flow(`Texts the broker drops: ${TEXT_LIMIT + 1} characters, and binary`, dropped, { note: 'No reply to any of them.' });
  merchant.close();
  customer.close();
}

async function badWraps(broker: RunningBroker): Promise<void> {
  heading('NIP-17 wraps the broker must not answer');
  const [merchant, victim, other] = await clients(broker, 'merchant', 'victim', 'other');
  const group = await merchant.send('nip17', 'request_regby_code', invoice('group'), [], { extraRecipients: [other.pubkey] });
  await expectSilence('a group message', merchant, group);
  const forged = await merchant.sendForged(victim.pubkey, 'request_regby_code', invoice('forged'));
  await delay(SILENCE_MS);
  check('a seal signed by someone other than the author: no reply to either', merchant.repliesTo(forged).length === 0 && victim.repliesTo(forged).length === 0);
  const backdated = await merchant.send('nip17', 'request_regby_code', invoice('backdated'), [], { createdAt: nowSeconds() - 2 * 86_400 });
  await expectSilence('a wrap backdated two days', merchant, backdated);
  check('audit: none of them recorded', !broker.audit.entries.some((e) => [group, forged, backdated].includes(e.requestEvent)));
  flow('NIP-17 requests the broker ignores', [group, forged, backdated], {
    note: 'A group message, a message claiming the victim as author in a seal the merchant signed, and a request stamped two days back. No reply to any.',
  });
  for (const c of [merchant, victim, other]) c.close();
}

async function busy(): Promise<void> {
  heading('A full store: regby_code_busy');
  const small = await startBroker({ storeMax: 1 });
  try {
    const [merchant] = await clients(small, 'merchant');
    const first = await mint(merchant, 'nip17', invoice('busy-1'));
    const request = await merchant.send('nip04', 'request_regby_code', invoice('busy-2'));
    const [reply] = await merchant.waitForReplies(request, 1, REPLY_MS);
    expectReply('second mint', reply, { intent: 'regby_code_busy', spec: 'nip04', content: '' });
    check('busy carries no code', reply !== undefined && tag(reply, CODE_TAG) === undefined);
    flow('A full store: regby_code_busy', [first?.request, request], {
      note: 'A broker with room for one code: the second request, over NIP-04, is refused.',
    });
    merchant.close();
  } finally {
    await small.stop();
  }
}

/** After their expiry, the relays serve neither a kind 4 reply nor a wrap. */
async function expiry(kept: Kept[], startedAt: number): Promise<void> {
  heading(`Replies gone from the relays after their ${TIMING.expiry} s expiry`);
  const wait = TIMING.expiry * 1000 + TIMING.expiryMarginMs - (Date.now() - startedAt);
  if (wait > 0) {
    console.log(`  waiting ${Math.ceil(wait / 1000)} s`);
    await delay(wait);
  }
  for (const { merchant, reply } of kept) {
    check(`event 2 over ${SPEC_LABEL[reply.spec]} no longer served to its own recipient`, !(await merchant.fetchable(reply.eventId)));
  }
}

/**
 * The failure that once hung production replies: a relay still connected but
 * never answering. The other relay must carry every reply at its own pace.
 */
async function wedgedRelay(broker: RunningBroker, relay: MockRelay): Promise<void> {
  heading(`${relay.name} wedged: the other relay carries the exchange`);
  relay.wedge();
  const [merchant, customer] = await clients(broker, 'merchant', 'customer');
  const text = invoice('wedged');
  const quick = 2_000;

  const mintedAt = Date.now();
  const minted = await mint(merchant, 'nip17', text);
  const [codeReply] = minted ? merchant.repliesTo(minted.request) : [];
  check('event 2 not held back', codeReply !== undefined && codeReply.receivedAt - mintedAt < quick, codeReply && codeReply.receivedAt - mintedAt);
  if (!minted) return;

  const redeemedAt = Date.now();
  const { reply } = await redeem(customer, 'nip04', minted.code);
  expectReply('event 4', reply, { intent: 'regby_content', spec: 'nip04', content: text });
  check('event 4 not held back', reply !== undefined && reply.receivedAt - redeemedAt < quick, reply && reply.receivedAt - redeemedAt);

  // The broker sends event 5 once event 4 has settled on every relay, and a
  // wedged one settles only when its publish times out.
  const notices = await merchant.waitForReplies(minted.request, 2, 20_000);
  check('event 5 still sent', notices.some((m) => tag(m, 'i') === 'regby_content_delivered'), notices.map((m) => tag(m, 'i')));
  merchant.close();
  customer.close();
}

// ---------- run ----------

configureLogger(process.env.E2E_LOG_LEVEL ?? 'warn');
const relayLabel = LIVE ? `live relays (${RELAYS.join(', ')})` : `mock relays (${mocks.map((m) => m.name).join(', ')})`;
console.log(`ReGBY end-to-end on ${relayLabel}${SLOW ? ' (slow)' : ''}`);
const started = Date.now();
const broker = await startBroker();
console.log(`broker ${broker.pubkey}`);
let kept: Kept[] = [];
try {
  kept = await everyPairing(broker);
  const pairingsDone = Date.now();
  await severalCustomers(broker);
  await byAge(broker);
  await guessing(broker);
  await content(broker);
  await badWraps(broker);
  await busy();
  if (!LIVE || SLOW) await expiry(kept, pairingsDone);
  const dm2 = mocks[1];
  if (dm2) await wedgedRelay(broker, dm2);
} catch (err) {
  heading('Run');
  check('the run finished', false, errorMessage(err));
} finally {
  for (const { merchant } of kept) merchant.close();
  await broker.stop();
  await Promise.all(mocks.map((m) => m.close()));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
for (const f of failed) console.log(`  ✖ ${f.section} / ${f.label}${f.detail === null ? '' : `: ${f.detail}`}`);

const reportDir = option('--report');
if (reportDir !== undefined) {
  const report = buildReport({
    commit: process.env.E2E_COMMIT ?? null,
    relays: relayLabel,
    durationSeconds: Math.round((Date.now() - started) / 1000),
    eventExpirySeconds: TIMING.expiry,
    checks: results,
    flows,
    stored: LIVE ? null : mocks.flatMap((m) => m.stored),
    keys,
  });
  const baselinePath = option('--baseline');
  // No flag: no comparison. A missing or unreadable file: reported as no baseline, not a failure.
  let baseline: Baseline | undefined;
  if (baselinePath !== undefined) {
    baseline = {
      branch: option('--baseline-branch') ?? 'main',
      report: existsSync(baselinePath) ? parseReport(readFileSync(baselinePath, 'utf8')) : null,
    };
  }
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, 'e2e-report.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(reportDir, 'e2e-report.md'), renderMarkdown(report, baseline));
  writeFileSync(join(reportDir, 'comment.md'), renderMarkdown(report, baseline, COMMENT_BUDGET));
  console.log(`report written to ${reportDir}`);
}
process.exit(failed.length === 0 ? 0 : 1);
