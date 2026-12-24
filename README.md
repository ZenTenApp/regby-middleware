# regby-middleware

Nostr broker for **ReGBY**, an open protocol any app can use: one-time 8-digit
codes that pair two users and can hand a short text from one to the other. The
protocol is defined in [docs/spec.md](docs/spec.md).

A merchant sends the broker any text (a note, a link, a payment request, or
nothing, just to pair) in an encrypted Nostr DM and gets back an 8-digit code.
The customer types the code into their app, which sends it to the broker and
receives the merchant's text. The broker then tells each side who the other
was. *Merchant* and *customer* are the spec's role names: the user who shows
the code and the user who types it.

```mermaid
sequenceDiagram
    autonumber
    participant M as Merchant
    participant B as Broker
    participant C as Customer
    rect rgba(59, 130, 246, 0.15)
    Note over M,B: Mint
    M->>B: request_regby_code (text)
    B->>M: regby_code (text, code tag)
    end
    Note over M,C: the merchant shows the code, the customer types it
    rect rgba(16, 185, 129, 0.15)
    Note over B,C: Redeem
    C->>B: request_regby_content (code tag)
    B->>C: regby_content (text, from = merchant)
    B->>M: regby_content_delivered (text, to = customer)
    Note over M,C: regby_code_already_redeemed to each other customer who sends the code in time, a bare regby_conflict to the merchant for each
    end
    rect rgba(245, 158, 11, 0.15)
    Note over M,C: After the match: direct, the broker never sees it
    C-->>M: message tagged regby_code (optional)
    end
```

Events 1 to 5 go through the broker. Event 6 does not: after the match the
two users message each other directly, and the customer's client tags its
message (a reply, or a payment confirmation) with the code, so the merchant
can tell it apart from a stranger's. Details:
[docs/spec.md, After the match](docs/spec.md#after-the-match).

The code never travels in a message's content, only in its plaintext
`regby_code` tag. A code works once, within one minute of the merchant's
request; inside that minute the customer who got the text can fetch it again.
Anyone else who sends it inside that minute gets
`regby_code_already_redeemed`, and the merchant gets a bare `regby_conflict`
(no text, no `to`) for each of them, next to the one `regby_content_delivered`
for the customer who got the text. The merchant's app shows the conflict as a
warning: whoever was first may have read the code off the merchant's screen.
After the minute the code answers `regby_code_expired` until it is an hour old, then
`regby_code_locked` until 72 h, and only then can the number be issued again.

Every message is an encrypted DM, NIP-17 (recommended) or NIP-04, on
dedicated DM relays that serve a DM only to its recipient (and a kind 4 to its
author) ([Read access](docs/protocol.md#read-access)). The broker answers each
request in the spec it came in, so a merchant and a customer never need to
share one ([Two DM specs](docs/protocol.md#two-dm-specs)). The broker holds **no user keys and
no funds**, only its own Nostr key, and never interprets the content it
carries: validating it is the recipient's job.

## Documentation

| doc | for |
| --- | --- |
| [docs/spec.md](docs/spec.md) | Public protocol spec, for client implementers: events 1 to 5, failures, event 6 and match records |
| [docs/protocol.md](docs/protocol.md) | Wire format, intents, failure states, code lifecycle, safeguards |
| [docs/flow-examples.md](docs/flow-examples.md) | Every event of a full exchange, tag by tag |
| [docs/configuration.md](docs/configuration.md) | Every environment variable, for the broker and the audit sink |
| [docs/deployment.md](docs/deployment.md) | Containers, audit sink setup, CI deploy, operations, backups, upgrades |
| [docs/audit-events.md](docs/audit-events.md) | The audit table: columns, events, reasons |
| [docs/audit-queries.sql](docs/audit-queries.sql) | Ready-made audit queries |
| [docs/recipient-checks.md](docs/recipient-checks.md) | Content checks every app must do: the broker does none |

## Quick start

Requires Node 22.5 or newer (`node:sqlite`).

```bash
npm install               # also enables the gitleaks pre-commit scan (`prepare`)
cp .env.example .env      # set REGBY_PRIVATE_KEY and REGBY_RELAYS
npm run dev               # broker, restarts on change
```

The boot log prints the broker's `pubkey`, which must be the key its operator
publishes ([docs/spec.md, The broker's key](docs/spec.md#the-brokers-key)).
Set `REGBY_EXPECTED_PUBKEY` to have the broker check it. Use a separate key for
local runs, or the local broker will answer production traffic on the shared
relays.

`REGBY_RELAYS` must only list relays with that read rule. Codes ride in
plaintext tags, so on a public relay any reader can see a live code and redeem
it before the customer does.

### With Docker

```bash
docker compose up -d --build                       # broker only
docker compose -f docker-compose.yml -f docker-compose.audit.yml up -d --build   # broker + audit sink
```

Full setup, including the audit database and CI: [docs/deployment.md](docs/deployment.md).

### Audit sink locally

The sink needs a Postgres reachable over verified TLS and its CA file.

```bash
# in .env, alongside the broker's settings:
#   REGBY_AUDIT_URL=http://127.0.0.1:8787/events
#   REGBY_AUDIT_TOKEN=<32+ characters>
#   REGBY_AUDIT_DATABASE_URL=postgres://...
#   REGBY_AUDIT_DATABASE_CA=certs/db-ca.pem
npm run dev:audit-sink    # in a second terminal
```

## Scripts

| script | does |
| --- | --- |
| `npm run dev` / `npm run dev:audit-sink` | Run from source with `tsx`, reload on change |
| `npm run build` | Compile to `dist/` (tests excluded) |
| `npm start` / `npm run start:audit-sink` | Run the compiled build |
| `npm run typecheck` | `tsc --noEmit` over sources and tests |
| `npm test` | Node test runner. The Postgres tests run only with `REGBY_AUDIT_TEST_DATABASE_URL` and `REGBY_AUDIT_TEST_DATABASE_CA` set |
| `npm run test:coverage` | The same, with coverage to `coverage/` (pull requests show it as a comment) |
| `npm run hooks:install` | Install the pinned gitleaks and enable `.githooks/pre-commit`; `npm install` runs it, outside CI |
| `npm run e2e` | End-to-end run on mock relays, or the real DM relays with `E2E_RELAYS` (see below) |

## End-to-end tests

`npm run e2e` starts a broker in-process with a fresh throwaway key, 12 s
codes and a temporary store, and drives it with fresh client keys. By default
it runs on two mock relays in the same process (`src/e2e/mock-relay.ts`),
about 75 s. They enforce what the broker depends on in the DM relays: NIP-42
AUTH, a kind 4 served only to its author and `p` and a wrap only to its `p`,
an unauthenticated read refused as dm1 and dm3 refuse it (`CLOSED auth-required:`) or
answered as dm2 does (a bare EOSE that stays deaf), a `client` tag on every
write, 4096 bytes per event, expiration honoured, kind 5 refused. They also
refuse an expiration over 72 h out, which the real relays do not, to catch a
reply past the spec's limit.

It covers every merchant/customer spec pairing (NIP-04 and NIP-17), several
customers and a retry in the other spec, codes by age, guessing and the
blacklist, empty, at-the-limit and too-long texts, NIP-17 wraps the broker
must ignore (group, forged seal, backdated), `regby_code_busy`, a logged-in
stranger seeing nothing, the audit `spec` of each row, replies gone after
their expiry, and a wedged relay (connected, never answering) that must not
hold back the other one.

`npm run e2e -- --report <dir>` also writes the report there:
`e2e-report.json`, `e2e-report.md` and `comment.md` (the same, cut to fit a
GitHub comment). Besides the checks, it shows every event of each flow as the
relays stored it and as its recipient opens it (wrap, seal, message), with
placeholders for what changes from run to run (keys, ids, codes, times,
ciphertext). Two runs of the same code give the same report, so
`--baseline <e2e-report.json>` lists only what changed on the wire.

### In CI

`.github/workflows/checks.yml` runs on every pull request into a deployed
branch (`main`, `staging`, `staging-2`): typecheck and unit tests with
coverage, the end-to-end on the mock relays, and a gitleaks scan of the
commits the pull request adds. The coverage table and the end-to-end report
each go on the pull request as one comment, updated on every push. The report
has "Wire changes vs `<branch>`" against the report of the base branch's last
push, and is in full in the job summary and the `e2e-report` artifact. A push
to one of those branches runs the end-to-end and the scan of the commits it
adds. "Typecheck and unit tests", "End-to-end (mock relays)" and "secrets" are
meant as required checks on those branches.

### On the real relays (manual)

The mocks cannot notice a real relay changing its rules. Before a release
that touches envelopes, tags or relay settings, run the same checks on the
relays that take both envelopes, dm2 and dm3 (dm1 refuses gift wraps until
its config is fixed):

```bash
E2E_RELAYS=wss://dm2.nostr.box,wss://dm3.npub.cx npm run e2e            # about 2 min
E2E_RELAYS=wss://dm2.nostr.box,wss://dm3.npub.cx npm run e2e -- --slow  # also waits for replies to expire
```

It never touches the staging or production broker, and its events expire
within minutes. The wire report needs the mocks; on real relays the report
has the checks only.

To click through regby-web against a local broker, run a broker on a
throwaway key, then point regby-web at its pubkey:

```bash
# regby-middleware: a fresh key, no audit sink, a temporary store
export REGBY_PRIVATE_KEY=$(node -e "import('nostr-tools/pure').then(({generateSecretKey})=>import('nostr-tools/utils').then(({bytesToHex})=>console.log(bytesToHex(generateSecretKey()))))")
REGBY_EXPECTED_PUBKEY= REGBY_AUDIT_URL= REGBY_DB_PATH=/tmp/regby-local.db \
  REGBY_RELAYS=wss://dm1.zentext.me,wss://dm2.nostr.box,wss://dm3.npub.cx npm run dev
# its pubkey is in the "regby-middleware booting" line

# regby-web
VITE_REGBY_MIDDLEMAN_PUBKEY=<that pubkey> npm run dev
```

## Layout

| path | role |
| --- | --- |
| `src/index.ts` | Broker entry point, graceful shutdown |
| `src/server.ts` | Broker: dedup, rate limits, dispatch of mint and redeem |
| `src/protocol.ts` | Intents, tags, envelope checks (binary, size, code shape) |
| `src/nostr.ts` | Relay pool, NIP-42 AUTH, NIP-04 and NIP-17 replies, publish, NIP-09 deletions |
| `src/nip17.ts` | NIP-17 gift wraps: open with every check (seal signature, author, recipient), wrap without backdating |
| `src/e2e/` | End-to-end run (`npm run e2e`): mock relays, test clients, the report; not part of the build |
| `src/store.ts` | SQLite code store, per-UTC-day file rotation |
| `src/config.ts` | Broker config loading and boot-time checks |
| `src/env.ts` | Env readers shared by both config loaders |
| `src/rate-limit.ts`, `src/blacklist.ts` | Sliding-window limiter, guesser block list |
| `src/bounded-map.ts`, `src/deletion-queue.ts` | Bounded seen-id set, pending NIP-09 deletions |
| `src/audit.ts` | Audit wire contract shared by broker and sink |
| `src/audit-sender.ts` | Broker side: bounded queue, batched POST, backoff |
| `src/audit-sink/` | Audit service: HTTP intake, Postgres history, retention |
| `src/logger.ts`, `src/process.ts`, `src/time.ts` | JSON logging, process lifecycle, clocks |
| `src/**/*.test.ts`, `src/audit.fixture.ts` | Tests, next to the code they cover; a shared audit record fixture |

## License

The code is released under the [MIT License](LICENSE).
The ReGBY™ name and logo are trademarks of ZenTenApp and are not covered by the MIT License.
See [TRADEMARKS.md](TRADEMARKS.md).

