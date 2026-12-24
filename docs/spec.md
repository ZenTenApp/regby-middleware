ReGBY
=====

One-Time Codes over Encrypted Direct Messages
---------------------------------------------

`draft` `optional`

ReGBY lets a *merchant* hand a short text to a *customer* through an
eight-digit one-time code. A *broker*, a service with its own Nostr key, stores
the text and releases it to the first customer who sends the code. Both users
then learn each other's public key.

All messages are encrypted direct messages, either
[NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md) (recommended)
or [NIP-04](https://github.com/nostr-protocol/nips/blob/master/04.md); see
[Envelopes](#envelopes). The broker does not interpret the text: it can be a
note, a link, a payment request, or empty, in which case the code only pairs
the two users. Any application can use ReGBY.

## Terms

- **merchant**: the user who requests and shows the code, and sends the text
  if there is one.
- **customer**: the user who types the code and receives the text.
- **broker**: the service that mints and redeems codes. Its public key is
  published by its operator, in more than one place
  ([The broker's key](#the-brokers-key)).
- **code**: exactly eight decimal digits.
- **match**: a successful redeem. After it, merchant and customer know each
  other's public keys.

The role names come from payments, ReGBY's first use; they fit any exchange.

## Flow

1. Merchant to broker: `request_regby_code`. Content is the text.
2. Broker to merchant: `regby_code`. Content is the text again; the
   `regby_code` tag carries the code.
3. The merchant shows the code. Customer to broker: `request_regby_content`.
   Content is empty; the `regby_code` tag carries the code.
4. Broker to customer: `regby_content`. Content is the text; `from` names the
   merchant.
5. Broker to merchant: `regby_content_delivered`. Content is the text; `to`
   names the customer. Every other customer who sends event 3 while the code
   is valid gets `regby_code_already_redeemed` instead of event 4, and the
   merchant gets a bare `regby_conflict` for each. The merchant MUST show it
   as a warning, and the exchange starts over with a new code; see
   [Several customers](#several-customers).
6. *Optional.* Customer to merchant, directly: the customer's first message to
   the merchant after the match, for example a reply to the text or a payment
   confirmation, tagged with the code so the merchant can recognise the
   sender. See [Event 6](#event-6).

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

Events 1 to 5 are the protocol: they go through the broker and the broker
enforces them. Event 6 is a message between the two users that ReGBY only
tags; the broker never sees it.

## Envelopes

Every ReGBY message travels in one of two envelopes:

| envelope | what relays store | status |
| --- | --- | --- |
| NIP-17 | a `kind:1059` gift wrap, around a `kind:13` seal, around a `kind:14` message | recommended |
| NIP-04 | a `kind:4` event | supported, for existing clients |

Clients SHOULD use NIP-17, the newer standard: relays then see only who a
message is for, not who sent it, its intent, the code or who was paired with
whom. A client picks the envelope per request. The broker accepts both and
answers each request in the envelope it came in (see
[Broker behavior](#broker-behavior)), so a merchant and a customer never need
to use the same one. The envelope never changes what happens to a request,
only how the answer travels.

In NIP-17:

- The `kind:14` message is the ReGBY event: the tags and content of
  [Event format](#event-format) and [Intents](#intents), unsigned. Its id (the
  NIP-01 hash) is the id other events name in their `e` tag.
- It MUST carry exactly one `p` tag, its recipient. The broker drops a message
  addressed to more than one pubkey: the others would have seen the code.
- The `kind:13` seal is signed by the sender and holds the message, NIP-44
  encrypted to the recipient. A receiver MUST verify the seal's signature and
  MUST drop the message unless its `pubkey` is the seal's signer.
- The `kind:1059` wrap is signed by a one-time key and holds the seal, NIP-44
  encrypted to the recipient. Its tags are `p` (the recipient), `expiration`
  and `client`.
- The message SHOULD repeat its wrap's `expiration`: relays read it on the
  wrap, but a client that keeps opened messages sees only the message. The
  broker's messages always do. The seal carries no tags, as NIP-59 requires,
  so not the `expiration` NIP-17 suggests for it.
- The seal and the wrap MUST carry the message's own `created_at`, not a
  randomised earlier time as NIP-59 suggests: the broker reads only recent
  wraps, and a relay sees when each wrap arrives anyway.
- Every sender also seals and wraps each message for its own pubkey, as
  NIP-17 asks. A client SHOULD do so for each request, so the user's other
  NIP-17 clients show it next to the broker's replies; that copy is
  addressed to the sender, so the broker never sees it. The broker does so
  for each NIP-17 reply, once the reply is out: same message, wrap tags
  `p` (the broker), `expiration` and `client`. Clients MUST NOT expect it,
  and the broker drops its own copies unread.
- Content is plain text inside the message, so `""` needs no special case.

Event 3 as NIP-17, from the outside in:

```json
{
  "kind": 1059,
  "pubkey": "<one-time key>",
  "created_at": 1750579230,
  "tags": [["p", "<broker>"], ["expiration", "1750838370"], ["client", "<customer client>"]],
  "content": "<NIP-44 ciphertext of the seal>"
}
```

```json
{
  "kind": 13,
  "pubkey": "<customer>",
  "created_at": 1750579230,
  "tags": [],
  "content": "<NIP-44 ciphertext of the message>"
}
```

```json
{
  "kind": 14,
  "pubkey": "<customer>",
  "created_at": 1750579230,
  "tags": [
    ["p", "<broker>"],
    ["i", "request_regby_content"],
    ["regby_code", "42891337"],
    ["regby_nonce", "<random hex>"],
    ["expiration", "1750838370"]
  ],
  "content": "",
  "id": "<event 3 id>"
}
```

## Event format

This section applies to events 1 to 5. Event 6 is defined in
[Event 6](#event-6).

Under NIP-04 each is a `kind:4` event. Under NIP-17 each is a `kind:14`
message inside a gift wrap; see [Envelopes](#envelopes).

- `content` is the raw text, with no JSON wrapper: NIP-04 ciphertext of it, or
  plain text inside a NIP-17 message. It is never the code: the code travels
  only in the `regby_code` tag.
- Under NIP-04 an empty value is sent as `""`, not encrypted. A receiver MUST
  check for `""` before decrypting.
- Each event MUST carry:
  - `["p", <recipient pubkey>]`
  - `["i", <intent>]`
  - `["expiration", <unix seconds>]` ([NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md)),
    at most 72 hours after `created_at`
  - `["client", <client name>]`

  Under NIP-17, `expiration` and `client` go on the wrap, where relays read
  them, and `p` on both the wrap and the message, which SHOULD repeat the
  `expiration` too (see [Envelopes](#envelopes)).
- Every broker reply MUST carry `["e", <id of the event it answers>]`. This is
  the only link between a request and its reply.

ReGBY-specific tags:

| tag | value | on |
| --- | --- | --- |
| `regby_code` | the code | events 2, 3, 4 and 5, `regby_conflict`, and every failure except `regby_code_busy`. SHOULD on event 6. |
| `regby_nonce` | 16 random bytes as hex, fresh for each event | events 1 and 3, see [Client behavior](#client-behavior) |
| `from` | merchant pubkey | event 4 |
| `to` | customer pubkey | event 5 |

Pubkeys are 32-byte lowercase hex. Under NIP-04 all tags are readable by
relays; see [Relays](#relays). Under NIP-17 only the wrap's are.

NIP-04 does not authenticate the sender. A receiver MUST verify the event
signature and MUST NOT treat a successful decrypt as proof of who sent it.
Under NIP-17 the sender is the seal's signer.

## Intents

| event | intent | sender to recipient | content |
| --- | --- | --- | --- |
| 1 | `request_regby_code` | merchant to broker | text whose largest reply fits the relays: up to 1025 ASCII characters, fewer with line breaks or quotes, see [Relays](#relays) |
| 2 | `regby_code` | broker to merchant | text, exactly as sent in event 1 |
| 3 | `request_regby_content` | customer to broker | `""` |
| 4 | `regby_content` | broker to customer | text, exactly as sent in event 1 |
| 5 | `regby_content_delivered` | broker to merchant | text, exactly as received in event 4 |
| 5, conflict | `regby_conflict` | broker to merchant | `""` |

Failures replace event 2 or event 4. Their content is `""`, and they carry
no `from` or `to` tag.

| intent | replaces | meaning |
| --- | --- | --- |
| `regby_code_busy` | event 2 | No code available. No `regby_code` tag. |
| `regby_code_already_redeemed` | event 4 | Code already redeemed by another pubkey, still inside its first minute. |
| `regby_code_expired` | event 4 | Code between 1 minute and 1 hour old, used or not. |
| `regby_code_locked` | event 4 | Code between 1 hour and 72 hours old. |
| `regby_code_not_found` | event 4 | Code never issued, or over 72 hours old. |

A client MUST read `i` before `content`, since a success can also carry `""`.
A client ignores intents it does not know, so a broker MUST NOT send a new
intent before clients support it.

## Examples

Content is shown decrypted. Pubkeys are shortened. The examples use the
NIP-04 envelope; under NIP-17 the same tags and content sit in the `kind:14`
message, with `expiration` and `client` on the wrap and `expiration` repeated
on the message (see [Envelopes](#envelopes)).

Event 1, merchant to broker:

```json
{
  "kind": 4,
  "pubkey": "<merchant>",
  "created_at": 1750579200,
  "tags": [
    ["p", "<broker>"],
    ["i", "request_regby_code"],
    ["regby_nonce", "<random hex>"],
    ["expiration", "1750838340"],
    ["client", "<merchant client>"]
  ],
  "content": "Hi, it's Ana. The photos from Saturday: https://example.com/album/9f2c…",
  "id": "<event 1 id>"
}
```

Event 2, broker to merchant:

```json
{
  "kind": 4,
  "pubkey": "<broker>",
  "created_at": 1750579201,
  "tags": [
    ["p", "<merchant>"],
    ["e", "<event 1 id>"],
    ["i", "regby_code"],
    ["expiration", "1750838341"],
    ["client", "regby-middleware"],
    ["regby_code", "42891337"]
  ],
  "content": "Hi, it's Ana. The photos from Saturday: https://example.com/album/9f2c…"
}
```

Event 3, customer to broker:

```json
{
  "kind": 4,
  "pubkey": "<customer>",
  "created_at": 1750579230,
  "tags": [
    ["p", "<broker>"],
    ["i", "request_regby_content"],
    ["expiration", "1750838370"],
    ["client", "<customer client>"],
    ["regby_code", "42891337"],
    ["regby_nonce", "<random hex>"]
  ],
  "content": "",
  "id": "<event 3 id>"
}
```

Event 4, broker to customer:

```json
{
  "kind": 4,
  "pubkey": "<broker>",
  "created_at": 1750579231,
  "tags": [
    ["p", "<customer>"],
    ["e", "<event 3 id>"],
    ["i", "regby_content"],
    ["expiration", "1750838371"],
    ["client", "regby-middleware"],
    ["regby_code", "42891337"],
    ["from", "<merchant>"]
  ],
  "content": "Hi, it's Ana. The photos from Saturday: https://example.com/album/9f2c…"
}
```

Event 5, broker to merchant:

```json
{
  "kind": 4,
  "pubkey": "<broker>",
  "created_at": 1750579232,
  "tags": [
    ["p", "<merchant>"],
    ["e", "<event 1 id>"],
    ["i", "regby_content_delivered"],
    ["expiration", "1750838372"],
    ["client", "regby-middleware"],
    ["regby_code", "42891337"],
    ["to", "<customer>"]
  ],
  "content": "Hi, it's Ana. The photos from Saturday: https://example.com/album/9f2c…"
}
```

A conflict, broker to merchant, for a second customer who typed the code
after the first one got it. That customer gets `regby_code_already_redeemed`
in place of event 4, a plain failure like the one below. The merchant's
notice:

```json
{
  "kind": 4,
  "pubkey": "<broker>",
  "created_at": 1750579233,
  "tags": [
    ["p", "<merchant>"],
    ["e", "<event 1 id>"],
    ["i", "regby_conflict"],
    ["expiration", "1750838373"],
    ["client", "regby-middleware"],
    ["regby_code", "42891337"]
  ],
  "content": ""
}
```

A failure, broker to customer:

```json
{
  "kind": 4,
  "pubkey": "<broker>",
  "created_at": 1750579300,
  "tags": [
    ["p", "<customer>"],
    ["e", "<event 3 id>"],
    ["i", "regby_code_expired"],
    ["expiration", "1750838440"],
    ["client", "regby-middleware"],
    ["regby_code", "42891337"]
  ],
  "content": ""
}
```

## Code validity

A code's age is measured from the `created_at` of event 1. The broker clamps
that value to its own clock within a small skew.

| code age | event 3 is answered with |
| --- | --- |
| under 1 minute, not redeemed | event 4, then event 5 |
| under 1 minute, redeemed by this pubkey | event 4 again, and no further event 5 |
| under 1 minute, redeemed by another pubkey | `regby_code_already_redeemed`, then a `regby_conflict` to the merchant if this pubkey has not sent the code before |
| 1 minute to 1 hour | `regby_code_expired` |
| 1 hour to 72 hours | `regby_code_locked` |
| over 72 hours, or never issued | `regby_code_not_found` |

- A code MUST be redeemed at most once. The broker consumes it before it
  replies, so a reply that reaches no relay still uses the code up. Only the
  pubkey that redeemed it gets event 4 again, and only while the code is under
  1 minute old: a retry after a lost reply or a reload, not a second use.
- The broker MUST NOT issue the same code again within 72 hours. After that the
  number may be reused, so a code alone does not identify an exchange.

### Several customers

A code shown on a screen can reach more than one customer. Only the first one
to send event 3 gets event 4; the merchant hears about all of them.

A conflict is a security signal, not a routine error. Either customer may be
the victim: whoever was first may have read the code off the merchant's screen
and beaten the real customer to it, who is then the one refused. Nothing in the
protocol tells the merchant which pubkey is the customer at the counter, so a
conflict voids the exchange: the merchant starts over with a new event 1, and
the customer types the new code. The customer who got event 4 is never told
about the conflict; the merchant tells them in person.

- The customer who got event 4 is named in event 5, `regby_content_delivered`,
  sent once per code. Sending event 3 again while the code is under 1 minute
  old gets them event 4 again, and the merchant no further event 5.
- Any other pubkey that sends event 3 while the code is under 1 minute old
  gets `regby_code_already_redeemed` in place of event 4.
- The broker MUST also send the merchant a `regby_conflict` once for each such
  distinct pubkey, `e` naming event 1 like event 5. Its own intent, so a
  refused customer is never read as the one who got the text, even when
  event 5 itself is lost.
- `regby_conflict` carries no text (`""`) and no `to` tag: the intent alone is
  the warning.
- A pubkey already refused for that code that sends it again gets
  `regby_code_already_redeemed` again, and the merchant no further notice.
- The broker MUST date each notice at least one second after the customer's
  own reply (event 4 or the refusal), so clients that list by `created_at`
  show the reply first (see [Broker behavior](#broker-behavior) for the
  reply itself).
- The broker MUST date the notices of a code at least one second apart, in
  the order their customers arrived, even when two customers send the code in
  the same second.
- An event 3 past the first minute gets `regby_code_expired`, the winner's
  included, and no notice.

## Broker behavior

The broker:

- MUST subscribe to `kind:4` events with `#p` set to its own pubkey and `#i`
  set to `request_regby_code` and `request_regby_content`, and to `kind:1059`
  events with `#p` set to its own pubkey.
- MUST date each reply at least one second after the `created_at` of the
  request it answers, so clients that list by `created_at` show the request
  first, and SHOULD clamp that `created_at` to its own clock first, so a
  sender's clock running ahead cannot date the reply further ahead than
  relays accept.
- MUST handle each request id once, dropping an event whose id it has handled
  (a relay's re-delivery) and, under NIP-17, a wrap whose message id it has
  handled (the same message wrapped again). It MUST NOT require
  `regby_nonce`: clients that predate it still work.
- MUST answer each request in the envelope it came in, and MUST send event 5
  and every `regby_conflict` in the envelope of the merchant's event 1,
  whatever envelope the customers use.
- MUST open a NIP-17 request as [Envelopes](#envelopes) says, dropping it
  without a reply if any check fails, and SHOULD cap how many gift wraps it
  opens per second: a wrap's sender is unknown until it is opened, so no
  per-sender limit can act first.
- MUST drop, without replying, an event 1 whose text is too long for its
  largest reply to fit the relays (see [Relays](#relays)) or contains binary data (U+FFFD, NUL, or a control character other than tab,
  line feed, vertical tab, form feed and carriage return).
- MUST read the code of event 3 from its first `regby_code` tag, and MUST
  drop, without replying, an event 3 whose tag is missing or not eight digits
  after trimming. It MUST ignore the content of event 3 and need not decrypt it.
- MUST set `from` on event 4 to the pubkey that signed event 1 (under
  NIP-17, its seal), never to anything named inside the text.
- MUST send event 5 after a successful event 4, even if no relay accepted
  event 4, and `regby_code_already_redeemed` to every other customer and a
  `regby_conflict` to the merchant as in
  [Several customers](#several-customers).
- MUST send event 4 again only to the pubkey that redeemed the code, and only
  while the code is under 1 minute old.
- SHOULD rate-limit each sender and the total mint and redeem rate, which also
  bounds how many event 5s one code can cause, and MAY
  stop answering a sender after repeated `regby_code_not_found` or
  `regby_code_locked` answers.

## The broker's key

A client trusts the broker's key with every text it sends, so the operator
publishes it in places run by different parties, and a client takes it only
when enough of them agree. The public broker's sources:

| source | kind | the key |
| --- | --- | --- |
| `regby@regby.org` | NIP-05 | `names.regby` in `https://regby.org/.well-known/nostr.json?name=regby` |
| `regby@nostr.box` | NIP-05 | `names.regby` in `https://nostr.box/.well-known/nostr.json?name=regby` |
| `npub1jttzggaszvtnky6mdkh89934ss9230xkddrzzkz0tw8yd5ksuryq2pvu3x` | profile | the one key in the `about` of its newest `kind:0`, as an npub or 64 lowercase hex, on `wss://purplepag.es`, `wss://relay.primal.net` and `wss://relay.snort.social` |

A staging broker publishes the same way under `regby-staging@regby.org`,
`regby-staging@nostr.box` and the profile
`npub12qu4lrvzgahv5lmsn8pdx20fysz206fh2ga2fmd75kxehrhlluyqvq43tu`.

Clients:

- SHOULD ask every source once per session, all at once, and hold the key in
  memory only. A pinned or cached key outlives the sources that named it.
- MUST use a key only once at least 2 sources name it and no other key could
  still reach 2 when the sources not yet answered do. A source that has not
  answered within a few seconds counts as failed.
- MUST NOT talk to any broker when sources name different keys and no key
  meets the rule above, and SHOULD tell the user the broker cannot be
  verified. Too few answers stop the client the same way.
- MUST count sources run by the same party once: two NIP-05 names on one
  domain are one web server.
- SHOULD warn the user, and MAY go on, when a source names another key than
  the one 2 sources agree on: that source is stale or compromised.
- SHOULD warn the user, and MAY go on, when a source fails while 2 others
  agree on a key: that source is down or broken, and one more failure could
  stop the client.
- MUST read a NIP-05 source without following redirects, and accept only 64
  lowercase hex.
- MUST read a profile source from its newest `kind:0` signed by the profile's
  key, checking the signature, never from an older one; its `about` MUST name
  exactly one key, as an npub or as 64 lowercase hex not part of a longer run.
  The same key written twice, either way, counts once.

`@regby/sdk/broker-key` does all of this.

## Client behavior

All clients:

- SHOULD send their requests as NIP-17, and MUST read the broker's replies in
  the envelope they sent the request in.
- Under NIP-04, MUST subscribe to `kind:4` with `#e` set to the request's id
  and `authors` set to the broker, before publishing it. Under NIP-17 a wrap
  shows neither, so they MUST subscribe to `kind:1059` with `#p` set to their
  own pubkey and accept a message only if its seal is signed by the broker and
  its `e` tag names their request.
- MUST put a fresh `regby_nonce` tag on each event 1 and event 3. Without
  it, the same request sent again within a second repeats its id (always
  under NIP-17, under NIP-04 when the content is `""`). The broker drops it
  as handled, and the client reads the earlier reply: a regenerated code
  comes back as the old one.

Merchant clients:

- MUST start listening for replies, as above, before publishing event 1.
- MUST read the code from the `regby_code` tag of event 2, not its content.
- SHOULD show the code with a one-minute countdown from their own event 1
  `created_at`.
- MUST recognise event 5 and `regby_conflict` by their `e` tag naming their
  event 1. They arrive in the envelope of event 1. Event 5 names the customer
  who received the text; each conflict stands for one more customer who was
  refused, unnamed.
- MUST show a prominent warning on any `regby_conflict`: more than one pubkey
  typed the code, and the one named in event 5 may not be the customer in
  front of them.
- SHOULD then treat the exchange as void: stop showing the code, not rely on
  event 5, and offer to start over with a new event 1.

Customer clients:

- MUST send the code as the `regby_code` tag on event 3, with content `""`.
- MUST accept a reply only if it is signed by the broker (under NIP-17, its
  seal) and its `e` tag names their event 3.
- MAY send event 3 again for the same code while it is under 1 minute old, for
  example after a lost reply, and get event 4 again.
- On `regby_code_already_redeemed`, SHOULD tell the user someone else
  redeemed the code first and ask the merchant for a new code. The user
  SHOULD NOT go on with the exchange.
- MUST treat the text as untrusted input and validate it before acting on it:
  check a link before opening it, and for a payment request let the user
  confirm recipient and amount before signing anything.

## After the match

After event 5 the broker is done. The customer knows the merchant's pubkey
(`from`) and the merchant knows the customer's (`to`), so from here on they
message each other directly. ReGBY does not define those messages. It defines
one tag that links them back to the exchange, and how the merchant uses it.

Everything in this section is optional for clients. The broker takes no part
in it.

### Event 6

**Event 6 is the customer's direct message to the merchant about the exchange,
tagged with the code.**

It can be any message about the exchange: a reply to the text or, when the
text was a payment request, the confirmation the customer's application sends
once the payment settles.

| property | value |
| --- | --- |
| sender | the customer |
| recipient | the merchant, that is the `from` of event 4 |
| route | directly, on relays both users read. Not through the broker. |
| when | whenever the customer's application has something to send about the exchange |
| envelope | NIP-17: a `kind:14` message in a gift wrap, as in [Envelopes](#envelopes) |
| content | defined by the application, for example a reply or a payment confirmation. ReGBY does not read or change it. |
| tags | on the message: `p` (the merchant), `["regby_code", <code>]` and `expiration`. On the wrap: `p`, `expiration`, `client`. |

It carries no `i` tag: it is not addressed to the broker and is not a ReGBY
intent.

The customer cannot tell which envelope the merchant used for event 1: that
went only between merchant and broker. So event 6 has one envelope, NIP-17,
and merchant clients MUST read NIP-17 direct messages to receive it.

**Why the tag.** Before the match the merchant had never seen the customer's
pubkey, so without the tag event 6 looks like a message from a stranger. Many
clients hide such messages in a spam or message-requests folder, and a
merchant serving the same customer twice cannot tell which exchange a message
is about. The tag names the exchange; the merchant checks it against the
[match record](#match-records) it saved on event 5.

Example, a reply (the message inside the wrap):

```json
{
  "kind": 14,
  "pubkey": "<customer>",
  "created_at": 1750579290,
  "tags": [
    ["p", "<merchant>"],
    ["regby_code", "42891337"],
    ["expiration", "1750838490"]
  ],
  "content": "Got them, thanks!"
}
```

Rules for the customer client:

- It SHOULD add the `regby_code` tag to event 6.
- It MUST add the tag only when the recipient is the `from` of event 4. The
  text may name someone else (a pubkey in a payment request, for example), and a
  user who never minted the code has no record of it.
- The value MUST be the code from its own event 3 that event 4 answered.
- It SHOULD leave the tag out when the message goes to relays that do not meet
  [Relays](#relays).
- A message that did not follow a ReGBY exchange (a scanned QR code, a pasted
  link) is not event 6 and carries no tag.

### Match records

For each code, a merchant client SHOULD store a record of its event 5:

| field | value |
| --- | --- |
| `code` | the code it minted (event 2) |
| `customer` | the `to` tag of event 5 |
| `content` | the text it sent in event 1 |
| `matched_at` | the `created_at` of event 5 |

- One record per code. A `regby_conflict` stands for a customer who was
  refused; a client shows it as a warning, but MUST NOT record it as a match.
  Since a conflict voids the exchange, the client SHOULD also drop the code's record
  from event 5, so whoever got the text is not recognised by it.
- The same customer can have many records with different codes.
- A record MUST NOT be looked up by `code` alone, because codes are reused
  after 72 hours.
- Clients SHOULD bound records by age and count.

### Recognising the customer

When a direct message with a `regby_code` tag arrives, a merchant client
SHOULD look for a record whose `code` equals the tag and whose `customer`
equals the event's `pubkey`.

- If one exists, the sender is a known counterparty: the client SHOULD show the
  message in the inbox rather than a spam or message-requests folder, and MAY
  link it to the exchange.
- Otherwise the message is treated like any other from an unknown sender.

The `pubkey` is covered by the signature; the tag is whatever the sender wrote.
Both MUST match, so copying someone else's code gains nothing.

## Reports to the operator

A client MAY tell the broker's operator what went wrong in front of a user.
The broker takes no part in it: a report goes to the operator's Guardian
profile, the third source in [The broker's key](#the-brokers-key).

| property | value |
| --- | --- |
| sender | a throwaway key the client makes for its reports, never the user's: a report names no one |
| recipient | the Guardian of the broker the client talks to: the public one's, or staging's |
| envelope | NIP-17: a `kind:14` message in a gift wrap, as in [Envelopes](#envelopes) |
| route | relays from the Guardian's `kind:10050` that take gift wraps |
| content | plain text: what happened and whether the user can still use ReGBY, in which step, which relays failed and why; for a broker key problem, each source in order and the key it named, as hex and npub; the app and SDK versions, the time |
| tags | on the message: `p` (the Guardian) and `expiration`. On the wrap: `p`, `expiration`, `client`. No `i` tag: it is not a ReGBY intent. |
| `expiration` | 10 days after `created_at` |

Clients that send reports:

- MUST NOT put the text, the code, a secret key, the user's pubkey or the
  other side's pubkey in one. A warning about a code names event 1's id
  instead.
- MUST seal reports with a throwaway key, never the user's signer: a report
  then asks the user for nothing and ties no pubkey to an error.
- SHOULD tell the user that problems are reported.
- MUST NOT delay or change what the user sees for a report, and SHOULD send
  the same one once.
- SHOULD leave out what the user did themselves (a mistyped code, a text too
  long) and refused codes, which the broker records.
- SHOULD log in to the relays (NIP-42) under a fresh throwaway key each time,
  not the sender's, so a relay cannot tie one report to another.

A Guardian MUST treat a report as untrusted input: anyone can send it one.

`@regby/sdk/guardian` does the client's part.

## Relays

Under NIP-04, ReGBY tags, including live codes, are readable by relays.
Relays carrying ReGBY events MUST:

- serve a `kind:4` event only to its author and its `p` recipient, after
  [NIP-42](https://github.com/nostr-protocol/nips/blob/master/42.md)
  authentication;
- serve a `kind:1059` gift wrap only to its `p` recipient, after NIP-42
  authentication (its author is a one-time key);
- honour NIP-40 expiration.

On a relay without the first rule, anyone could read the code from a NIP-04
event 2 and redeem it before the customer. A broker MUST NOT use such a relay.

The reference relays are `wss://dm1.zentext.me`, `wss://dm2.nostr.box` and
`wss://dm3.npub.cx`. They require a `client` tag, honour `expiration`,
and refuse an event whose JSON is over 4096 bytes. dm2 and dm3 take
`kind:1059`. Until its configuration is fixed, dm1 takes it only from a
client logged in as the wrap's author, which a one-time key never is (probed
2026-12-23).

A [report to the operator](#reports-to-the-operator) asks for 10 days, past
the 72 hours of requests and replies. A relay that carries reports MUST take a
`kind:1059` with an `expiration` that far out.

**Text limit.** The 4096 bytes bound the text through its largest reply,
event 5 as a NIP-17 wrap: encrypted twice and padded in steps by NIP-44, it
is over 4096 bytes past 1025 ASCII characters of text. The text counts as
it is written in JSON, in bytes, so a line break, quote or backslash takes
two and other scripts' characters two to four: such texts reach it sooner. A code is minted before anyone
knows the customer's envelope, and a reply too big for the relays would be
refused after the code is spent, so the limit holds for every event 1, NIP-04
included: the broker drops, without replying, a text whose wrapped event 5
would not fit. Clients SHOULD run the same check before sending.

## Security considerations

- **The broker's key is voted.** One compromised web server or profile can
  neither swap the key nor, alone, block clients; two that collude can swap
  it. Each source fails differently: a domain through its DNS, TLS or web
  server, the profile through its secret key.
- **The broker sees the text.** It stores the plaintext until the code ages
  out, so a compromised broker could serve different text. Recipients MUST
  validate it.
- **Under NIP-04 relay operators see the tags**, including which pubkeys
  exchanged a code. Under NIP-17 they see only each wrap's recipient, its size
  and when it arrived. Either way the broker sees everything: it is the
  middleman.
- **Codes are guessable in principle.** There are 10^8 codes, each valid for
  one minute; rate limits and blocking repeat guessers keep guessing
  impractical.
- **Getting the text reveals your pubkey to the merchant.** The customer who
  gets it is named in event 5. One refused because someone else was first is
  not named: a `regby_conflict` only tells the merchant one more pubkey tried.
- **A conflict may mean the code was intercepted.** Whoever types a live code
  first gets the text, so someone who reads it off the merchant's screen can
  beat the real customer to it. That is why the merchant MUST be warned on a
  `regby_conflict`, and why the exchange starts over with a new code instead
  of trusting the pubkey in event 5.
- **No conflict, no warning.** If someone redeems a code read off the screen
  and the real customer types it only after its minute, the real customer gets
  `regby_code_expired`, not a conflict, and neither side is warned. The
  merchant still has the pubkey in event 5, and starts over if the customer in
  front of them says they did not get the text.
- **Event 6 carries the link.** Its tag shows that a message belongs to a
  ReGBY exchange; inside the NIP-17 wrap only the merchant reads it. The code
  is already spent and cannot be redeemed again.
