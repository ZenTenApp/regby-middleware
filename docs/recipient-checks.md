# Content checks moved to the recipient (usdt-pay)

ReGBY is now a transport: the middleware carries any text from one peer to
the other and never judges it. Every check below used to run in the
middleware's `src/protocol.ts` (see commit `877d3ba` on `main`) and was
removed. Each one is now the app's job.

The middleware still refuses only:

- binary content (NUL / C0 controls other than tab and line breaks, `U+FFFD`)
- content too long for its largest reply to fit the relays (see "Size")
- a redeem whose content is not exactly eight digits (after trimming)

## Status in the app

"Redeem" means the customer side, after a `regby_content` arrives
(`sanitizeRedeemedUri` in `utils/regby.ts`, then `parseDeFiToFields` in
`utils/payment-uri.ts`). "Mint" means the merchant side, before a
`request_regby_code` is sent.

| # | Check (old middleware behaviour) | App at redeem | App at mint | To do |
| --- | --- | --- | --- | --- |
| 1 | Every non-empty line starts with `defito://` (case-insensitive). Anything else was `Invalid Request` plus a 24 h sender blacklist. | Yes (`isDefiUriContent`) | No | Decide what non-`defito://` content means now (see "New cases" below). The blacklist has no app equivalent and is gone. |
| 2 | Lines are split on `\r\n`, `\n`, `\r`, `U+2028`, `U+2029`, so a lone `\r` can't hide a second, foreign line. | Yes (`LINE_BREAK_RE`) | No | Keep both sides on the same terminator set. |
| 3 | At most 20 non-empty lines (`MAX_PAYLOAD_LINES`). | Yes | No | Validate before minting, or a code is issued for a payload that can never be redeemed. |
| 4 | No hidden or hostile text anywhere in the payload, checked both raw and percent-decoded: C0/C1 controls, zero-width `U+200B`-`U+200F`, bidi `U+202A`-`U+202E` and `U+2066`-`U+2069`, BOM `U+FEFF`, and the markers `javascript:`, `vbscript:`, `<`, `>`, `\`. | Yes (`isHostileText`, raw + `decodeLoose`) | No | Also screen any NON-invoice content before showing it, since the middleware no longer filters anything. |
| 5 | The payload is judged trimmed; the stored content is kept verbatim (case and bytes matter for addresses and a future merchant signature). | Yes (trims) | n/a | Nothing. |
| 6 | At least ONE rail is redeemable; broken rails beside a good one are fine. | Yes (drops unparsable rails) | No | Validate before minting. |
| 7 | Per rail: `<networks>/<recipients>` both present, each a non-empty comma list. | Yes (`parseDeFiToFields`) | No | Validate before minting. |
| 8 | Per rail: `amount=<coins>[:<value>]`, coin list required; split at the LAST colon; `USDT:` (empty value) and `:5` (no coin) refused. | Yes | No | Validate before minting. |
| 9 | Per rail: `order_id` present (opaque, contents never checked). | Yes | No | Validate before minting. |
| 10 | Per rail: `valid_until` is a plain positive integer, 1 to 12 digits, no sign, leading zero or exponent (`/^[1-9]\d{0,11}$/`). Whether it has passed is the wallet's call. | Yes (`parseValidUntil`) | No | Validate before minting. |
| 11 | Per rail: `nostr` decodes as an `npub` or `nprofile`, after stripping a `nostr:` prefix and lowercasing. NIP-05 names and bare hex are not keys. | Yes (`parseNostrIdentifier`) | No | Validate before minting. |
| 12 | Params: first occurrence of a key wins even when empty; keys case-insensitive; values trimmed and percent-decoded before judging; a value with hidden/injection text is dropped. | Yes (`parseUriParams`) | n/a | Nothing. |
| 13 | Size: at most 4096 characters, trimmed. | Yes (`MAX_REDEEMED_URI_CHARS`) | No | See "Size" below. |
| 14 | Chain names, coin symbols, address formats and amount values were deliberately NOT checked by the middleware (they come from the registry). | Yes (registry) | n/a | Nothing. |

The customer side already rejects everything the middleware used to reject.
What is new is the **merchant side**: the middleware used to refuse a bad
invoice at mint with `Invalid Request`, and now it issues a code for it. The
POS should run the same validation on its own invoice before sending
`request_regby_code`, so it never shows a code that fails at redeem.

## New cases the app must handle

These did not exist when the middleware judged content.

1. **Empty content.** A `request_regby_code` with `""` is valid: it pairs the
   peers through the `from` / `to` tags. The redeemed
   `regby_content` carries a raw, unencrypted `""`: empty content is never
   encrypted, in either direction, so the app must check for `""` before it
   calls `nip04.decrypt`, and may send an empty request unencrypted too. `sanitizeRedeemedUri` throws
   `Empty payment request.` on it today; it must be treated as a successful
   pairing, not an error.
2. **Content that is not a `defito://` invoice.** Any text now gets a code.
   The app must decide what to do with it (show it, refuse it, route it), and
   must screen it (check 4) before rendering anything.
3. **Telling a value from an error.** The app used to tell a value from a
   failure reason by shape (eight digits or `defito://` = value, anything
   else = reason). Failures now have their own intents with empty content:
   `regby_code_already_redeemed`, `regby_code_expired`, `regby_code_locked`,
   `regby_code_not_found` answer a `request_regby_content`, and
   `regby_code_busy` answers a `request_regby_code`. The app must match these
   to its pending request by `e` (as it does `regby_code` / `regby_content`)
   and show its own text for each. Content never decides it: a successful
   `regby_content` may be empty too.
4. **No reason strings are sent.** `Code Not Found`, `Code Expired`,
   `Code Already Redeemed`, `Service Busy, Try Again` and `Invalid Request`
   can stay on the app's allowlist only for older middleware builds.
5. **Pairing tags.** Read `from` (merchant hex pubkey) on `regby_content` and
   handle the new `regby_content_delivered` notice (`e` = the merchant's own
   `request_regby_code`, `to` = customer hex pubkey, content = the merchant's
   text as the customer received it). Both tags are plaintext on the relay.
6. **Code tag.** The code travels only in the plaintext `regby_code` tag
   ([protocol.md](protocol.md#pairing-and-code-tags-are-plaintext)). The app
   reads it from the tag of `regby_code`, whose content is now the merchant's
   own text sent back, and sends `request_regby_content` with content `""` and
   the code in the tag: the broker drops one without the tag. `e` stays the
   reply linkage.
7. **Conflicts warn the merchant.** A customer who sends a code another
   pubkey already redeemed, inside its minute, gets the plain
   `regby_code_already_redeemed` failure. The merchant gets a
   `regby_conflict`, besides the one `regby_content_delivered`, for every
   such customer (`e` = their own request), with empty content and no `to`
   tag. The merchant's app MUST show its own warning prominently: the
   first to type a live code may be an onlooker who read it off the
   merchant's screen, so the refused customer can be the real one.
   Only the delivered notice is a match
   ([spec.md, Match records](spec.md#match-records)).
8. **Retry is safe.** The customer who got the content can send the same
   `request_regby_content` again inside the code's minute and gets
   `regby_content` again, with no new notice to the merchant.
9. **NIP-17 is optional for this app.** The broker also accepts NIP-17 gift
   wraps and answers each request in the spec it came in, so this app can
   stay on kind 4 for events 1 to 5 and for event 6. A merchant's notices
   come in the spec of its own code request. If the app moves to NIP-17,
   its wraps must carry the real time, not a backdated one
   ([spec.md, Envelopes](spec.md#envelopes)).

## Size

The DM relays refuse an event whose JSON is over 4096 bytes. The broker
limits a text by its largest reply, `regby_content_delivered` as a NIP-17
wrap, because the customer may be on NIP-17 even when this app is not: that
allows 1053 ASCII characters, fewer with line breaks, quotes or backslashes
(two bytes each once written as JSON) or non-ASCII text, whose characters
take more bytes. A longer text gets no code and no reply. The POS should keep its
text under that before minting ([protocol.md, Dedicated relays](protocol.md#dedicated-relays));
a typical `defito://` invoice of 300 to 500 characters is well inside it.
