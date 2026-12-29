# ledger-direct-e2e

**End-to-end tests for ledger payment integrations — XRPL, Stellar, Xahau and Interledger — against a real testnet, with evidence you can look up.**

The harness plays the customer with a wallet. It reads what a shop asks for off its payment page,
sends exactly that — or deliberately something else — as a signed transaction on the chain's
testnet, and checks what the shop makes of it. Every result is something a third person can
verify: an order reference, the transaction hashes with explorer links, the sequence of states the
shop's status endpoint answered.

It tests the contract between ledger and shop. Not the ledger (`xrpl.js` does that), not the user
interface (Cypress does that), not the shop's logic with made-up records (its unit tests do that) —
the one question all of those leave open: **does the amount the page shows, paid for real, settle
the order?** And the questions behind it: what if less arrives, or the wrong token, or the quote has
expired, or the customer is a guest, or nobody keeps the page open, or the merchant cancelled?

Testnet only. There is no mainnet URL in this code.

## The cases

Fifteen cases with fixed IDs from the LedgerDirect payment-status contract, platform-neutral but one:
PS-12 is Shopware's Store API and runs there only (a run against another platform records it as
skipped). PS-13 to PS-15 read the checkout and the configuration for a receiving account in a state
the harness's own accounts are never in; a driver that cannot read them yet (a plugin that does not
check the receiving account) records them as skipped. All fifteen run unattended. Two are nightly-only: PS-04 needs the public testnet's issuers,
PS-10 waits 35 minutes for the payment token to expire. `--cases automated` is the set without those
two, a dev-shop run in minutes; `--cases testnet` adds PS-04 and leaves out only the long wait, for a
short run on the public testnet (a version tag); `--cases nightly` is every case; `--cases all` is the
whole catalogue, whatever has no runner recorded as skipped.

| ID | Case | What it proves |
|---|---|---|
| PS-01 | Waiting | nothing sent: state `waiting`, countdown falls, no redirect |
| PS-02 | Expired, then refreshed | an expired quote is refreshed on the same account and tag; a partial payment survives the refresh |
| PS-03 | Partial, then topped up | half arrives: `partial` with the shortfall; the shortfall arrives: `settled`, two hashes, one payment record |
| PS-04 | Wrong asset, then the right one | a USDC order paid in RLUSD from the real issuers: `wrong_asset`, full amount still due, merchant sees it; USDC settles |
| PS-05 | Settled | **the one that matters:** the displayed amount, sent exactly, settles — on a small order, where rounding bites hardest |
| PS-06 | Guest | page and status endpoint work with the order's secret alone, no session |
| PS-07 | Wrong key | refused with 403, identically for a wrong key and an unknown order, no data in the answer |
| PS-08 | Throttling | two status calls inside 5 s cause one node request |
| PS-09 | Safety net | paid, nobody polls: the platform's cron or scheduled task settles the order alone |
| PS-10 | Late return | paid 35 minutes after checkout: settles, redirect goes to an order page, not an expired token |
| PS-11 | Closed by the merchant | cancelled, paid anyway: redirect, no state change back to open |
| PS-12 | Headless (Shopware) | as a guest without a session: `quote` over the Store API carries every value the payment page shows, `check` the contract; a wrong code is refused like an unknown order; paid: redirect to an absolute URL with the transaction hash (plugin 1.9.0); afterwards `quote` answers 410 |
| PS-13 | Receiving account without trust lines | an activated account without trust lines: the checkout offers the native asset and no token; the configuration names each missing trust line (core 0.12) |
| PS-14 | Receiving account not activated | an address nobody funded: XRPL/Xahau offer the native asset only (a payment from the base reserve up activates it), Stellar nothing; the configuration says the account is missing |
| PS-15 | Deposit authorization | an account with trust lines and `DepositAuth`: everything is offered (pre-authorized senders may pay), the configuration warns |

`ld-e2e cases list` and `ld-e2e cases show PS-05` print the catalogue.

### Refund cases

The catalogue also carries the refund cases of the core, RF-01 to RF-22 (`docs/manual-tests/refund.md`
there), with the same IDs. They are a group of their own, and `--cases refund` is the set of those
that have a runner; `automated`, `testnet` and `nightly` are the payment cases and never contain one.

A refund is paid by the merchant, from the shop's receiving account: LedgerDirect never sends. A run
makes that account itself and so holds its key; the cases that pay a refund sign with it, exactly what
the refund's payment request names (address, tag, amount, asset, invoice id). A run on an account
somebody named (`--receiving-account`) holds no key for it and records those cases as skipped, and so
does a run against a plugin whose driver has no refund methods. What the merchant pays counts against
the run's budget like every payment.

Twenty-one refund cases run: RF-01 to RF-18 and RF-20 to RF-22. They need a driver with the
refund methods (`receivedPayments`, `refundPreview`, `createRefund`, `refundStatus`, `cancelRefund`,
`attachRefundHash`, `refundNotice`);
Shopware's has them, over the plugin's admin routes and logged in as a user, since the plugin refuses a
caller that is no user; Magento's over the module's REST routes under `/V1/ledger-direct/` with an
admin token, which the module asks for as well. The cases read a refund's payment request as a wallet does
(`src/runner/refund-request.ts`) and refuse to pay one that is not test money: another network than the
chain's testnet, no reference, a parameter the harness does not know. A request a wallet could not pay
as written is refused as well, and nothing is rounded to fit: an address with a wrong checksum, a tag
beyond 32 bits, an amount of zero, a native amount finer than a drop, a token amount with more than
sixteen significant digits or out of the ledger's range, an asset other than the one the
refund's record names. And a refund is paid only to the account the case expects, the run's own
customer or the address a case made for the customer to name: a request that names another account
is not signed, also when the shop's record names the same one. RF-04 needs an issued asset on
the chain and a receiving account that can hold it. RF-05 and RF-06 change the customer's account, so
they pay from an account of their own, made for the case and sent back to the treasury afterwards, never
from the treasury: RF-05 has the treasury send it exactly the order's token, pays the order with it and
gives the trust line up (it needs an issued asset), RF-06 has the treasury send it the order's amount,
pays the order and then sets `RequireDest`.
RF-10 pays with a `SourceTag`. These three preview a refund and create none. RF-09 is RF-01 on Xahau
and runs on a Xahau run only (`--chain XAHAU`); a run on another chain records it as skipped. RF-15
runs the shop's scheduler and reads the list of received payments, which asks no node, so nothing but
the scheduler can have found the payment. RF-18 cancels a paid order; where the driver says the
platform cancels no paid order (`cancelsPaidOrders`: Magento cancels no invoiced one), it cancels the
order first, pays it with the request read before and fetches that payment with the merchant's refresh.
RF-11, RF-12 and RF-20 refund to an address the customer named: an account the case makes before the
order and sends back to the treasury afterwards, as the run does with its receiving account. The core
refuses an address that is not on the ledger, and the treasury sends the orders' payments, so it is
never the other address. RF-11 types a tag twice and pays the request with it; RF-12 pays the same
request without its `dt`, waits for the finding `tag_mismatch` and withdraws the refund (what arrived
comes back with the account); RF-20 is refused without the merchant's confirmation and created with
it. RF-21 pays with a `SourceTag` and types the sender's own address in: without a tag it is refused
as in RF-10, with the source tag typed twice it is created and paid. Each of them reads from the
refund's record that the address was entered by hand (origin `stated`) and who entered it.
RF-17 and RF-22 read the status state `refund` of status schema 2 (core 0.14): `executed` when the
customer pays again after the refund, a payment the scheduled task then records once on the refund as
the finding `payment_after_refund` (the task runs before the merchant's refresh, so it has to read the
receiving account itself); `open` while the refund awaits its payment, and `partial` again once
it is cancelled. A plugin on an older core fails both. A case leaves no refund open: the core refuses
a second open refund with the same paying account, destination, tag, asset and amount whatever the
order, and all cases of a run pay from one receiving account to one customer. RF-08 withdraws the
refund it opens; for a case that stops half-way, the run withdraws what it left open and notes it in
the case's evidence.

```
ld-e2e run --target shopware --cases refund --report out/refund.json
```

RF-19, a payment through the ledger's exchange, is in the catalogue without a runner: `refund` does not
select it, and a selection that names it (`all`, `RF-19`) records it as skipped.

## Quick start

```
npm install && npm run build
set -a; source ~/.config/ledger-direct/testnet.env; set +a
#   LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED     the XRPL treasury (XRP, RLUSD, USDC)
#   LEDGERDIRECT_TESTNET_STELLAR_TREASURY_SEED  the Stellar treasury (XLM)
#   LEDGERDIRECT_TESTNET_XAHAU_TREASURY_SEED    the Xahau treasury (XAH)
ld-e2e wallet status                          # --chain XRPL is the default
ld-e2e --chain STELLAR wallet status
ld-e2e --chain XAHAU wallet status
ld-e2e run --target prestashop --base-url http://localhost:8080 \
  --compose-dir /path/to/prestashop-harness --cases automated   # --chain STELLAR once a plugin accepts it
ld-e2e run --target shopware --base-url http://localhost \
  --access-key <sales channel access key> --cases automated
ld-e2e run --target woocommerce --base-url http://localhost:8082 \
  --compose-dir /path/to/wordpress-stack --cases automated      # WP-CLI runs in that stack
ld-e2e run --target magento --base-url https://localhost:8444 \
  --compose-dir /path/to/magento-stack --cases automated         # PHP runs in that stack
```

Every `--base-url` and `--compose-dir` has an environment fallback, `LD_E2E_<TARGET>_BASE_URL` and
`LD_E2E_<TARGET>_COMPOSE_DIR`, so a run is usually just `--target` and `--cases`. Without a compose folder
the current one is used; the PrestaShop driver checks it before its first command and names the variable,
and says to `docker compose up -d` when the stack is stopped. Started from anywhere else — the lab, an MCP
client — set the variable.

Every command takes `--chain XRPL|STELLAR|XAHAU|INTERLEDGER`; without it, XRPL. Each chain has its own treasury
wallet, and a run creates a fresh receiving account on that chain (two runs must never share an
identifier space), sets trust lines, points the shop at it, places real orders and pays them from
the chain's treasury. `out/report.json` holds the evidence; the console prints one checklist line per
case.

## Chains

The catalogue talks about a receiving account, a payment identifier, a native asset, issued assets
and a hash — none of which is XRPL. `src/chains/chain.ts` is the contract; `xrpl/` and `stellar/`
fulfil it. `--chain XRPL|STELLAR|XAHAU|INTERLEDGER` picks one, each with its own treasury in the environment
(Interledger with an agent's key instead, see below).

| Chain | Identifier | Native | Faucet | Status |
|---|---|---|---|---|
| XRPL testnet | destination tag | XRP | `faucet.altnet.rippletest.net`, DEX top-ups | ten cases green against PrestaShop and Shopware |
| Stellar testnet | `MEMO_ID` | XLM | Friendbot | wallets and payments with memo verified; issued assets follow the core's Stellar registry; cases run once a plugin accepts Stellar |
| Xahau testnet | destination tag | XAH | `xahau-test.net` for the treasury; a run's fresh account is opened by the treasury | the XRPL code with Xahau's profile; cases run against Shopware (1.10.0), Magento (1.2.0), PrestaShop (0.6.0) and WooCommerce (1.5.0); the drivers point the shop at the chain `--chain` names |
| Interledger (Open Payments, test money) | none: the incoming payment's URL | the shop wallet's asset (XRP at a Dassie node) | none: the paying wallet's owner approves a limit | an agent pays from one Dassie node into a shop on another; against Shopware (branch `feat/interledger`) PS-01 to PS-03 and PS-05 to PS-09 pass, PS-11 fails: a payment into a cancelled order's incoming payment is on record nowhere in the shop |

**Xahau is the XRP Ledger's code against another network**, as in the core: `src/chains/xrpl/profile.ts`
holds what differs — nodes, faucet, explorer, native asset, issued assets — and `XrplLedger` takes the
profile. Two things an r-address does not tell: which network it belongs to (the same address is valid
on both, `isAccountOf()` passes it for both, only the shop's configuration says which) and which key
algorithm its seed uses (`walletFromSeed()` reads it off the seed: `sEd…` is ed25519, every other `s…`
is secp256k1, which the faucets hand out; xrpl.js alone would derive another account). Xahau has no
issued assets in the core's catalogue, so PS-04 is recorded as skipped there (`needsIssuedAssets` in
the catalogue), not failed. A payment in XAH is capped at 5 000 by default instead of 50 — the same few
euros (`LD_E2E_MAX_PAYMENT` still caps every asset alike when set).

A further chain of the XRPL family is one profile; one with another protocol is one class behind the
contract, one entry in `ledgerFor()`, one treasury variable.

### Interledger: an agent with a spending limit

`--chain INTERLEDGER` has no ledger behind it, only two wallets that speak
[Open Payments](https://openpayments.dev): the shop's, and the one that pays. The harness is the
paying side, as an agent would be: it holds a key, not the wallet.

| The contract says | On Interledger |
|---|---|
| receiving account | the shop's wallet address. A run makes none; it uses the shop's own (`LD_E2E_<TARGET>_INTERLEDGER_SHOP_ACCOUNT` or `--receiving-account`) |
| account on the payment page | an incoming payment's URL, made for the quote. A refreshed quote has a new one |
| payment identifier | none beside the URL; the incoming payment's id stands in |
| treasury seed | the agent's private key (`LEDGERDIRECT_INTERLEDGER_TESTNET_CUSTOMER_PRIVATE_KEY`), with the wallet address and key id that publish it |
| hash, explorer | the incoming payment's id and URL: anyone may read there what it received. No transaction per payment exists anywhere |

**The owner approves once, then the agent pays.** Before the first payment of a process the harness
asks the paying wallet for a grant: quotes, and outgoing payments up to `LD_E2E_INTERLEDGER_GRANT_LIMIT`
(default 10, in the paying wallet's units). The owner decides in their wallet; the run prints where and
waits up to ten minutes. From then on every order is quoted and paid without them, and the wallet
refuses anything beyond the limit. The token lives in the process's memory and nowhere else.

```bash
export LD_E2E_INTERLEDGER_PAYING_WALLET=https://<customer node>/pay/xrp   # whose money
export LD_E2E_INTERLEDGER_OWNER_WALLET=https://127.0.0.1:9443             # a Dassie owner's wallet: a link to its consent page
export LD_E2E_SHOPWARE_INTERLEDGER_SHOP_ACCOUNT=https://<merchant node>/pay/xrp
ld-e2e --chain INTERLEDGER run --target shopware --cases PS-01,PS-05
```

The agent is known to the paying wallet by a wallet address whose key set lists its key. A
[Dassie](https://github.com/justmoon/dassie) node refuses a client known by its key alone for any grant
that moves money, so the owner sees who asks; a developer key of the Interledger test wallet does.
The client and the paying wallet need not be the same wallet, and here they are not.

Written against the specifications with `node:crypto` and `fetch`, no SDK: HTTP message signatures
(RFC 9421, Ed25519), the grant request with GNAP's redirect interaction, continuation by polling,
quote, outgoing payment. Verified against Dassie 0.4.5 on both sides, two periphery nodes on the XRP
Ledger testnet hub: five payments by the agent, each read back at the shop's node.

What does not apply: a wallet takes one asset, so nothing can be paid "in the wrong token" (PS-04);
the receiving-account cases (PS-13 to PS-15) are about a ledger account. An incoming payment lapses
with its quote, so the second half of PS-02, a partial payment across a refresh, is left out.

## Drivers

How the whole of LedgerDirect is tested across the core, the shared page package and the four plugins — the layers, what each catches, the nightly end-to-end runs and the manual cases — is in [`docs/testing.md` of the core](https://github.com/ledger-direct/ledger-direct-core-php/blob/master/docs/testing.md).

A platform is eight methods (`src/drivers/driver.ts`): configure the shop, place an order, read the
payment page (state, **displayed** amount, account, tag), read the status endpoint, refresh an
expired quote, close an order, trigger the safety net, count node requests. Everything on the
ledger side is shared; the catalogue never changes per platform.

The payment page is read by one function for all platforms, `readPaymentPage()` in
`src/drivers/page.ts`, through the markup contract of
[`@ledger-direct/payment-ui`](https://github.com/ledger-direct/ledger-direct-payment-ui) (`src/README.md`
there): `data-ld-state`, `data-ld-amount-requested` and `data-ld-asset` on the root, `[data-ld-account]`
and `[data-ld-tag]` by their `data-value`, `data-ld-poll-url` for the status endpoint. A driver never
parses a platform id or a label; all four plugins render the contract (Shopware 1.4.2, PrestaShop 0.5.0,
Magento 1.1.0, WooCommerce 1.3.0).

Every status a case reads goes through one reader, `readStatus()` in `src/drivers/status.ts`, against
the core's status contract (`INVARIANTS.md`, "Payment status"). It takes schema 1 (core up to 0.13,
five states) and schema 2 (core 0.14, the sixth state `refund` and the key `refund`), since the plugins
move one at a time: every key of the schema present, null where the state does not use it. A schema-1
answer with the key or the state `refund` fails the case, and so does a schema-2 answer without the key.

| Platform | Driver | Notes |
|---|---|---|
| PrestaShop 9 | `prestashop.ts` | orders through the module's `dev/bin/e2e.php` inside the shop container; everything a customer does is HTTP. On `--chain XAHAU` it hands the chain to the helper on every command (module 0.6.0) |
| Shopware 6.7 | `shopware.ts` | Store API for the order (guest registration, cart, order, handle-payment), Admin API for configuration, order state and cancelling; the scheduled task runs through the container's console. The only driver with a `headless` API (`quote` and `check` over the Store API, plugin 1.8.0), which PS-12 uses |
| WooCommerce | `woocommerce.ts` | orders through WP-CLI in the stack's running `wp` container (a PHP script on stdin, as the gateway's `process_payment` would); page, status endpoint and the refresh form over HTTP; the Action Scheduler hook fired for the safety net. On `--chain XAHAU` it writes the `xahau_*` settings and orders with the `xah` payment type (plugin 1.5.0) |
| Magento 2 | `magento.ts` | REST API for the order (guest cart, item, addresses, payment method), admin REST for order state, cancelling and refunds (the module's routes); refunded in full or in part is read from the order's totals, not its state; configuration, cron job and throttle mark as PHP inside the `phpfpm` container; accepts the dev shop's self-signed certificate on its own connections to the shop only. On `--chain XAHAU` it writes the Xahau group and switches the XAH method (module 1.2.0) |

The displayed amount is read off the page and never recomputed. That is the number a customer
types into a wallet, and the one a rounding bug hides in.

PS-08 needs an observable for "a sync happened": PrestaShop exposes the throttle mark in a table,
WooCommerce in a transient and Magento in its cache (all three hold the time of the last sync, read
through the platform's CLI), Shopware logs one debug line per sync (`LedgerDirect: ledger synced`,
`APP_ENV=dev`). The first
Shopware run of PS-08 found that Shopware's own dev configuration backs the object cache with an
in-memory array adapter, which turns the plugin's throttle and rate cache into no-ops per request:
the dev shop needs `framework.cache.app: cache.adapter.filesystem` (or Redis), as production has.

## Evidence into the pull request

```
ld-e2e report pr --repo owner/name --pr 15 --dry-run
ld-e2e report pr --repo owner/name --pr 15
```

The pull request stays the record. In its "Manual end-to-end tests" section, a placeholder for a case
(`- [ ] PS-05`, or with the case's title, `- [ ] PS-05 Settled — send the exact amount`) is replaced by
the report's line for that case: ticked when it passed, with order reference and hashes; left open with
the reason when it failed. A line that starts with a case ID but says something else (`- [ ] PS-14
below the base reserve …`) is a check of its own and stays; the case's line is added next to it.
Skipped cases are left out. Lines without an ID and every other section are untouched; a second run
replaces its own lines. It runs as you, through `gh`.

## MCP server

The same functions as tools for a coding session or an agent — `ld-e2e mcp` speaks MCP over stdio.
Register it in Claude Code through the wrapper that loads the wallet file into the process
environment (seeds never go into an MCP configuration):

```
claude mcp add ledger-direct-e2e -- /path/to/ledger-direct-e2e/scripts/ld-e2e-mcp
```

Give the server the shops it may talk to through the environment (in the same file):
`LD_E2E_<TARGET>_BASE_URL` and `LD_E2E_<TARGET>_COMPOSE_DIR` for PrestaShop, WooCommerce and
Magento, `LD_E2E_SHOPWARE_ACCESS_KEY` for Shopware (`.env.example` lists them all), and optionally
the spending limits below.

**Which door when.** In a session with a shell (Claude Code), prefer the CLI with `--json`: the
state lives in the file system — order numbers, hashes, `out/report.json` — and a long run needs no
job to poll. The MCP server is for clients without a shell (Desktop, Cowork) and for the shopping
agent. Both call the same functions.

| Group | Tools |
|---|---|
| Shopping and paying | `shop_search_products`, `shop_place_order`, `shop_pay_order`, `shop_order_status`, `shop_wait_for`, `shop_order_evidence` |
| Wallets | `wallet_status`, `wallet_fresh` (address only), `wallet_fund`, `pay` |
| Catalogue | `list_cases`, `run_cases` (background job), `job_status`, `report_pr` |
| Recordings | `shop_record_purchase` (background job, see [Recordings](#recordings)) |

"Order two mugs on the PrestaShop dev shop and pay in RLUSD" is four tool calls: search, place,
pay, wait — and the answer carries the transaction hash, the explorer link and what the shop
recorded. The rules every tool keeps: testnet only; no seed ever leaves the server; a payment above
`LD_E2E_MAX_PAYMENT` or beyond `LD_E2E_RUN_BUDGET` is refused, not questioned; a payment the ledger
rejected is an error, never a success with a hash. `wallet_status` shows what the server has paid
since it started.

On Interledger the paying wallet's owner approves first: `wallet_authorize` asks and says where they
decide, and `shop_pay_order` and `pay` refuse with that place until they have, instead of holding the
call open.

Every tool with a `chain` takes `XRPL`, `STELLAR`, `XAHAU` or `INTERLEDGER`, XRPL when absent. There are two
exceptions. `shop_place_order` uses the shop's configured chain when that has the asset, else the
chain that does: XAH goes on Xahau, XLM and EURC on Stellar, and USDC, which exists on two chains,
can name its chain. `shop_pay_order` pays on the chain the order was placed on unless told otherwise.

## As a library: the session and the deviation rules

The third door, for a person: [`ledger-direct-lab`](https://github.com/ledger-direct/ledger-direct-lab)
shows an order as three windows side by side — what the customer sees, what the shop recorded, what
the ledger holds — and a demo stage. It has no logic of its own; it imports this package
(`src/index.ts` is the public entry):

npm reads `overrides` only from the project it installs. As long as `@stellar/stellar-sdk` pins axios
1.20.0, a project that installs this package as a dependency needs the `axios` override from this
`package.json` in its own; a checkout installed with `npm ci` here, as the plugins' E2E workflows do,
has it.

- `ShopSession` (`src/session.ts`) is the kernel of the MCP shop tools: one driver per target, the
  orders of this process, `payOrder()` for the displayed amount, half of it, the shortfall or another
  asset — always from the chain treasury, always through the spend guard.
- `Ledger.incoming(address, { identifier })` lists what arrived on the chain: the delivered amount
  (not the sent maximum), the issuer, the tag or memo and how it travelled (tag, memo id, text memo,
  muxed id).
- `observe()` (`src/watch/observe.ts`) reads the three sides at one moment; a side that cannot be
  read is recorded, never hides the other two. `deviations()` compares a series of observations:

| Rule | Level | Holds when |
|---|---|---|
| `ledger-paid-page-waiting` | alarm | the ledger has a payment in the quoted asset, the status endpoint still says `waiting`/`expired` |
| `ledger-foreign-not-shown` | alarm | a token from another issuer arrived on a token quote, the endpoint does not say `wrong_asset` |
| `status-settled-shop-open`, `shop-paid-status-open` | alarm | endpoint and shop disagree on whether the order is paid |
| `page-amount-differs` | alarm, at once | the page asks for another amount than the quote (the 0.83-for-0.83211 bug) |
| `page-not-testnet` | alarm, at once | the page names another network |
| `page-status-differ` | warning | page and endpoint show different states |
| `amount-paid-differs` | warning | what the endpoint counts is not what arrived |
| `tx-not-recorded` | warning | a validated transaction the shop has not stored |
| `settled-no-redirect` | warning | settled, but the page gets nowhere to go |
| `customer-unreachable`, `shop-unreachable`, `ledger-unreachable` | warning | a side cannot be read |

Every rule but the two marked "at once" has to hold for a grace period (20 s by default: the sync is
throttled to 5 s, a page polls every 8 s). The payment page's QR request (`data-ld-payment-uri`),
its network and the quoted issuer are now part of what `readPaymentPage()` returns, and every driver
adds the page URL — the lab shows the shop's own QR code instead of building one.

## Spending limits

Every payment passes one guard before it is signed — `ld-e2e pay`, the catalogue (so the nightly)
and the MCP tools alike (`src/chains/spend.ts`, wrapped around every ledger `ledgerFor()` hands out):

- `LD_E2E_MAX_PAYMENT` (default 50) caps a single payment, in the asset's units.
- `LD_E2E_RUN_BUDGET`, e.g. `XRP=15,RLUSD=5,USDC=5`, caps the sum per process and asset — per run for
  the CLI, per server start for MCP. Unset, there is no budget. Once set, an asset it does not name
  gets nothing.
- `LD_E2E_REFUND_RUN_BUDGET`, in the same form, is the budget of an `ld-e2e run` that has refund
  cases: each of them pays twice, the customer and then the merchant. RF-05 pays its token twice too:
  the treasury sends it to the case's own account, which pays the order with it. Unset, such a run is under
  `LD_E2E_RUN_BUDGET` like any other. The MCP server does not read it: it has one budget from its
  start, and `run_cases` charges every run to that one, refund cases included.

A payment counts when it is about to be signed, the catalogue's deliberate wrong ones included.
Crossing a limit is an error: the case fails, the wallet keeps its funds. The report carries what
the run spent (`spending`), the CLI prints it after the checklist. A full XRPL run with the 1-euro
test article spends roughly 5 XRP, 2 RLUSD and 1 USDC. DEX purchases (`wallet top-up`) are not
payments and have their own `--max-xrp`.

## Request timeouts

Every HTTP request to a shop, the faucet or Friendbot goes through `httpFetch()` (`src/http.ts`) and
gives up after `LD_E2E_HTTP_TIMEOUT_MS` (default 30000; the faucet and Friendbot get 60 s). Without a
deadline, a request on a stale keep-alive connection hung a run for 35 minutes; now the case fails
with the method, host and path of the request. The deadline covers reading the body as well. The
message drops the query and masks every path segment that looks like an identifier (eight or more
characters with a digit) — WooCommerce carries the order key in the path, and the message goes into
the report.

## Wallets

```
ld-e2e wallet fresh --trustlines                 # a new XRPL account for one run; prints the seed once
ld-e2e --chain STELLAR wallet fresh              # the same on Stellar, via Friendbot
ld-e2e wallet fund r...                          # XRPL faucet, +100 XRP
ld-e2e --chain STELLAR wallet fund G...          # Friendbot, +10 000 XLM
ld-e2e --chain XAHAU wallet fund r...            # Xahau faucet, +1 000 XAH; a second request waits minutes
ld-e2e wallet book RLUSD                         # XRPL only: what the testnet DEX offers
ld-e2e wallet top-up --rlusd 20                  # XRPL only: buy tokens on the DEX — no faucet web page, no captcha
ld-e2e wallet ensure --xrp 50 --rlusd 10 --usdc 10   # XRPL: top the treasury up to these minimums, or fail
ld-e2e --chain XAHAU wallet ensure --xrp 200     # Xahau: XAH from the faucet alone (--xrp names the native asset)
ld-e2e pay --to r... --id 123 --amount 0.83 [--asset RLUSD] [--partial]     # XRPL: --id is the destination tag
ld-e2e --chain STELLAR pay --to G... --id 123 --amount 1.5                    # Stellar: --id is the MEMO_ID
ld-e2e --chain XAHAU pay --to r... --id 123 --amount 110.5                    # Xahau: XAH, --id is the destination tag
```

**The treasury refills itself.** Every run opens a fresh receiving account at the faucet (100 XRP)
and the shop is paid into it. At the end of the run, after the shop is back on its own account and
also when the run broke off, everything on that account goes back to the treasury: the whole balance
of every stablecoin line, and the XRP above the account's reserve (about 1.4 XRP stays). So a run
returns what it paid plus the faucet's 100 XRP, instead of only paying out; the report carries it as
`returned`. `--keep-account` keeps the account (the shop still points at it), and so does a run with
a given `--receiving-account`. On XRPL and Xahau; on Stellar the account stays as it is. On Xahau the
fresh account is not the faucet's but the treasury's: it opens the account with 20 XAH, since the faucet
refuses a second request from the same address for minutes, and the sweep brings all but the 1 XAH
reserve back.

`wallet ensure` is the safety net for what still drains the treasury (a run killed before it could
return anything, a testnet reset): it asks the faucet for XRP and buys stablecoins on the DEX until
the minimums hold, and fails naming the shortfall and what the DEX answered (`buy 10.00 RLUSD:
tecKILLED` is an empty book) otherwise. The e2e workflows run it before the cases, so a dry treasury
fails there and not with `tecUNFUNDED_PAYMENT` in the middle of a run.

**After a testnet reset.** A reset deletes the stablecoin issuers until Ripple and Circle create them
again. While the network is younger than sixty days of ledgers (validated ledger index below 1 600 000),
`wallet ensure` and every run do without an asset whose issuer is not back, with a warning that is a
GitHub annotation in Actions; the cases that need it are skipped. Later a missing issuer fails the run:
it may have come back under another address, which goes into the core's registry and
`src/chains/xrpl/assets.ts`, never a guess. Back means issuing: an account at the issuer's address
counts only with DefaultRipple set, which only the holder of its key can switch on; an address that
somebody merely sent the reserve to stays missing.

**Two runs, one treasury.** Every plugin repository's runs pay from the same CI treasury. Two runs that
sign at the same moment get the same sequence number, and the second submit answers `tefPAST_SEQ`.
Every XRPL transaction goes through `submitWithRetry()` (`src/chains/xrpl/submit.ts`): on
`tefPAST_SEQ`, which can never apply, it fills in a fresh sequence and submits again (three attempts
at most). `terPRE_SEQ` is waited for, never resubmitted: rippled may still apply it, and a second one
would pay twice.

On Stellar, issued assets (USDC, EURC) are not listed until the core's Stellar registry ships;
`wallet status` shows XLM only, and a test asset can be issued for the wrong-asset case.

## Try stacks

Each plugin repository has a try stack in `dev/try`: a complete shop with the plugin on the
testnet, started with `docker compose up -d --wait`. `--try` runs against it instead of the dev
shop, with nothing else to set:

```
ld-e2e run --target shopware --try               # also: magento, woocommerce, prestashop
ld-e2e run --target magento --try --cases PS-07  # a single case
ld-e2e shop reset --target shopware --try        # back to the try shop's own account
ld-e2e --chain XAHAU run --target woocommerce --try   # XAH on Xahau, against the same stack
```

| Target | Shop | Compose project | Also set by `--try` |
|---|---|---|---|
| magento | http://localhost:8088 | `ledger-direct-try-magento` | demo admin login |
| prestashop | http://localhost:8089 | `ledger-direct-try-prestashop` | |
| shopware | http://localhost:8091 | `ledger-direct-try-shopware` | access key, container, demo admin login, test article |
| woocommerce | http://localhost:8092 | `ledger-direct-try-woocommerce` | |

The values are the try stacks' public demo settings (their READMEs and `dev/try/compose.yaml`).
The driver reaches the shop's container through the compose project name, so the command works
from any folder. `--try` ignores the `LD_E2E_<TARGET>_*` variables, because they describe the dev
shop. Command-line options still win: if `LD_TRY_PORT` moved the shop, pass `--base-url`.

Afterwards the try shop goes back to its own receiving account. That is the account it logged on
its last start (`[ledger-direct-try] receiving account: r…`), not the dev shop's from the wallet
file. The try stacks take XRP, RLUSD and USDC on the XRP Ledger testnet and XAH on the Xahau
testnet, so `--try` works with `--chain XRPL` (the default) and `--chain XAHAU`. On Xahau the
account to go back to is the one the set-up line names (`… XAH to the shop's Xahau testnet account
r…`); a stack logs it once the Xahau testnet answered on a start.

## Recordings

`ld-e2e record` films a real purchase on the testnet in a headless Chrome: the LedgerDirect payment
page waiting, a real payment from the treasury, the page noticing it, and the shop's order
confirmation. It is for videos and posts; the raw film is cut elsewhere.

```
ld-e2e record --target shopware --try                                   # RLUSD, from the payment page, 1280x720
ld-e2e record --target shopware --try --start shop --size 1080x1080     # the whole purchase, square
ld-e2e record --target prestashop --try --asset XRP --out ~/videos/ps   # any target, any try asset
ld-e2e --chain INTERLEDGER record --target shopware --asset XRP --start shop --as customer \
  --product SWDEMO10006 --compose-dir <plugin>/dev/try                  # a dev shop: cart, checkout, an agent pays, confirmation
ld-e2e --chain STELLAR shop reset --target shopware --account G...      # Stellar on in a Shopware shop (preview), then:
ld-e2e record --target shopware --asset XLM --compose-dir <plugin>/dev/try   # XLM on Stellar, the shop named as below
```

| Option | Default | |
|---|---|---|
| `--asset` | `RLUSD` | `XRP`, `RLUSD`, `USDC`, `XAH`, `XLM` (XAH pays on Xahau and XLM on Stellar, without `--chain`) |
| `--start` | `payment` | `payment`: filming starts on the payment page. `shop`: on the home page, the whole purchase |
| `--as` | `guest` | `guest`: the walk fills the address form, on camera. `customer`: an account made for the recording is logged in off camera, so the checkout goes from the cart straight to the confirm page |
| `--product` | the walk's own article | the product number of the article the walk buys in the browser, for a shop without the try catalogue |
| `--size` | `1280x720` | the video size in pixels, even sides |
| `--color-scheme` | `light` | `light` or `dark`: the pages see this `prefers-color-scheme`, whatever the system prefers (headless Chrome would otherwise follow the Mac's dark mode) |
| `--out` | `out/recordings/<target>-<asset>-<start>-<size>-<scheme>-<timestamp>/` | |

`--try`, `--chain`, `--base-url`, `--compose-dir` and the Shopware options mean what they mean for
`run`. The treasury, the spending limits and the environment are the same as for `run` and `pay`.

**How it goes.** With `--start payment` filming begins once the page waits with its fonts and QR
code loaded. About three seconds later the harness pays exactly what the page shows; nothing is
clicked in the browser. Filming goes on until the page shows the payment, follows its redirect to
the order confirmation and stops about three seconds later. With `--start shop` filming begins on
the home page and the plugin's own browser walk goes to the payment page the way a visitor does;
the rest is the same. Nothing on the page is changed for the film, and the page polls on its own
schedule (every 8 seconds), so the waiting stays in the raw film.

**XLM on Stellar.** Only the Shopware plugin takes Stellar, as a preview, and its try stack starts
with Stellar switched off, on every start. So `--try` stays on the XRP Ledger and Xahau, and a
recording in XLM names its shop the way a dev shop is named: `LD_E2E_SHOPWARE_BASE_URL`,
`_CONTAINER`, `_ACCESS_KEY`, `_ADMIN_USER`, `_ADMIN_PASSWORD` and `_TEST_PRODUCT` (for a try stack
the values its `compose.yaml` lists), and `--compose-dir` for the walk, which knows XLM from
ledger-direct-shopware6#97 on (an older one stops with "unknown asset xlm"). `shop reset` with `--chain
STELLAR` switches Stellar on there and creates its payment methods; do not restart the stack between
that and the recording. The receiving account is a fresh one (`ld-e2e --chain STELLAR wallet fresh`),
not one another shop syncs: two shops on one account share its memo ids.

**Who places the order.** A storefront shows its order confirmation only to the browser session
that ordered; Shopware sends anyone else to the cart. So where the plugin has a walk, the browser
places the order with `--start payment` too, off camera, and filming starts on the payment page.
Without a walk the driver places it, as in the catalogue, and pays it with the catalogue's
`payOrder()`. `recording.json` says which (`orderedBy`).

**The walk** is `dev/try/browser/walk.mjs` in the plugin repository, `walkToPaymentPage(page, {
asset, base })`: the selectors for cart and checkout stay with the shop they belong to, and the
plugin's `try.yml` checks them on every pull request. The harness finds it through `--compose-dir`,
else through the compose folder docker recorded on the running shop container. Shopware has one;
for the other plugins `--start shop` stops with a message saying where it looked.

**Needs:** Chrome (`CHROME`, else the usual install paths, as for the plugins' `visitor.mjs`),
`ffmpeg` on the `PATH`, and `puppeteer-core` 25.16.0 (the plugins' try walks use the same), an optional dependency that `npm install`
brings. Only `record` loads them: `run`, `pay`, the MCP server and the CI runs work without.

**Output**, in the `--out` folder:

| File | |
|---|---|
| `recording.mp4` | H.264, `yuv420p`, 25 fps at a steady rate, exactly the chosen size; no browser bar, no pointer, device scale factor 1 |
| `first.png`, `settled.png`, `confirmation.png` | the first frame, the page showing the payment, the order confirmation, full size |
| `recording.json` | shop, plugin version, asset, amount, receiving account, destination tag, transaction hash, ledger index, explorer link, who ordered, and the moments in seconds from the first frame: payment page reached, payment sent, transaction validated, page shows the payment, redirect, end |
| `record.log` | what happened, redacted like every log of the harness |
| `failure.png` | only when a recording stops early: what the browser showed |

The films and stills show the shop and testnet data only: addresses, tags and hashes, no seed, no
terminal. `recording.json` leaves out the page URL, because it carries the order's key. It names the colour scheme (`colorScheme`).

## SEP-7 test codes for wallets

`sep7 codes` writes a set of `web+stellar:pay` QR codes on the Stellar testnet, one per case a
wallet has to handle when it scans a payment request (stellar/freighter-mobile#709): references
in the form the core's `Stellar\PaymentUri` builds (XLM, USDC), a token the payer does not hold
(EURC, and LDTEST from an issuer of our own), too high an amount, a destination that requires a
memo (SEP-29) with and without one, a code for the public network, no amount, a text memo and a
`msg`.

```
set -a; source ~/.config/ledger-direct/testnet.env; set +a
node dist/cli.js --chain STELLAR sep7 codes [--counter-check] [--out out/sep7] [--no-png]
```

- **Accounts.** Three accounts of their own, never a shop's: `LEDGERDIRECT_TESTNET_STELLAR_SEP7_MERCHANT`,
  `…_SEP7_MEMOREQ` and `…_SEP7_ISSUER` (`_SEED` / `_ADDRESS`). A missing one is created and its seed
  appended to the wallet file (`--wallet-file`, mode 0600), never printed; load the file again
  afterwards. Every run puts the state back: Friendbot reopens the same address after a reset of the
  Stellar testnet, trust lines (USDC, EURC, LDTEST) and the `config.memo_required` entry follow.
- **Checks.** Each code's state is read from Horizon before it is written: accounts, trust lines, the
  SEP-29 entry, the stablecoins under the issuers of the core registry, and for T4 that the
  destination does not exist on the public network (its Horizon answers 404). A code whose state does
  not hold is withheld and listed as such. The USDC and EURC issuers are copied from the core's
  `StablecoinRegistry`; with a core checkout (`LD_E2E_CORE_DIR`) the run and the tests compare them,
  and a difference stops the run.
- **Counter-check.** With `--counter-check` the Stellar treasury pays T0, T0b, T3b, T5, T6 and T7
  once, from the URI as a wallet would read it, and Horizon shows whether asset, amount, memo and memo
  type arrived as coded. Error cases are never paid. T0b needs testnet USDC on the treasury (Circle's
  faucet); without it the check is skipped and says so. The payments go through the spend guard.
- **Output** in `out/sep7/`: a PNG per code (ID, case, expected behaviour, URI; Chrome through
  puppeteer-core as for `record`), `overview.png` with all of them, the bare QR codes as SVG,
  `SEP7-Testcodes.md` and `sep7-testcodes.json` with URIs, addresses, checks and transaction hashes.

The codes are valid until the next reset of the Stellar testnet. After a reset, run the command
again: same addresses, same codes.

## The shop's own account

A run configures a fresh throwaway account as the shop's receiving account; nothing else is
safe, two runs must never share an identifier space. It used to leave that account there, so the
next manual test paid into an account nobody watched. Now the run puts the shop back on its own
account when it knows one — `LEDGERDIRECT_TESTNET_<TARGET>_SHOP_ADDRESS` in the wallet file, or
`LD_E2E_<TARGET>_SHOP_ACCOUNT` — and says so; `--keep-account` leaves the throwaway in place for
debugging. The same by hand, after a manual test changed something:

```
ld-e2e shop reset --target woocommerce            # the shop's own account, testnet, every asset on, 300 s quote
ld-e2e shop reset --target shopware --account r…  # a specific account
```

In CI neither variable is set and the run leaves the shop as it is; the container is gone a
minute later.

## Secrets

Seeds come from the environment and from nowhere else. The program knows no file: locally you
`source` one (`.env.example` shows the variables; the convention is `~/.config/ledger-direct/testnet.env`,
outside every repository), in CI the same variable names are organisation secrets. Anything that looks like a seed is
redacted before it can reach an error message, a report or a log. Never put a seed in this
repository — not in a test, not as a sample.

## Status

0.2.0 adds `ld-e2e record`. Ten cases automated and green against PrestaShop, Shopware, WooCommerce and Magento on XRPL
with real testnet transactions; Stellar wired and verified on the ledger side; the MCP server drives
the same functions, verified with a two-item RLUSD order placed, paid and settled through the tools.
Next: nightly runs. A mainnet mode follows once the canary token
exists — a separate decision, not a flag.

MIT.
