/**
 * A stand-in for the dedicated DM relays, in process, so the end-to-end run
 * needs no network and can gate a pull request. It enforces what the broker
 * depends on, as the probes of 2026-11-29 and 2026-12-23 found it on the DM
 * relays:
 *   - NIP-42: a challenge on connect (dm1 sends its own only once asked to
 *     read or write); reads and writes need a logged-in key.
 *   - an unauthenticated read refused the way dm1 and dm3 refuse it, `CLOSED
 *     auth-required:`, or answered the way dm2 (nostr-rs-relay) does, a plain
 *     EOSE on a subscription that stays deaf (`UnauthedRead`).
 *   - a kind 4 served only to its author and `p`, a kind 1059 only to its `p`.
 *   - kinds 4 and 1059 only (kind 5 refused), a `client` tag on every write,
 *     event JSON at most 4096 bytes, and nothing served past its NIP-40
 *     expiration.
 *
 * One rule is the spec's, not the relays': an expiration over 72 h out is
 * refused, so a run fails when the broker stamps one.
 *
 * The size and `client` refusals carry the real relays' strings; the others
 * are this mock's own wording.
 *
 * Every event it stores is kept in `stored`, which the report renders.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Filter } from 'nostr-tools';
import { matchFilter } from 'nostr-tools/filter';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import { WebSocketServer, type WebSocket } from 'ws';
import { GIFT_WRAP_KIND, isSignedEvent } from '../nip17.ts';
import { MAX_EXPIRY_SECONDS, RELAY_MAX_EVENT_BYTES, REGBY_KIND, tagValue } from '../protocol.ts';
import { nowSeconds } from '../time.ts';

/** How a relay answers a read from a connection that has not logged in. */
export type UnauthedRead = 'closed' | 'eose';

const AUTH_KIND = 22242;
/** How far an AUTH event's stamp may be from the relay's clock. */
const AUTH_WINDOW_SECONDS = 600;
const STORED_KINDS = new Set([REGBY_KIND, GIFT_WRAP_KIND]);

export interface StoredEvent {
  event: Event;
  /** The relay's name, as the report shows it. */
  relay: string;
  /** Arrival order across every mock relay in the process. */
  seq: number;
  /** The relay's clock when it stored the event, unix seconds. */
  receivedAt: number;
}

interface Subscription {
  filters: Filter[];
  /** Opened before login on a relay that answers that with a bare EOSE: never delivers. */
  deaf: boolean;
}

interface Connection {
  socket: WebSocket;
  challenge: string;
  authed: Set<string>;
  subs: Map<string, Subscription>;
}

let nextSeq = 0;

function expirationOf(event: Event): number | null {
  const value = Number(tagValue(event.tags, 'expiration'));
  return Number.isSafeInteger(value) ? value : null;
}

function isFilter(value: unknown): value is Filter {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Who may read `event`: a kind 4's author and recipient, a wrap's recipient. */
function visible(conn: Connection, event: Event): boolean {
  const recipients = event.tags.filter((t) => t[0] === 'p').map((t) => t[1]);
  if (recipients.some((p) => p !== undefined && conn.authed.has(p))) return true;
  return event.kind === REGBY_KIND && conn.authed.has(event.pubkey);
}

/** Stored events matching `filter`, newest first, cut to its `limit`. */
function query(events: Event[], filter: Filter): Event[] {
  const matching = events.filter((e) => matchFilter(filter, e)).sort((a, b) => b.created_at - a.created_at);
  return filter.limit === undefined ? matching : matching.slice(0, filter.limit);
}

export class MockRelay {
  readonly stored: StoredEvent[] = [];
  private readonly byId = new Map<string, StoredEvent>();
  private readonly conns = new Set<Connection>();
  private wedged = false;

  private constructor(
    readonly name: string,
    readonly url: string,
    private readonly server: WebSocketServer,
    private readonly unauthedRead: UnauthedRead,
  ) {
    server.on('connection', (socket) => this.accept(socket));
  }

  static async start(name: string, unauthedRead: UnauthedRead): Promise<MockRelay> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;
    return new MockRelay(name, `ws://127.0.0.1:${port}`, server, unauthedRead);
  }

  /**
   * Turn this relay into the failure that once hung production replies: still
   * connected, never answering. Sockets stop being read, so not even a ping
   * gets its pong.
   */
  wedge(): void {
    this.wedged = true;
    for (const conn of this.conns) conn.socket.pause();
  }

  async close(): Promise<void> {
    for (const conn of this.conns) conn.socket.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private accept(socket: WebSocket): void {
    const conn: Connection = { socket, challenge: randomUUID(), authed: new Set(), subs: new Map() };
    this.conns.add(conn);
    socket.on('close', () => this.conns.delete(conn));
    socket.on('message', (data) => this.receive(conn, String(data)));
    if (this.wedged) {
      socket.pause();
      return;
    }
    this.send(conn, ['AUTH', conn.challenge]);
  }

  private send(conn: Connection, message: unknown[]): void {
    if (conn.socket.readyState === conn.socket.OPEN) conn.socket.send(JSON.stringify(message));
  }

  private receive(conn: Connection, raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      this.send(conn, ['NOTICE', 'invalid: not JSON']);
      return;
    }
    if (!Array.isArray(message)) return;
    const [type, first, ...rest] = message as unknown[];
    if (type === 'AUTH') this.auth(conn, first);
    else if (type === 'EVENT') this.write(conn, first);
    else if (type === 'REQ' && typeof first === 'string') this.read(conn, first, rest.filter(isFilter));
    else if (type === 'CLOSE' && typeof first === 'string') conn.subs.delete(first);
    else this.send(conn, ['NOTICE', 'invalid: unknown message']);
  }

  private auth(conn: Connection, value: unknown): void {
    if (!isSignedEvent(value)) return;
    const relayTag = tagValue(value.tags, 'relay');
    const ok =
      value.kind === AUTH_KIND &&
      verifyEvent(value) &&
      tagValue(value.tags, 'challenge') === conn.challenge &&
      relayTag !== undefined &&
      URL.canParse(relayTag) &&
      new URL(relayTag).host === new URL(this.url).host &&
      Math.abs(value.created_at - nowSeconds()) <= AUTH_WINDOW_SECONDS;
    if (ok) conn.authed.add(value.pubkey);
    this.send(conn, ['OK', value.id, ok, ok ? '' : 'invalid: auth event rejected']);
  }

  private refusal(conn: Connection, event: Event): string | null {
    if (!verifyEvent(event)) return 'invalid: bad event id or signature';
    if (conn.authed.size === 0) return 'auth-required: log in to write';
    if (Buffer.byteLength(JSON.stringify(event)) > RELAY_MAX_EVENT_BYTES) return 'blocked: event exceeds size limit';
    if (!STORED_KINDS.has(event.kind)) return `blocked: kind ${event.kind} not accepted`;
    if (tagValue(event.tags, 'client') === undefined) return 'invalid: missing required tag: client';
    const expiration = expirationOf(event);
    const now = nowSeconds();
    if (expiration !== null && expiration <= now) return 'invalid: event has expired';
    if (expiration !== null && expiration > now + MAX_EXPIRY_SECONDS) return 'blocked: expiration too far out';
    return null;
  }

  private write(conn: Connection, value: unknown): void {
    if (!isSignedEvent(value)) {
      this.send(conn, ['NOTICE', 'invalid: not an event']);
      return;
    }
    const refusal = this.refusal(conn, value);
    if (refusal !== null) {
      this.send(conn, ['OK', value.id, false, refusal]);
      return;
    }
    if (this.byId.has(value.id)) {
      this.send(conn, ['OK', value.id, true, 'duplicate: already have this event']);
      return;
    }
    const stored: StoredEvent = { event: value, relay: this.name, seq: nextSeq++, receivedAt: nowSeconds() };
    this.stored.push(stored);
    this.byId.set(value.id, stored);
    this.send(conn, ['OK', value.id, true, '']);
    for (const other of this.conns) {
      if (!visible(other, value)) continue;
      for (const [subId, sub] of other.subs) {
        if (!sub.deaf && sub.filters.some((f) => matchFilter(f, value))) this.send(other, ['EVENT', subId, value]);
      }
    }
  }

  private read(conn: Connection, subId: string, filters: Filter[]): void {
    if (conn.authed.size === 0) {
      if (this.unauthedRead === 'closed') {
        this.send(conn, ['CLOSED', subId, 'auth-required: log in to read']);
        return;
      }
      conn.subs.set(subId, { filters, deaf: true });
      this.send(conn, ['EOSE', subId]);
      return;
    }
    conn.subs.set(subId, { filters, deaf: false });
    const now = nowSeconds();
    const live = this.stored
      .map((s) => s.event)
      .filter((e) => visible(conn, e) && (expirationOf(e) ?? Infinity) > now);
    const sent = new Set<string>();
    for (const event of filters.flatMap((f) => query(live, f))) {
      if (sent.has(event.id)) continue;
      sent.add(event.id);
      this.send(conn, ['EVENT', subId, event]);
    }
    this.send(conn, ['EOSE', subId]);
  }
}
