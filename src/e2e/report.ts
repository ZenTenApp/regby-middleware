/**
 * The end-to-end report: what the run checked, and each chosen flow's events
 * as the relays stored them and as their recipients open them. Nothing in it is
 * written by hand. The mock relays record every event, the run's own keys open
 * it, and stable placeholders replace what changes from run to run (keys, ids,
 * signatures, codes, times, ciphertext), so two reports differ only where the
 * protocol did. `wireChanges` lists those differences against a baseline
 * report, in CI the last one from the pull request's base branch.
 */
import { nip04 } from 'nostr-tools';
import { getPublicKey, type Event } from 'nostr-tools/pure';
import { GIFT_WRAP_KIND, unwrapLayers, type Rumor } from '../nip17.ts';
import {
  CODE_TAG,
  CONFLICT_INTENT,
  CONTENT_DELIVERED_INTENT,
  EMPTY_CONTENT,
  FAILURE_INTENT,
  INTENT_TAG,
  REGBY_KIND,
  RELAY_MAX_EVENT_BYTES,
  REPLY_INTENT,
  SPEC_LABEL,
  tagValue,
  type DmSpec,
  type InboundIntent,
  type OutboundIntent,
} from '../protocol.ts';
import type { StoredEvent } from './mock-relay.ts';

/** First line of the PR comment, which CI looks for to update it in place. */
export const REPORT_MARKER = '<!-- regby-e2e-report -->';

/** GitHub refuses a comment over 65,536 characters; flows past this go to the artifact only. */
export const COMMENT_BUDGET = 60_000;

const REPORT_FORMAT = 1;
/** Longer texts are cut in the report; their length is still shown. */
const SHOWN_TEXT_CHARS = 160;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** The event number each intent has in docs/spec.md. */
const STEP = {
  request_regby_code: 1,
  [REPLY_INTENT.request_regby_code]: 2,
  [FAILURE_INTENT.busy]: 2,
  request_regby_content: 3,
  [REPLY_INTENT.request_regby_content]: 4,
  [FAILURE_INTENT.redeemed]: 4,
  [FAILURE_INTENT.expired]: 4,
  [FAILURE_INTENT.locked]: 4,
  [FAILURE_INTENT.notFound]: 4,
  [CONTENT_DELIVERED_INTENT]: 5,
  [CONFLICT_INTENT]: 5,
} as const satisfies Record<InboundIntent | OutboundIntent, number>;

const UNKNOWN_STEP = 9;

export interface CheckResult {
  section: string;
  label: string;
  ok: boolean;
  detail: string | null;
}

/** A flow to show: every stored event that is one of `requests` or names one in `e`. */
export interface FlowSpec {
  title: string;
  note: string | null;
  /** Shown open in the comment; the expected flow. */
  expanded: boolean;
  requests: string[];
}

export interface WireLayer {
  title: string;
  /** An event with placeholders, or decrypted NIP-04 text. */
  body: Record<string, unknown> | string;
}

export interface WireEvent {
  /** Identity across reports: step, intent, sender and recipient, and which repeat. */
  key: string;
  step: number;
  intent: string;
  from: string;
  to: string;
  spec: DmSpec;
  bytes: number;
  relays: string[];
  /** Set when the event's stamp is far from when the relay got it, e.g. a backdated request. */
  stamp: string | null;
  layers: WireLayer[];
}

export interface WireFlow {
  title: string;
  note: string | null;
  expanded: boolean;
  events: WireEvent[];
}

export interface E2EReport {
  format: typeof REPORT_FORMAT;
  commit: string | null;
  relays: string;
  durationSeconds: number;
  /** The test broker's NIP-40 expiry, which the placeholders show relative to `<t>`. */
  eventExpirySeconds: number;
  checks: CheckResult[];
  /** Null on live relays, which the run cannot record. */
  wire: WireFlow[] | null;
}

/** The run's own keys, by role name, so the report can open what they sent and received. */
export class KeyRing {
  private readonly keys = new Map<string, { name: string; secretKey: Uint8Array }>();

  add(name: string, secretKey: Uint8Array): void {
    this.keys.set(getPublicKey(secretKey), { name, secretKey });
  }

  name(pubkey: string): string | undefined {
    return this.keys.get(pubkey)?.name;
  }

  secret(pubkey: string): Uint8Array | undefined {
    return this.keys.get(pubkey)?.secretKey;
  }
}

// ---------- opening what the relays stored ----------

/** A kind 4 with its content decrypted, or a NIP-17 inner message: same fields. */
type Message = Rumor;

interface Opened {
  spec: DmSpec;
  stored: Event;
  relays: string[];
  seq: number;
  receivedAt: number;
  seal: Event | null;
  /** The kind 4 with its content decrypted, or the NIP-17 inner message. */
  message: Message;
}

function openKind4(event: Event, keys: KeyRing): Message | null {
  const { id, pubkey, created_at, kind, tags } = event;
  if (event.content === EMPTY_CONTENT) return { id, pubkey, created_at, kind, tags, content: EMPTY_CONTENT };
  const recipient = tagValue(event.tags, 'p');
  const author = keys.secret(pubkey);
  const [secretKey, peer] = author ? [author, recipient] : [recipient ? keys.secret(recipient) : undefined, pubkey];
  if (!secretKey || !peer) return null;
  try {
    return { id, pubkey, created_at, kind, tags, content: nip04.decrypt(secretKey, peer, event.content) };
  } catch {
    return null;
  }
}

/** A wrap's layers, opened with its recipient's key and nothing else checked: forged and group messages show as sent. */
function openWrap(wrap: Event, keys: KeyRing): { seal: Event; message: Message } | null {
  const recipient = tagValue(wrap.tags, 'p');
  const secretKey = recipient ? keys.secret(recipient) : undefined;
  const layers = secretKey ? unwrapLayers(wrap, secretKey) : null;
  return layers && { seal: layers.seal, message: layers.rumor };
}

/** Every stored event the run's keys can open, once each, with the relays that hold it. */
function openAll(stored: StoredEvent[], keys: KeyRing): Opened[] {
  const byId = new Map<string, StoredEvent[]>();
  for (const s of stored) byId.set(s.event.id, [...(byId.get(s.event.id) ?? []), s]);
  const opened: Opened[] = [];
  for (const copies of byId.values()) {
    const first = copies[0];
    if (!first) continue;
    const base = {
      stored: first.event,
      relays: copies.map((c) => c.relay).sort(),
      seq: first.seq,
      receivedAt: first.receivedAt,
    };
    if (first.event.kind === REGBY_KIND) {
      const message = openKind4(first.event, keys);
      if (message) opened.push({ ...base, spec: 'nip04', seal: null, message });
    } else if (first.event.kind === GIFT_WRAP_KIND) {
      const layers = openWrap(first.event, keys);
      if (layers) opened.push({ ...base, spec: 'nip17', ...layers });
    }
  }
  return opened;
}

// ---------- placeholders ----------

interface Placeholders {
  keys: KeyRing;
  /** Request id to `<event N id>`. */
  ids: Map<string, string>;
  /** The sender's stamp on the message: `<t>`, and every other time relative to it. */
  anchor: number;
}

const UNITS: readonly [number, string][] = [
  [86_400, 'd'],
  [3_600, 'h'],
  [60, 'min'],
  [1, 's'],
];

/** `seconds` in the largest unit that divides it exactly. */
function span(seconds: number): string {
  const [size, unit] = UNITS.find(([s]) => seconds >= s && seconds % s === 0) ?? [1, 's'];
  return `${seconds / size} ${unit}`;
}

/**
 * How far the relay event's stamp sits from its arrival, when that is more than
 * clock jitter. Whole minutes, so the note reads the same from run to run.
 */
function stampNote(o: Opened): string | null {
  const minutes = Math.round((o.receivedAt - o.stored.created_at) / 60);
  if (minutes === 0) return null;
  return `stamped ${span(Math.abs(minutes) * 60)} ${minutes > 0 ? 'before' : 'after'} it reached the relay`;
}

function relativeTime(value: number, anchor: number): string {
  const delta = value - anchor;
  if (delta === 0) return '<t>';
  return `<t ${delta > 0 ? '+' : '-'} ${span(Math.abs(delta))}>`;
}

/** A run key as `<role>`, a request id as `<event N id>`, anything else as `fallback`. */
function hexLabel(value: string, p: Placeholders, fallback: string): string {
  const name = p.keys.name(value);
  return p.ids.get(value) ?? (name === undefined ? fallback : `<${name}>`);
}

function renderTag(tag: string[], p: Placeholders): string[] {
  const [name = '', ...values] = tag;
  if (name === 'expiration') return [name, ...values.map((v) => relativeTime(Number(v), p.anchor))];
  if (name === CODE_TAG) return [name, ...values.map(() => '<code>')];
  return [name, ...values.map((v) => (HEX64_RE.test(v) ? hexLabel(v, p, '<hex>') : v))];
}

function shownText(text: string): string {
  return text.length <= SHOWN_TEXT_CHARS ? text : `${text.slice(0, SHOWN_TEXT_CHARS)}… (${text.length} characters)`;
}

/** An event in canonical NIP-01 field order, with `content` already rendered. */
function renderEvent(
  event: Message | Event,
  p: Placeholders,
  content: string,
  idFallback: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: hexLabel(event.id, p, idFallback),
    pubkey: hexLabel(event.pubkey, p, '<one-time key>'),
    created_at: relativeTime(event.created_at, p.anchor),
    kind: event.kind,
    tags: event.tags.map((t) => renderTag(t, p)),
    content,
  };
  if ('sig' in event) out.sig = '<sig>';
  return out;
}

const ciphertext = (spec: string, payload: string): string =>
  payload === EMPTY_CONTENT ? EMPTY_CONTENT : `<${spec} ciphertext, ${payload.length} chars>`;

function layers(o: Opened, p: Placeholders): WireLayer[] {
  if (o.seal === null) {
    return [
      { title: 'On the relay: kind 4', body: renderEvent(o.stored, p, ciphertext('NIP-04', o.stored.content), '<id>') },
      { title: 'Content, decrypted', body: shownText(o.message.content) },
    ];
  }
  return [
    {
      title: 'On the relay: kind 1059 gift wrap',
      body: renderEvent(o.stored, p, ciphertext('NIP-44', o.stored.content), '<wrap id>'),
    },
    { title: 'Seal: kind 13, inside the wrap', body: renderEvent(o.seal, p, ciphertext('NIP-44', o.seal.content), '<seal id>') },
    {
      title: 'Message: kind 14, inside the seal',
      body: renderEvent(o.message, p, shownText(o.message.content), '<id>'),
    },
  ];
}

function stepOf(intent: string): number {
  return Object.hasOwn(STEP, intent) ? STEP[intent as keyof typeof STEP] : UNKNOWN_STEP;
}

function buildFlow(spec: FlowSpec, opened: Opened[], keys: KeyRing): WireFlow {
  const wanted = new Set(spec.requests);
  const members = opened
    .filter((o) => wanted.has(o.message.id) || wanted.has(tagValue(o.message.tags, 'e') ?? ''))
    .map((o) => ({ o, intent: tagValue(o.message.tags, INTENT_TAG) ?? '(none)' }))
    .map((m) => ({ ...m, step: stepOf(m.intent) }))
    .sort((a, b) => a.step - b.step || a.o.message.created_at - b.o.message.created_at || a.o.seq - b.o.seq);

  const requests = members.filter((m) => wanted.has(m.o.message.id));
  const ids = new Map<string, string>();
  for (const m of requests) {
    const sameStep = requests.filter((r) => r.step === m.step);
    const which = sameStep.length > 1 ? ` (${sameStep.indexOf(m) + 1})` : '';
    ids.set(m.o.message.id, `<event ${m.step} id${which}>`);
  }

  const nameOf = (pubkey: string): string => keys.name(pubkey) ?? 'unknown';
  const seen = new Map<string, number>();
  const events = members.map(({ o, intent, step }): WireEvent => {
    const from = nameOf(o.message.pubkey);
    const named = o.message.tags.flatMap((t) => (t[0] === 'p' && t[1] !== undefined ? [nameOf(t[1])] : [])).join(', ');
    // NIP-17's sender copy: the same message, wrapped for its own author.
    const copy = o.spec === 'nip17' && tagValue(o.stored.tags, 'p') === o.message.pubkey;
    const to = copy ? `${from} (copy of the one to ${named})` : named;
    const base = `${step} ${intent} ${from} → ${to}`;
    const repeat = (seen.get(base) ?? 0) + 1;
    seen.set(base, repeat);
    return {
      key: repeat > 1 ? `${base} (${repeat})` : base,
      step,
      intent,
      from,
      to,
      spec: o.spec,
      bytes: Buffer.byteLength(JSON.stringify(o.stored)),
      relays: o.relays,
      stamp: stampNote(o),
      layers: layers(o, { keys, ids, anchor: o.message.created_at }),
    };
  });
  return { title: spec.title, note: spec.note, expanded: spec.expanded, events };
}

export function buildReport(input: {
  commit: string | null;
  relays: string;
  durationSeconds: number;
  eventExpirySeconds: number;
  checks: CheckResult[];
  flows: FlowSpec[];
  stored: StoredEvent[] | null;
  keys: KeyRing;
}): E2EReport {
  const opened = input.stored === null ? null : openAll(input.stored, input.keys);
  const flows = [...input.flows].sort((a, b) => Number(b.expanded) - Number(a.expanded));
  return {
    format: REPORT_FORMAT,
    commit: input.commit,
    relays: input.relays,
    durationSeconds: input.durationSeconds,
    eventExpirySeconds: input.eventExpirySeconds,
    checks: input.checks,
    wire: opened === null ? null : flows.map((f) => buildFlow(f, opened, input.keys)),
  };
}

/** A report read back from disk, or null if it is not one this code wrote. */
export function parseReport(json: string): E2EReport | null {
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== 'object' || value === null) return null;
    const v = value as Record<string, unknown>;
    return v.format === REPORT_FORMAT && Array.isArray(v.checks) ? (value as E2EReport) : null;
  } catch {
    return null;
  }
}

/** JSON with each array of plain values on one line: a tag reads as `["p", "<broker>"]`. */
function formatJson(value: unknown, indent = ''): string {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v !== 'object' || v === null)) return `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
    return `[\n${value.map((v) => inner + formatJson(v, inner)).join(',\n')}\n${indent}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatJson(v, inner)}`);
    return entries.length === 0 ? '{}' : `{\n${entries.join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}

// ---------- comparing with a baseline ----------

function eventLines(event: WireEvent): string[] {
  const head = [`${event.spec}, ${event.bytes} bytes, on ${event.relays.join(', ')}`, event.stamp].filter(Boolean).join(', ');
  return [head, ...event.layers.flatMap((l) => [`# ${l.title}`, ...formatJson(l.body).split('\n')])];
}

/** A line diff by longest common subsequence: ` `, `-` and `+` lines, long unchanged runs folded. */
function lineDiff(before: string[], after: string[]): string[] {
  const n = before.length;
  const m = after.length;
  const width = m + 1;
  const lcs = new Array<number>((n + 1) * width).fill(0);
  const at = (i: number, j: number): number => lcs[i * width + j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = before[i] === after[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) {
      out.push(`  ${before[i++]}`);
      j++;
    } else if (i < n && (j === m || at(i + 1, j) >= at(i, j + 1))) out.push(`- ${before[i++]}`);
    else out.push(`+ ${after[j++]}`);
  }
  return foldUnchanged(out);
}

/** Keep two lines of context around each change. */
function foldUnchanged(lines: string[]): string[] {
  const near = (i: number): boolean => lines.slice(Math.max(0, i - 2), i + 3).some((l) => !l.startsWith('  '));
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (near(i)) out.push(line);
    else if (out.at(-1) !== '  …') out.push('  …');
  });
  return out;
}

const diffBlock = (lines: string[]): string => ['```diff', ...lines, '```'].join('\n');

/** Markdown listing every flow and event that differs from `baseline`, or saying none does. */
export function wireChanges(current: WireFlow[], baseline: WireFlow[]): string {
  const parts: string[] = [];
  for (const flow of current) {
    const before = baseline.find((f) => f.title === flow.title);
    if (!before) {
      parts.push(`- **${flow.title}**: new flow`);
      continue;
    }
    for (const event of flow.events) {
      const old = before.events.find((e) => e.key === event.key);
      if (!old) {
        parts.push(`- **${flow.title}**, event ${event.step} \`${event.intent}\` to ${event.to}: new`);
        continue;
      }
      const a = eventLines(old);
      const b = eventLines(event);
      if (a.join('\n') === b.join('\n')) continue;
      parts.push(`- **${flow.title}**, event ${event.step} \`${event.intent}\` to ${event.to}:\n\n${diffBlock(lineDiff(a, b))}`);
    }
    for (const old of before.events) {
      if (!flow.events.some((e) => e.key === old.key)) {
        parts.push(`- **${flow.title}**, event ${old.step} \`${old.intent}\` to ${old.to}: gone`);
      }
    }
  }
  for (const flow of baseline) {
    if (!current.some((f) => f.title === flow.title)) parts.push(`- **${flow.title}**: flow gone`);
  }
  return parts.length === 0 ? 'No event changed.' : parts.join('\n');
}

// ---------- markdown ----------

const formatInt = (n: number): string => n.toLocaleString('en-US');

function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes === 0 ? `${seconds} s` : `${minutes} min ${seconds % 60} s`;
}

function codeBlock(language: string, body: string): string {
  return ['```' + language, body, '```'].join('\n');
}

function renderLayer(layer: WireLayer): string {
  if (typeof layer.body === 'string') {
    if (layer.body === EMPTY_CONTENT) return `${layer.title}: empty, \`""\` sent raw, not encrypted`;
    // As a JSON string: control characters in a dropped binary text stay escaped.
    return `${layer.title}\n\n${codeBlock('json', JSON.stringify(layer.body))}`;
  }
  return `${layer.title}\n\n${codeBlock('json', formatJson(layer.body))}`;
}

function renderEventBlock(event: WireEvent): string {
  return [
    `**Event ${event.step}: \`${event.intent}\`**, ${event.from} → ${event.to}`,
    [
      SPEC_LABEL[event.spec],
      `${formatInt(event.bytes)} of ${formatInt(RELAY_MAX_EVENT_BYTES)} bytes`,
      `stored on ${event.relays.join(', ')}`,
      ...(event.stamp === null ? [] : [event.stamp]),
    ].join(' · '),
    ...event.layers.map(renderLayer),
  ].join('\n\n');
}

function renderFlow(flow: WireFlow): string {
  const body = [
    ...(flow.note ? [`_${flow.note}_`] : []),
    ...(flow.events.length === 0 ? ['No event recorded.'] : flow.events.map(renderEventBlock)),
  ].join('\n\n---\n\n');
  if (flow.expanded) return `#### ${flow.title}\n\n${body}`;
  return `<details>\n<summary><b>${flow.title}</b> (${flow.events.length} events)</summary>\n\n${body}\n\n</details>`;
}

function legend(eventExpirySeconds: number): string {
  return [
    "Every event below is what the mock relays stored in this run, opened with the run's own keys. Run-specific values are placeholders, so a change here is a change in the protocol:",
    '',
    "- `<merchant>`, `<customer>`, `<broker>` and the like: the run's keys. `<one-time key>`: the throwaway signer of a gift wrap.",
    '- `<event 1 id>`, `<event 3 id>`: the request a reply names in `e`. `<code>`: the minted code. `<sig>`, `<id>`: signatures and other ids.',
    `- \`<t>\`: the time the sender stamped on the message; every other time in the event is relative to it. The test broker's events expire after ${span(eventExpirySeconds)}, production's after 72 h less a minute.`,
    '- Ciphertext is shown by its length only.',
  ].join('\n');
}

function summaryTable(checks: CheckResult[]): string {
  const sections: string[] = [];
  for (const c of checks) if (!sections.includes(c.section)) sections.push(c.section);
  const rows = sections.map((s) => {
    const of = checks.filter((c) => c.section === s);
    const failed = of.filter((c) => !c.ok).length;
    return `| ${failed === 0 ? '✅' : '❌'} ${s} | ${of.length - failed} | ${failed} |`;
  });
  return ['| Scenario | Passed | Failed |', '| --- | ---: | ---: |', ...rows].join('\n');
}

function failureList(checks: CheckResult[]): string | null {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length === 0) return null;
  const lines = failed.map((c) => `- **${c.section}**: ${c.label}${c.detail ? `: \`${c.detail.slice(0, 300)}\`` : ''}`);
  return `### Failed checks\n\n${lines.join('\n')}`;
}

/** What a pull request's wire is compared with: its base branch's last report, null while there is none. */
export interface Baseline {
  branch: string;
  report: E2EReport | null;
}

/**
 * The report as markdown. `baseline` undefined leaves out the comparison.
 * Past `budget` characters the remaining flows are left to the artifact.
 */
export function renderMarkdown(report: E2EReport, baseline: Baseline | undefined, budget = Infinity): string {
  const failed = report.checks.filter((c) => !c.ok).length;
  const total = report.checks.length;
  const verdict = failed === 0 ? `✅ all ${total} checks passed` : `❌ ${failed} of ${total} checks failed`;
  const commit = report.commit ? `\`${report.commit.slice(0, 7)}\` · ` : '';
  const failures = failureList(report.checks);
  const head = [
    REPORT_MARKER,
    `## ReGBY end-to-end: ${verdict}`,
    `${commit}${report.relays} · ${duration(report.durationSeconds)}`,
    summaryTable(report.checks),
    ...(failures === null ? [] : [failures]),
  ];
  if (baseline !== undefined && report.wire !== null) {
    const branch = `\`${baseline.branch}\``;
    const changes =
      baseline.report === null || baseline.report.wire === null
        ? `No baseline: ${branch} has no report yet.`
        : wireChanges(report.wire, baseline.report.wire);
    head.push(`### Wire changes vs ${branch}\n\n${changes}`);
  }
  if (report.wire === null) return [...head, '_Live relays: the wire is recorded only on the mock relays._'].join('\n\n');

  const parts = [...head, `### Wire\n\n${legend(report.eventExpirySeconds)}`];
  let used = parts.join('\n\n').length;
  const flows = report.wire.map(renderFlow);
  let shown = 0;
  for (const flow of flows) {
    if (used + flow.length + 2 > budget) break;
    parts.push(flow);
    used += flow.length + 2;
    shown++;
  }
  if (shown < flows.length) {
    parts.push(`_${flows.length - shown} more flows are in the \`e2e-report\` artifact, too long for a comment._`);
  }
  return parts.join('\n\n');
}
