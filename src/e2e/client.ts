/**
 * A ReGBY client for the end-to-end run: one key, the run's relays (mock or
 * real), either spec per request. It logs in to every relay as its own key (the DM relays answer an
 * unauthenticated read with nothing), listens for everything the broker sends
 * it in both specs, and keeps it for the run to check.
 */
import { nip04 } from 'nostr-tools';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type EventTemplate,
  type VerifiedEvent,
} from 'nostr-tools/pure';
import WebSocket from 'ws';
import { GIFT_WRAP_KIND, openGiftWrap, rumorOf, sealAndWrap } from '../nip17.ts';
import { EMPTY_CONTENT, REGBY_KIND, tagValue, type DmSpec } from '../protocol.ts';
import { nowSeconds } from '../time.ts';

useWebSocketImplementation(WebSocket);

const CLIENT_TAG = ['client', 'regby-e2e'];
/** Requests outlive the run only briefly on the relays. */
const REQUEST_EXPIRY_SECONDS = 300;
const AUTH_ATTEMPTS = 40;
const AUTH_POLL_MS = 100;

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A message from the broker, opened, whichever spec carried it. */
export interface BrokerMessage {
  spec: DmSpec;
  /** The relay event's id: the kind 4's, or the wrap's. */
  eventId: string;
  createdAt: number;
  tags: string[][];
  /** Plain text: decrypted kind 4 content, or the NIP-17 message's. */
  content: string;
  /** When it reached this client, in ms: how fast a reply came, apart from its stamp. */
  receivedAt: number;
}

export function tag(message: { tags: string[][] }, name: string): string | undefined {
  return tagValue(message.tags, name);
}

type OnAuth = (template: EventTemplate) => Promise<VerifiedEvent>;

/** Log in to `url` as the key behind `onauth`. The relays send their challenge a
 *  beat after connecting, so poll until it lands; an open relay never sends one. */
async function login(pool: SimplePool, url: string, onauth: OnAuth): Promise<void> {
  const relay = await pool.ensureRelay(url, { connectionTimeout: 6000 });
  for (let attempt = 0; attempt < AUTH_ATTEMPTS; attempt++) {
    try {
      await relay.auth(onauth);
      return;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!reason.includes('no challenge')) {
        // Reads then go unauthenticated and come back empty: say why here,
        // not as a missing reply later.
        console.warn(`  login refused by ${url}: ${reason}`);
        return;
      }
      await delay(AUTH_POLL_MS);
    }
  }
}

/** What to vary in a request, for the cases that send something off-protocol. */
export interface SendOptions {
  /** The sender's own time; a NIP-17 wrap and seal carry it too. */
  createdAt?: number;
  /** More recipients in the NIP-17 message, which makes it a group message. */
  extraRecipients?: string[];
}

export class E2EClient {
  readonly pubkey: string;
  readonly received: BrokerMessage[] = [];
  /** A throwaway key, readable so the report can open what this client sent and got. */
  readonly secretKey = generateSecretKey();
  private readonly pool = new SimplePool();
  private readonly subs: { close: () => void }[] = [];

  constructor(
    readonly name: string,
    private readonly relays: string[],
    private readonly broker: string,
  ) {
    this.pubkey = getPublicKey(this.secretKey);
  }

  private readonly onauth: OnAuth = (template) => Promise.resolve(finalizeEvent(template, this.secretKey));

  /** Log in to every relay that answers, then listen for the broker in both specs. */
  async start(): Promise<void> {
    const logins = await Promise.allSettled(this.relays.map((url) => login(this.pool, url, this.onauth)));
    if (!logins.some((l) => l.status === 'fulfilled')) throw new Error(`${this.name}: no relay reachable`);
    const since = nowSeconds() - 60;
    this.subs.push(
      this.pool.subscribeMany(
        this.relays,
        { kinds: [REGBY_KIND], authors: [this.broker], '#p': [this.pubkey], since },
        { onauth: this.onauth, onevent: (event) => this.onKind4(event) },
      ),
      this.pool.subscribeMany(
        this.relays,
        { kinds: [GIFT_WRAP_KIND], '#p': [this.pubkey], since },
        { onauth: this.onauth, onevent: (event) => this.onWrap(event) },
      ),
    );
  }

  close(): void {
    for (const sub of this.subs) sub.close();
    this.pool.destroy();
  }

  /** Send a request in `spec`; resolves with the id its replies name in `e`. */
  async send(
    spec: DmSpec,
    intent: string,
    content: string,
    extraTags: string[][] = [],
    options: SendOptions = {},
  ): Promise<string> {
    // One clock reading for both, so the expiry sits a fixed time after the stamp.
    const now = nowSeconds();
    const createdAt = options.createdAt ?? now;
    const head = [['p', this.broker], ['i', intent]];
    const expiration = ['expiration', String(now + REQUEST_EXPIRY_SECONDS)];
    if (spec === 'nip04') {
      const ciphertext =
        content === EMPTY_CONTENT ? EMPTY_CONTENT : nip04.encrypt(this.secretKey, this.broker, content);
      const event = finalizeEvent(
        { kind: REGBY_KIND, created_at: createdAt, tags: [...head, expiration, CLIENT_TAG, ...extraTags], content: ciphertext },
        this.secretKey,
      );
      await this.publish(event);
      return event.id;
    }
    const recipients = (options.extraRecipients ?? []).map((p) => ['p', p]);
    const rumor = rumorOf({ created_at: createdAt, tags: [...head, ...recipients, ...extraTags], content }, this.pubkey);
    await this.publish(sealAndWrap(rumor, this.secretKey, this.broker, [expiration, CLIENT_TAG]));
    return rumor.id;
  }

  /**
   * A NIP-17 request whose message claims `claimedAuthor` but whose seal this
   * key signs: what a forger would send. Resolves with the forged message's id.
   */
  async sendForged(claimedAuthor: string, intent: string, content: string): Promise<string> {
    const createdAt = nowSeconds();
    const rumor = rumorOf({ created_at: createdAt, tags: [['p', this.broker], ['i', intent]], content }, claimedAuthor);
    const expiration = ['expiration', String(createdAt + REQUEST_EXPIRY_SECONDS)];
    await this.publish(sealAndWrap(rumor, this.secretKey, this.broker, [expiration, CLIENT_TAG]));
    return rumor.id;
  }

  /** Whether the relays still serve the event with `id` to this key, as stored events. */
  async fetchable(id: string): Promise<boolean> {
    return new Promise((resolve) => {
      let found = false;
      const done = (): void => {
        clearTimeout(timer);
        sub.close();
        resolve(found);
      };
      const timer = setTimeout(done, 6000);
      const sub = this.pool.subscribeMany(
        this.relays,
        { ids: [id] },
        {
          onauth: this.onauth,
          onevent: () => {
            found = true;
          },
          oneose: done,
        },
      );
    });
  }

  /** Everything the broker sent naming `requestId` in `e`, in order of arrival. */
  repliesTo(requestId: string): BrokerMessage[] {
    return this.received.filter((m) => tag(m, 'e') === requestId);
  }

  /** Wait until `count` messages name `requestId`, or `ms` pass; returns what arrived. */
  async waitForReplies(requestId: string, count: number, ms: number): Promise<BrokerMessage[]> {
    const deadline = Date.now() + ms;
    while (this.repliesTo(requestId).length < count && Date.now() < deadline) await delay(100);
    return this.repliesTo(requestId);
  }

  private async publish(event: Event): Promise<void> {
    const results = await Promise.allSettled(this.pool.publish(this.relays, event, { onauth: this.onauth }));
    if (!results.some((r) => r.status === 'fulfilled')) {
      const reasons = results.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'));
      throw new Error(`${this.name}: no relay took the request (${reasons.join('; ')})`);
    }
  }

  private onKind4(event: Event): void {
    let content: string;
    try {
      content =
        event.content === EMPTY_CONTENT ? EMPTY_CONTENT : nip04.decrypt(this.secretKey, this.broker, event.content);
    } catch {
      return;
    }
    this.keep({
      spec: 'nip04',
      eventId: event.id,
      createdAt: event.created_at,
      tags: event.tags,
      content,
      receivedAt: Date.now(),
    });
  }

  private onWrap(wrap: Event): void {
    const message = openGiftWrap(wrap, this.secretKey, this.pubkey);
    // Only the broker's: the seal's signer is the message's author.
    if (message === null || message.pubkey !== this.broker) return;
    this.keep({
      spec: 'nip17',
      eventId: wrap.id,
      createdAt: message.created_at,
      tags: message.tags,
      content: message.content,
      receivedAt: Date.now(),
    });
  }

  /** The pool already drops an event id one relay repeats; keep each message once. */
  private keep(message: BrokerMessage): void {
    if (this.received.some((m) => m.eventId === message.eventId)) return;
    this.received.push(message);
  }
}

/**
 * A logged-in stranger who asks the relays for other people's ReGBY traffic.
 * Anything it receives is a leak.
 */
export class Eavesdropper {
  readonly seen: Event[] = [];
  private readonly secretKey = generateSecretKey();
  private readonly pool = new SimplePool();
  private readonly subs: { close: () => void }[] = [];

  constructor(private readonly relays: string[]) {}

  async start(targets: string[], broker: string): Promise<void> {
    const onauth: OnAuth = (template) => Promise.resolve(finalizeEvent(template, this.secretKey));
    await Promise.all(this.relays.map((url) => login(this.pool, url, onauth)));
    const since = nowSeconds() - 60;
    const keep = (event: Event) => this.seen.push(event);
    for (const filter of [
      { kinds: [REGBY_KIND, GIFT_WRAP_KIND], '#p': targets, since },
      { kinds: [REGBY_KIND], authors: [broker, ...targets], since },
    ]) {
      this.subs.push(this.pool.subscribeMany(this.relays, filter, { onauth, onevent: keep }));
    }
  }

  close(): void {
    for (const sub of this.subs) sub.close();
    this.pool.destroy();
  }
}
