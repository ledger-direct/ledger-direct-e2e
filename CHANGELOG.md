# Changelog

## Unreleased

- RF-06 has the treasury send its own customer account the order's amount before it pays, as RF-05 does.
- `axios`, which `@stellar/stellar-sdk` pins to 1.20.0, is overridden to `^1.22.0`, the first release without
  GHSA-6746-99mh-37fc and GHSA-26pv-57r2-4g6r.
- XRPL and Xahau: a transaction answered `tefPAST_SEQ` is submitted again only when a validated ledger shows
  another transaction with its sequence; when the one that used it is its own, that one is waited for. A
  resubmission is named in the run's log.
- `run --try` and `shop reset --try` take `--chain XAHAU`: the try shop's Xahau account is read from its set-up line.
- XRPL and Xahau: a ledger client that sat unused for a minute answers a ping before it is reused, or is replaced.
- The Magento driver has the refund methods, over the module's REST routes; RF-18 cancels before it pays
  where the platform cancels no paid order.
- RF-08 and RF-12 fail when the shop does not withdraw their refund; a failed case keeps its own reason.
- RF-11, RF-12, RF-20 and RF-21 run: a refund to an address the customer named, with a tag typed twice
  or with the merchant's confirmation. RF-11, RF-12 and RF-20 name an account of the case's own, which
  goes back to the treasury afterwards. A refund's record is read with its origin, confirmation and creator.
- RF-05, RF-06, RF-09 and RF-10 run: a customer without the trust line, a sender that requires a tag,
  RF-01 on Xahau, a payment with a source tag. RF-05 and RF-06 pay from an account of the case's own.
- RF-17 runs the scheduled task before the refresh, and reads the status again after the refresh.
- A refund case leaves no refund open: RF-08 withdraws its own, and the run withdraws what a case
  that stopped half-way left open. An open refund refused later cases of the same amount.
- The cases read the payment status of either schema: 1 (core up to 0.13) and 2 (core 0.14), with the
  state `refund` and the key `refund`. Every status a case reads is checked against its schema; a
  schema-1 answer with `refund`, or a schema-2 answer without the key, fails the case. `shop_wait_for`
  and the page reader know the state `refund`.
- RF-17 and RF-22 check the state `refund`: `executed` after a payment on a refunded order, which the
  scheduled task records once on the refund as the finding `payment_after_refund`; `open` while the
  refund awaits its payment. Both need a plugin on core 0.14.
- The catalogue carries the core's refund cases, RF-01 to RF-22, as a group of their own beside the
  payment cases. `--cases refund` is the set of those that do, and `automated`,
  `testnet` and `nightly` stay the payment cases. `report pr` fills `RF-` lines like `PS-` lines.
- Thirteen refund cases run against Shopware: RF-01 to RF-04, RF-07, RF-08, RF-13 to RF-18 and RF-22.
  The driver creates, reads, cancels and completes refunds over the plugin's admin routes as a user;
  the harness reads each refund's payment request and pays exactly that from the receiving account. A
  request that is not test money is refused: another network than the chain's testnet, no reference, a
  parameter the harness does not know; so is one a wallet could not pay as written, in another asset
  than the refund's record names, or to another account than the run's own customer. Needs a plugin with the refund routes and the booking (the
  cases are skipped on one without the routes).
- `report pr` fills and removes checklist lines inside the "Manual end-to-end tests" section only. A
  line of a later section that starts with a case ID was replaced too, and removed for a skipped case.
- A case can pay as the merchant, from the run's own receiving account, for the cases in which the
  merchant pays a refund (`CaseContext.payAsMerchant()`). Such a case is skipped on an account named
  with `--receiving-account`: the run holds no key for it. A refund counts against the run's budget.
- `LD_E2E_REFUND_RUN_BUDGET` is the budget of an `ld-e2e run` with refund cases, where it is set;
  without it such a run is under `LD_E2E_RUN_BUDGET`. The MCP server has one budget from its start
  and charges every run to it, refund cases included.
- A payment can carry a `SourceTag` and an `InvoiceID` on the XRP Ledger and Xahau; a chain without
  them refuses a request that names one. `Ledger.requireDestinationTag()` and `Ledger.removeTrustline()`
  set `RequireDest` on an account and give a trust line up.
- A payment identifier that is not a decimal number is refused on the XRP Ledger and Xahau before
  anything is sent. Before, `12abc` was paid on tag 12.

- RLUSD on the XRPL testnet comes from the issuer Ripple uses since the testnet reset of 2026-11-25,
  `rpcFL7MzZvGYFCihoUx9nrhhgAp4nSDdvG`, the address the core's registry names after 0.13.0. The old
  address became an account again that issues nothing, so RLUSD was withdrawn from every run. The shop
  under test has to bundle a core that names the same issuer. With an older core PS-15 fails: the run's
  receiving account has its trust line to the new issuer, the shop looks for one to the old address
  and does not offer RLUSD.
- After a testnet reset a stablecoin whose issuer is not back is withdrawn from `wallet ensure` and
  from a run, with a warning (a GitHub annotation in Actions), while the network is younger than sixty
  days of ledgers; the cases that need it are skipped and the report lists it. Later a missing issuer
  fails the run (#73). The window was seven days at first, which the reset of 2026-11-25 showed to be
  too short: one issuer was not back when they ended.
- An issuer counts as back only when it issues: an account at its address without DefaultRipple is
  treated as missing. Before, an address that somebody had merely sent the reserve to ended the
  exception, and `wallet ensure` set a trust line to it and tried to buy on an empty book.
- `wallet ensure` names what the DEX answered when a purchase leaves the treasury short
  (`buy 10.00 RLUSD: tecKILLED`).
- `ld-e2e record --asset XLM` films a purchase in XLM on Stellar, so far in Shopware, whose Stellar
  support is a preview. XLM pays on Stellar without `--chain`, as XAH pays on Xahau. A try stack still
  refuses Stellar, now in the MCP tool `shop_record_purchase` too; the README ("Recordings") says how
  to point a recording at a shop with Stellar switched on.
- `--chain INTERLEDGER`: the harness pays as an agent over Open Payments, from a wallet whose owner
  approved a spending limit. Once per process it asks the paying wallet for a grant (quotes, and outgoing
  payments up to `LD_E2E_INTERLEDGER_GRANT_LIMIT`), prints where the owner decides and waits; afterwards
  every order is quoted and paid without them. The client is written against the specifications with
  `node:crypto` and `fetch` (RFC 9421 signatures, GNAP with the redirect interaction, continuation by
  polling). A run uses the shop's own wallet address instead of a fresh account
  (`LD_E2E_<TARGET>_INTERLEDGER_SHOP_ACCOUNT`); the agent's key is
  `LEDGERDIRECT_INTERLEDGER_TESTNET_CUSTOMER_PRIVATE_KEY`, the paying wallet `LD_E2E_INTERLEDGER_PAYING_WALLET`.
- The chain contract gained `makesAccounts`, `accountPerQuote`, `authorize()` and `authorization()`; the
  catalogue marks the cases that pay (`pays`), so the owner is asked before the first order and only then.
- The payment page reader takes a page without an identifier where the account is a URL (an incoming
  payment); its id stands in.
- MCP tool `wallet_authorize`; `shop_pay_order` and `pay` refuse with the place to approve instead of
  waiting for a person.
- Shopware driver: Interledger payment methods, and what arrived on an incoming payment read from the
  order's stored intent.
- `ld-e2e record` asks for the grant before anything is ordered or filmed, and hides a dev shop's debug
  toolbar (Symfony's) in every page it films.
- `ld-e2e record --as customer`: an account made for the recording is logged in off camera (the plugin's
  walk exports `logIn`), so the film shows the cart and the checkout without the address form.
  `--product <number>` names the article the walk buys, for a shop without the try catalogue. The walk
  is told the chain, so it can pick an Interledger payment method.
- A request to the paying wallet's owner that lapsed or was refused is reported once to a caller that
  does not wait, before the owner is asked again.
- PS-12 on a chain with an account per quote compares the account alone: the page shows no identifier
  beside it, and the status carries its amounts as objects there.
- An Interledger payment counts as arrived when the incoming payment holds the amount *and* the
  harness's own outgoing payment has sent something: money somebody else paid in is not taken for it.
  A read that fails after the wallet took the payment is repeated; a payment that can never be read
  back is reported as "accepted by the paying wallet as …, not confirmed", not as an error to retry.
- In the receiver's own asset an Interledger payment has to have sent at least the amount before the
  incoming payment's total counts as its own; in another asset, anything at all. A payment the wallet
  took and that was not seen to arrive carries `unconfirmed: true` and the outgoing payment's id in
  its result, also when it merely did not arrive in time, and the runner, `record` and the MCP tools
  say "not confirmed" for it instead of "failed".
- A 401 for a token another payment has renewed, or is renewing, no longer forgets the renewed
  grant, and each request of a payment goes out with the grant's token of that moment.
  `authorization()` rotates a minute earlier than a payment would, so the payment after an
  "approved" need not; a token that cannot be rotated is approved for as long as it lasts.
- A grant forgotten on a 401 comes back when a payment that took it just before renews its token:
  a renewal the wallet gives says the grant lives. It does not take the place of a newer request
  that waits for the owner, or of one that ended badly before anybody was told.
- A grant is kept by what was asked (paying wallet, client, key, limit). One whose token the wallet no
  longer knows (401) is forgotten; a token is rotated once however many payments need it; and a caller
  that does not wait gets the new place to approve when the wallet will not renew it.
- Requests are signed for the URL in the form fetch sends it (host in lower case, no default port, a
  path of at least `/`), whatever form the wallet named it in.
- A waiting request is withdrawn when the wallet answers with a server error, not only when the
  harness gives up; a request refused at once is told to the caller who asked, and not again.
- While the owner decides, the harness asks at most every five seconds, however short a `wait` the
  wallet names (Rafiki: one second), and asks again up to three times when a continuation fails without
  the request being over: a server error, a timeout, or `invalid_client`, which Rafiki answers whenever
  one fetch of the client's key set fails. A wait that ends this way withdraws the request. Before, one
  such answer ended the run and left the request in the owner's wallet (seen against the Interledger
  test wallet on 24.11.).
- MCP: `shop_place_order` takes `EUR`, `USD` and `DSUSD`, the assets an Interledger wallet may hold.
- Shopware driver: the record of an incoming payment is read where its URL names a port.
- PS-12 takes only a number or a decimal for `amount_requested`; `{ "value": null }` no longer passes.
- `ld-e2e record`: a grant the owner refuses or lets lapse ends the recording like any other failure,
  in the log and in `recording.json`.
- `ld-e2e record --asset EUR|USD|DSUSD` (MCP `shop_record_purchase` too) with `--chain INTERLEDGER`: the
  plugins' walk had the payment methods, the harness refused the asset. On Interledger only the assets
  with an Interledger payment method are taken (XRP, EUR, USD, DSUSD); EUR, USD and DSUSD on a ledger are
  refused before anything starts. First recording: the Interledger test wallet as the merchant, EUR,
  Shopware order 10213.
- `ld-e2e record --color-scheme light|dark` (MCP: `colorScheme`), `light` by default: what the pages see as
  `prefers-color-scheme`. Headless Chrome took the system's before, so a Mac in dark mode filmed a dark payment
  page. The default folder name includes the scheme; `recording.json` records it always.
- undici 8 (from 7), which needs Node 22.19 or newer; `engines` says so (before: 22.12). A request
  to a Magento dev shop with a self-signed certificate goes through the package's own `fetch`:
  undici 8 refuses a request that Node's built-in `fetch` sends over its connections.

## 0.2.0

- `ld-e2e record` films a real testnet purchase in a headless Chrome: the payment page from
  `--start payment`, or the whole purchase from the home page with `--start shop`, the payment, the
  page noticing it, and the order confirmation. Output: `recording.mp4` (H.264, 25 fps),
  `first.png`, `settled.png`, `confirmation.png`, `recording.json` with the transaction hash and the
  moments for the edit, and `record.log`. Options `--asset`, `--start`, `--size`, `--out`.
- `--start shop` walks the storefront with the plugin's `dev/try/browser/walk.mjs`; with
  `--start payment` the walk places the order off camera, so the confirmation at the end belongs to
  the session that ordered. Without a walk the driver places the order, as in the catalogue.
- MCP tool `shop_record_purchase`, a background job like `run_cases`.
- `puppeteer-core` 25.16.0 (as in the plugins' try walks) as an optional dependency, loaded by `record` alone; ffmpeg from the PATH.
- A payment result carries the ledger index (`ledgerIndex`) of its transaction.
- Drivers may report the plugin version (`pluginVersion()`); Shopware does, from its plugin list.
- One version constant for the CLI, the MCP server and reports (`src/version.ts`).

## 0.1.0

- The harness: testnet wallets on XRPL, Stellar and Xahau, the payment-status catalogue PS-01…PS-15,
  drivers for Shopware, PrestaShop, WooCommerce and Magento, the try stacks, the MCP server, the
  spend guard, and evidence into pull requests.
