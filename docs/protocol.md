# Protocol and behaviour

ReGBY is a **transport**. A merchant sends the broker any text, encrypted to
its npub (a note, a link, a payment request), or nothing at all. The broker
never reads it: it mints an 8-digit code and returns it, tagged on the
merchant's own content. A customer redeems the code; the broker returns the
original content, then **pairs the two peers**: the customer learns who the
content came from (`from`), the merchant who received it (`to`).

What the customer sends after the match (a reply, or a payment confirmation)
goes directly to the merchant, or to whoever the text names, never through the
broker: the customer now has the merchant's pubkey and needs no code. A message
to the merchant should carry the code it followed (event 6), so the merchant
can recognise the customer it was paired with; a message to anyone else
carries none: [spec.md, After the match](spec.md#after-the-match).

Full event examples for every hop: [flow-examples.md](flow-examples.md).
Public spec, for client implementers: [spec.md](spec.md).

## Wire format

Every message is a Nostr DM in one of two specs, chosen by the client per
request: a NIP-04 **kind 4**, or a NIP-17 **gift wrap** (see
[Two DM specs](#two-dm-specs)). The shape below is the same in both; under
NIP-17 it is the kind 14 message inside the wrap.

- **Content** is the merchant's raw text, no JSON wrapper, empty included, up
  to what fits the relays: 1025 ASCII characters, fewer with line breaks or
  quotes (see [Dedicated relays](#dedicated-relays)). It is never the code. The redeem request and
  every failure carry `""`.
- **Empty content is never encrypted**, in either direction. A failure reply,
  a success carrying empty content, and an empty request all travel as a raw
  `""`. A receiver checks for `""` before it decrypts.
- **Intent** rides the `["i", <intent>]` tag (single letter, so relays index
  it and the broker subscribes to inbound intents only).
- **Correlation** is the `["e", <request event id>]` tag on every reply. No
  in-band id.
- **Routing** is `["p", <recipient hex pubkey>]`.
- **Retention** is NIP-40 `["expiration", <unix seconds>]` on every event the
  broker publishes, `created_at + REGBY_EVENT_EXPIRY_SECONDS` (72 h less a
  minute). Relay housekeeping only; it says nothing about code validity.
- Every published event also carries `["client", "regby-middleware"]`: the DM
  relays reject writes without a `client` tag.
- **Code** rides only in the plaintext `["regby_code", <code>]` tag: on every
  reply about one (all but `regby_code_busy`, where none was minted), where the
  merchant reads it from `regby_code`, and on `request_regby_content`, where it
  is required and is the only place the broker reads the code from. A tag on
  `request_regby_code` is ignored. See
  [Pairing and code tags are plaintext](#pairing-and-code-tags-are-plaintext).

NIP-04 is unauthenticated, so for a kind 4 **sender authenticity comes from
the event signature alone**, never from a successful decrypt. Tags are covered
by the signature, so intents and pairing tags are authenticated too. Under
NIP-17 the seal's signature plays that part (below).

### Two DM specs

The broker speaks both and translates, so no two parties need to share a spec:

- **Replies go out in their request's spec**: `regby_code`, `regby_content`
  and every failure.
- **Merchant notices go out in the spec of the merchant's code request**:
  `regby_content_delivered` and `regby_conflict` answer no request of the
  merchant's at that moment, so the code stores the spec at mint
  (`merchant_spec`; a code minted before NIP-17 reads as NIP-04).
- **The spec never changes the outcome.** A customer asking again in the other
  spec is the same pubkey, served again as a repeat with no new notice; a
  merchant sending one request in both specs gets two codes, one per spec.
- The broker never starts a conversation: every message it sends names a
  request in its `e` tag. Only event 6, customer to merchant, is a fresh DM,
  and the broker never sees it.

NIP-17 in the broker (`src/nip17.ts`):

- A wrap is opened only after the same checks as everywhere else in the
  NIP-17 world, which nostr-tools' `unwrapEvent` skips: the seal's signature
  must verify, its signer must be the inner message's author, the inner
  message must be kind 14 and addressed to the broker alone (a group message
  means others saw the code), and the inner id is recomputed, never taken
  from the sender. A wrap failing any of them is dropped without a reply.
- **Unwrap budget**: a wrap names its sender only after two decrypts, so no
  per-sender limit can act first. At most `REGBY_UNWRAP_RATE_MAX` (50) wraps
  are opened per second across all senders; past it they are dropped
  unopened. Kind 4 is not affected.
- **Seen ids**: a wrap id is checked before it is opened, and the inner
  message id after, so neither a relay re-delivery nor a second wrap around a
  handled request is answered twice.
- **No backdating**: ReGBY wraps and seals carry the message's real time,
  unlike NIP-59's suggestion to randomise it up to two days back. The broker
  subscribes to kind 1059 with the same recent `since` as kind 4; a client
  that backdates its wrap is not heard. A relay sees each wrap arrive anyway,
  so backdating would hide little and cost a two-day replay on every
  re-subscribe.
- **Relay-facing tags**: the wrap carries only `p`, `expiration` and the
  `client` tag the relays demand on every write. Everything else, the code
  included, is inside.
- **No NIP-09 for wraps**: a wrap is signed by a one-time key, so the broker
  cannot delete it later; its `expiration` alone removes it.
- **Expiration inside too**: every message the broker wraps repeats its
  wrap's `expiration` (`giftWrap`, `giftWrapWithCopy`), so a client that keeps
  opened messages, the broker's own copy included, knows when to drop them.
  Relays read only the wrap's. The seal stays bare: NIP-59 wants its tags
  empty, which outweighs NIP-17's suggestion to repeat it there. The tag
  counts toward `fitsRelays`, which measures through the same `giftWrap`.
- **Sender copies**: NIP-17 has every sender wrap each message for itself
  too. Clients do (regby-web does); their copies are addressed to themselves,
  so the broker never receives them. The broker does the same for each NIP-17
  reply (`giftWrapWithCopy`): the same inner message, sealed by the broker
  and wrapped for its own key under a second one-time key, with the reply's
  `expiration` and `client` tags. It is published once a relay accepts the
  reply, best effort and not awaited. The copy comes back on the broker's own
  subscription; the transport remembers each copy's id and drops it before it
  reaches the unwrap budget. Store and audit stay the record; the copy is for
  a NIP-17 client logged in as the broker. Kind 4 replies get no copy: NIP-04
  has none.

### Intents

| direction | `i` tag | content (decrypted) | extra tags |
| --- | --- | --- | --- |
| merchant to broker | `request_regby_code` | any text, e.g. a link; `""` only pairs | |
| broker to merchant | `regby_code` | the merchant's text, sent back | `regby_code` = the code, e.g. `42891337` |
| customer to broker | `request_regby_content` | `""` | `regby_code` = the code (required) |
| broker to customer | `regby_content` | the merchant's text | `regby_code`; `from` = merchant hex pubkey |
| broker to merchant | `regby_content_delivered` | the merchant's text, as the customer received it | `regby_code`; `to` = customer hex pubkey; `e` = the merchant's original request. Once per code |
| broker to merchant | `regby_conflict` | `""` | `regby_code`; `e` = the merchant's original request; no `to`. One per customer refused after the redeem, see [Redeeming](#redeeming-request_regby_content) |

### Failures

A failure has its own intent, empty content and no pairing tag. There is no
free error text, so the untrusted broker has no channel into the app's UI.
Because a success can carry empty content too, **clients read the intent
first**, never the content.

| intent | answers | when |
| --- | --- | --- |
| `regby_code_busy` | `request_regby_code` | No free code: `REGBY_STORE_MAX` codes issued in the last 72 h. |
| `regby_code_already_redeemed` | `request_regby_content` | The code was used by **another** pubkey and is still inside its minute. The merchant gets a `regby_conflict` (see [Redeeming](#redeeming-request_regby_content)). |
| `regby_code_expired` | `request_regby_content` | Past its minute, used or not, under `REGBY_CODE_RETAIN_SECONDS` (1 h) old. |
| `regby_code_locked` | `request_regby_content` | 1 h to 72 h old; the number is held back from reuse. |
| `regby_code_not_found` | `request_regby_content` | Never issued, or over 72 h old. |

A client that does not recognise an intent never matches it to its pending
request. **A new intent therefore needs an app release first.**

### Pairing and code tags are plaintext

`from` and `to` are plaintext hex pubkeys, like `p`. The merchant key is the
one that signed the request, not anything claimed inside the content. A
refused redeem sends neither tag, and neither does the merchant's
`regby_conflict`. `regby_code` is plaintext too.

Under NIP-17 these tags ride inside the wrap, so relays never see them. Under
NIP-04 they are plaintext, but not public on the dedicated relays: they serve a kind 4 only to
its author and its `p` recipient (see [Read access](#read-access)). So a
reply's tags, the live code included, reach the broker and the one peer the
reply is addressed to, who already holds the code. Nobody else can read a
fresh code off the mint reply and race the customer to it, and nobody else
learns whether a typed code was not found, used or locked.

Who can still read them:

- **The relay operators.** The same operator runs the broker, which holds the
  plaintext content anyway.
- **Anyone, on a relay without that read rule.** Pointing `REGBY_RELAYS` at a
  public relay publishes every live code to its subscribers, and the first
  reader to redeem gets the content. The broker must only ever use relays
  with the read rule below.

`regby_content_delivered` is sent whether or not the customer's reply reached
a relay: the code is used up either way, so "delivered" means released by the
broker, not received by the customer. Each other customer who sent the code
inside its minute and was refused gets the merchant a bare `regby_conflict`,
naming nobody (see [Redeeming](#redeeming-request_regby_content)).

## Behaviour

### Minting (`request_regby_code`)

1. Decrypt. Drop silently, with no reply and nothing stored, if the content
   is **binary** (contains `U+FFFD`, NUL or C0 controls other than tab and line
   breaks; NIP-04 decrypts bytes leniently into such text) or **too long**:
   over 4096 characters, or long enough that its largest reply would not fit
   the relays (`fitsRelays`, see [Dedicated relays](#dedicated-relays)). Empty
   and whitespace-only text are valid content.
2. Clamp the request's `created_at` to the server clock within
   `REGBY_CLOCK_SKEW_SECONDS`.
3. Store `code -> { content, expires_at, retain_until, merchant, request event }`,
   content verbatim (not trimmed).
4. Reply `regby_code` with the merchant's content sent back and the code in
   the `regby_code` tag.

**Validity is anchored to the request's `created_at`**, not to when the broker
received it, so the merchant's app and the broker count down from the same
instant. The merchant signed that timestamp, so nothing is echoed back.

**Content is opaque.** Whatever the text says, it gets a code. Validating it
(where a link leads; for a payment request, networks, recipients and amounts)
is the recipient's job. What an app must check:
[recipient-checks.md](recipient-checks.md).

### Redeeming (`request_regby_content`)

The code is read from the first `regby_code` tag and must be exactly eight
digits after trimming, otherwise the event is dropped. The content is ignored
and never decrypted. Then:

- **Valid and unused**: the code is consumed (`redeemed_at`, and the
  customer in `redeemed_by`), the customer gets `regby_content` (with
  `from`), and the merchant gets `regby_content_delivered` (with `to`).
- **Valid and used by this same pubkey**: `regby_content` again, and no
  further notice. Only inside the minute.
- **Otherwise** the code is in exactly one state, decided by its age from the
  merchant's request. Each later state overrides the earlier, so a used code
  reads `expired` once its minute is over:

  | age | reply |
  | --- | --- |
  | under 1 min, used by another pubkey | `regby_code_already_redeemed` |
  | 1 min to 1 h, used or not | `regby_code_expired` |
  | 1 h to 72 h | `regby_code_locked` |
  | never issued, or over 72 h | `regby_code_not_found` |

**Single use, at most once.** The code is consumed before the reply is
published. A reply no relay accepted still burns the code (logged as
`Code consumed but its reply reached no relay`); the same customer's retry
inside the minute is served again (audited as `redeem` with reason `repeat`),
after it the merchant re-mints.

**One merchant notice per customer.** Every distinct pubkey that sends the
code while it is under 1 min old gets the merchant one notice: the winner a
`regby_content_delivered` (the content) after their `regby_content`, each
later one an empty `regby_conflict` after their own
`regby_code_already_redeemed`. Separate intents, so the merchant never
mistakes a refused customer for the winner, even when the winner's notice
reached no relay. A pubkey already
counted gets no further notice: the winner is served again, a refused one
refused again. Past the minute nobody is counted. The store keeps the counted
pubkeys per code in `redeemers`, carried across midnight and wiped from
archives like the origin.

**A conflict is a warning to the merchant.** The first to type a live code
gets the content, so an onlooker who reads it off the merchant's screen can
beat the real customer to it. The refused customer may be the real one, and
the pubkey in `regby_content_delivered` an attacker: the merchant's app MUST
show `regby_conflict` prominently, as "check who you are dealing with",
worded by the app itself (the notice carries no text). The refused customer
gets the plain `regby_code_already_redeemed` failure and asks for a new code.

**Replies list after their requests, notices after replies, in arrival
order.** Clients list events by `created_at`, not by when they arrive, and
break a tie their own way. A NIP-17 chat lists the sender's own copy of a
request right beside the broker's reply, so a tie shows. Every reply is
dated one second past its request's `created_at` (clamped to the server
clock within `REGBY_CLOCK_SKEW_SECONDS`), or at the clock if that is later.
A merchant notice is dated one second past both the customer's reply and
the code's previous notice. So event 2 lists after event 1, event 4 (or the
refusal) after event 3 and before the notice it causes, and two customers
in the same second still get distinct, ordered notices. A reply is usually
dated a second ahead of the clock and its notice two; a sender's clock
running ahead inside the tolerance moves both with it, and a burst of
distinct customers on one code adds a second each, bounded by the global
redeem limit.

### Code store

- **SQLite** through `node:sqlite`, so codes survive a restart. No extra
  dependency, no async driver.
- **One file per UTC day**, `YYYY/MM/regby-YYYY-MM-DD.db` derived from
  `REGBY_DB_PATH`, switched at 00:00 UTC. Opening a day's file copies in every
  code from the last 72 h out of the earlier files, so midnight neither frees
  a number nor cuts short a code minted at 23:59.
- **No number reuse for 72 h.** A row is deleted 72 h after it was issued,
  never sooner, so a customer holding an old code can never open someone
  else's content with it. Its counted customers (`redeemers`) go with it.
- **Content stays for debugging** in the live file until the row is deleted.
  Old day files are kept as an archive but **wiped of every content and
  pubkey** (origins and counted customers): on rotation for the file being left, and at startup for any older
  file. Deleted rows are zeroed (`secure_delete`) and the WAL is checkpointed.
- A 60 s timer deletes rows past 72 h, prunes rate-limit buckets and
  blacklist entries, rotates the file after midnight, and publishes deletions.

### Relay housekeeping

- **Keep-alive.** A long-lived subscription goes deaf when a relay drops the
  idle socket, so the broker re-subscribes every 120 s with an overlapping
  `since`. Re-delivered events are filtered by a seen-id set (last 50 000 ids),
  so the overlap can't double-mint.
- **AUTH first.** The DM relays gate reads and writes behind NIP-42. The
  broker waits for the relay's challenge and authenticates before it
  subscribes or publishes; every connect, auth and publish step is time
  bounded so one stuck relay can't hold back the others.
- **Active deletion.** Once a reply's `expiration` passes, the broker
  publishes a NIP-09 kind 5 deletion for it (its own events only). The queue is
  in memory and the dedicated DM relays reject kind 5, so on them retention
  rests on the NIP-40 tag, which they enforce.

### Dedicated relays

ReGBY runs on operator-run DM relays (`wss://dm1.zentext.me`,
`wss://dm2.nostr.box`, `wss://dm3.npub.cx`). They require AUTH and a `client`
tag, honour NIP-40 expiration, and refuse an event whose JSON is over
4096 bytes (`blocked: event exceeds size limit`).

| relay | software | kind 1059 (NIP-17) | probed |
| --- | --- | --- | --- |
| dm1.zentext.me | bkind (ZenTenApp/bkind, Khatru) | only from a client AUTHed as the wrap's author, which a one-time key never is: its config sets `require_auth` on kind 1059, against bkind's own DM-relay guide. Still listed for NIP-17, to take wraps once that is fixed | 2026-12-23 |
| dm2.nostr.box | nostr-rs-relay 0.9.0 | accepted from any author; served only to the AUTHed `p` recipient, stored and live | 2026-11-29 |
| dm3.npub.cx | ORLY 0.66.0 | accepted from any author after AUTH; stored ones served only to the `p` recipient | 2026-12-23 |

dm1 and dm3 swapped software after 2026-11-29, when dm1 ran ORLY and dm3
bkind.

**Text limit.** The 4096 bytes are what bounds a text, through its largest
reply: `regby_content_delivered` as a NIP-17 wrap is encrypted twice and
padded in steps by NIP-44, so it passes 4096 bytes at 1026 ASCII characters
(3979 bytes at 1025, 4663 at 1026). What counts is the text's length as
JSON, in bytes: a line break, quote or backslash takes two, a non-ASCII
character two to four, so such texts reach the limit sooner. A code is
minted before the customer's spec is known, and a reply refused for its size
would come after the code is spent, so the limit holds for every mint, NIP-04
included. `fitsRelays` (`src/protocol.ts`) builds that wrap with a throwaway
key and measures it as the relays do; regby-web runs the same check before
sending.

#### Read access

These relays serve a kind 4 only to its author and its `p` recipient, after
AUTH. The plaintext tags above are private because of this rule alone.

Probed 2026-10-20 with throwaway keys (author A, recipient B, stranger C, all
AUTHed) on a kind 4 from A to B carrying a `regby_code` tag:

| read | dm1.zentext.me (then ORLY) | dm2.nostr.box |
| --- | --- | --- |
| stored, by A or B | served | served |
| stored, by C, filtered by author or by exact event id | nothing | nothing |
| live subscription, B | received | received |
| live subscription, C, by author or on all kind 4 | nothing | nothing |
| without AUTH | refused or empty | refused or empty |

C also saw none of the staging or production brokers' replies. `dm3.npub.cx`
did not resolve at the time. Re-probed 2026-12-23 after the software swap,
stored events only, on a kind 4 and a kind 1059 from A to B: on dm1 and dm3
B is served, C gets nothing, and a read without AUTH is refused. dm1 also
refuses any filter not pinned to the reader's own key in `authors` or `#p`.
Live subscriptions on dm1 and dm3 are not re-probed. Re-run the probe before
adding or changing a relay.

## Safeguards

| threat | guard |
| --- | --- |
| One key flooding the broker | Per-sender sliding window (`REGBY_RATE_MAX`). |
| Fresh keys filling the store | Global mint ceiling (`REGBY_MINT_RATE_MAX`), boot-checked to fit `REGBY_STORE_MAX` over 72 h; past capacity, `regby_code_busy`. |
| Guessing codes to harvest content | Global redeem ceiling (`REGBY_REDEEM_RATE_MAX`), plus `not-found` / `locked` strikes per sender leading to a 24 h blacklist with no reply. |
| Onlookers flooding a merchant with notices | One notice per pubkey per code (`regby_content_delivered` or `regby_conflict`), only inside the code's minute, under the same per-sender and global redeem ceilings. |
| A forged `created_at` stretching a code | Skew clamp (`REGBY_CLOCK_SKEW_SECONDS`). |
| Relay re-delivery double-minting | Seen-id set: the event id, and for a gift wrap the inner message id too. |
| A NIP-17 sender speaking for another key | Seal signature verified, and its signer must be the inner message's author. |
| A flood of gift wraps | Global unwrap budget (`REGBY_UNWRAP_RATE_MAX`, 50/s): past it, wraps are dropped unopened. |
| A wall clock stepping back reviving a code | Store time is monotonic within a process. |
| Oversized or binary payloads | Binary screen, and the relay-fit text limit (`fitsRelays`). |
| Secrets in logs | Decrypted content and live codes are logged at `debug` only. |

> **Trust note.** For 72 h after issue the live store holds the plaintext
> content, so a compromised broker could hand the customer different content
> (a different link, or for a payment request a different recipient).
> Recipients must treat every content as untrusted: the customer's app
> validates it, and for a payment the customer confirms recipient and amount
> on-device before signing. Future hardening,
> out of scope today: the merchant signs the content and the customer verifies
> it against the merchant's npub.

## Known open points

- dm1 refuses NIP-17 wraps until its config is fixed (see
  [Dedicated relays](#dedicated-relays)), so a NIP-17 message lands on dm2
  and dm3 only.
- Texts are limited to what fits one relay event once wrapped, 1025 ASCII
  characters (fewer with line breaks, quotes or non-ASCII text), for NIP-04
  merchants too. Longer ones need the relays' size cap
  raised.
- One customer app, written before the spec settled, sends event 6 as a kind
  4, an exception kept because it already ships; the spec makes event 6
  NIP-17. A merchant app that wants event 6 from that app's users must also
  read kind 4.

- Not yet verified that every relay and NIP-04 client accepts a kind 4 with
  empty content; some clients may try to decrypt `""` and throw. Every
  `request_regby_content` now carries `""`, not only failures and empty texts.
