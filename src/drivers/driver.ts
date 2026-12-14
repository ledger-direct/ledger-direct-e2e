import type { State } from '../cases/catalogue.js';

/**
 * What a plugin has to offer the harness — small on purpose, so a fifth
 * platform is an afternoon. Everything ledger-side is shared; only placing an
 * order and reading what the shop shows differ per platform.
 *
 * Implementations: prestashop.ts, shopware.ts, woocommerce.ts, magento.ts;
 * factory.ts builds them. See Handover-E2E-Teststrategie.md §3 for the mapping.
 */
export interface ShopConfig {
  /** The chain the receiving account is on: 'XRPL' | 'STELLAR'. A driver with one chain's keys ignores it. */
  chain: string;
  destinationAccount: string;
  network: 'testnet';
  assets: string[];
  quoteExpirySeconds: number;
}

export interface Product {
  id: string;
  number: string;
  name: string;
  /** Gross unit price as the shop shows it, in the shop currency. */
  price: string;
  currency: string;
}

export interface OrderOptions {
  /** A product from findProducts(); the driver's cheap test article when absent. */
  productId?: string;
  quantity?: number;
  /**
   * The chain the order is for. Without it, the chain configure() pointed the shop at, or the
   * chain that has the asset when that one does not (a session places orders without
   * configuring; XAH names Xahau on its own, USDC exists on two chains).
   */
  chain?: string;
}

export interface PlacedOrder {
  id: string;
  reference: string;
  /** The per-order secret the platform uses instead of a login (secure_key, deepLinkCode, …). */
  secret: string;
  /** The chain the order was placed on, as the driver resolved it (OrderOptions.chain or the asset's). */
  chain?: string;
}

export interface PaymentPageView {
  state: State;
  /** Exactly as displayed — the harness never recomputes an amount. */
  amountDisplayed: string;
  asset: string;
  destinationAccount: string;
  /**
   * Destination tag (XRPL) or memo id (Stellar) as shown, as a decimal string. On Interledger
   * the page shows none: the account is an incoming payment's URL, and its id there stands in.
   */
  paymentIdentifier: string;
  statusUrl: string;
  /** The page itself, secret included — for a person who wants to look at it. */
  pageUrl?: string;
  /** What the page's QR code encodes (`data-ld-payment-uri`), when the page renders one. */
  paymentUri?: string;
  /** `testnet` or `mainnet`, as the page states it. */
  network?: string;
  /** Tokens only: the issuer the quote names. */
  issuer?: string;
}

/**
 * One thing the plugin's configuration says about the receiving account — the core's
 * `Account\Finding` (INVARIANTS.md, "Receiving account"): `trustline_missing`,
 * `account_missing`, `deposit_auth`, … with the asset it concerns, null for the account.
 */
export interface AccountFinding {
  code: string;
  asset: string | null;
  blocksOffer: boolean;
}

/** The payment status as a plugin answers it; drivers/status.ts reads it against its schema. */
export interface StatusPayload {
  /** 1 up to core 0.13, 2 from core 0.14 (the state `refund` and the key `refund`). */
  schema_version: number;
  state: State;
  base_asset: string;
  amount_requested: unknown;
  amount_paid: unknown;
  shortfall: unknown;
  seconds_left: number | null;
  /** Schema 2 only: `open` or `executed` in the state `refund`, else null. Absent in schema 1. */
  refund?: 'open' | 'executed' | null;
  redirect?: string;
}

/**
 * A refund as a user of the back office asks for it. Amounts and tags are text, as typed: the
 * plugins hand them to the core unchanged and refuse a number.
 */
export interface RefundAsk {
  /** The hash of the payment that goes back. A refund always belongs to one incoming payment. */
  sourceHash: string;
  purpose: 'order_refund' | 'surplus_return' | 'wrong_asset_return';
  /** In the payment's asset, as a decimal; absent together with `everything`. */
  amount?: string;
  /** All that is left of the payment for this purpose. */
  everything?: boolean;
  /** An address the customer named, with its tag typed twice (step 1b); absent: back to the sender. */
  destination?: string;
  destinationTag?: string;
  destinationTagRepeat?: string;
  /** The merchant vouches that the address is the customer's own wallet. */
  ownWalletConfirmed?: boolean;
  reason?: string;
}

/** One thing the core says about a refund request: a refusal when `blocks`, advice otherwise. */
export interface RefundNotice {
  code: string;
  blocks: boolean;
  context: Record<string, unknown>;
}

/** What a request would do, as of now; nothing is stored for it. */
export interface RefundPreviewView {
  allowed: boolean;
  notices: RefundNotice[];
  /** The tokens the refund would ask for, as a decimal; null when the request names no usable amount. */
  amount: string | null;
  destination: string | null;
  destinationTag: string | null;
  /**
   * The `SourceTag` the payment carried, as a decimal: the tag to ask the customer about, by the
   * ledger's convention the one a refund names. Shown, never used by the core on its own. Null for none.
   */
  sourceTag: string | null;
}

/** A transaction of the paying account that concerns a refund and is not its execution. */
export interface RefundFinding {
  code: string;
  hash: string;
}

/**
 * A refund as the shop's record has it: the core's status payload, the same in every plugin.
 */
export interface RefundRecord {
  id: string;
  status: 'awaiting_execution' | 'executed' | 'cancelled';
  purpose: string;
  /** What the refund asks for, as a decimal in the asset's units. */
  amount: string;
  asset: { native: boolean; currency: string; issuer: string | null };
  destination: string;
  destinationTag: string | null;
  /** Where the address came from: `sender`, the account the payment came from, or `stated`, an address the customer named and a user entered. */
  destinationOrigin: 'sender' | 'stated';
  /** Why a destination without a tag was accepted: `own_wallet`, the merchant's confirmation. Null for one with a tag. */
  attestation: string | null;
  /** Who created the refund, as the platform names its users: who entered the destination or vouched for it. */
  createdBy: string | null;
  /** The refund's reference, 64 hex digits: the `invoiceid` of its request. */
  reference: string;
  /** The account the request asks to pay from: the shop's receiving account of the source payment. */
  payingAccount: string;
  execution: { hash: string; deliveredAmount: string | null; matchedBy: string; deviations: string[] } | null;
  /** Unix time at which the platform took note of the execution; null while it has not. */
  bookedAt: number | null;
  bookingNote: string | null;
  findings: RefundFinding[];
}

/** A refund as a route that is about this refund answers it: the record, and beside it the payment request the merchant signs. */
export interface RefundView extends RefundRecord {
  /** What a wallet opens and a QR code encodes; null once the refund no longer awaits execution. */
  paymentUri: string | null;
}

/** One payment an order received, and what of it can still go back. */
export interface ReceivedPaymentView {
  hash: string;
  sender: string;
  /** What arrived, as a decimal, and in which asset as the shop names it. */
  amount: string;
  asset: string;
  /** False for a payment in another asset than the order was quoted in. */
  quotedAsset: boolean;
  /** Per purpose that is possible right now, the most a new refund may ask for. */
  limits: Record<string, string>;
  /**
   * The refunds of this payment as the shop's tables have them, oldest first. With the
   * payment request where the list carries it (null once a refund is closed); a list that
   * does not say leaves it out.
   */
  refunds: (RefundRecord & { paymentUri?: string | null })[];
}

/** A refund the core accepted, or the reasons it gave for refusing. */
export type RefundAnswer = { refund: RefundView; refused?: undefined } | { refund?: undefined; refused: RefundNotice[] };

/**
 * The platform's API for a front end that is not its storefront — what a
 * headless shop polls instead of the storefront's routes. Raw answers, status
 * and body, because PS-12 asserts refusals as much as payloads.
 */
export interface HeadlessApi {
  /** The quote: everything a payment page is built from. */
  quote(order: PlacedOrder): Promise<{ status: number; body: string }>;
  /** The payment status, as the storefront's poll would get it, over the API. */
  status(order: PlacedOrder): Promise<{ status: number; body: string }>;
}

export interface Driver {
  readonly name: 'prestashop' | 'shopware' | 'woocommerce' | 'magento';
  /** Present on a platform with a headless API (Shopware's Store API); PS-12 runs there only. */
  readonly headless?: HeadlessApi;
  /**
   * A request to a URL of the shop over the driver's own connections, where they differ from the
   * process's default (Magento: a dev shop's self-signed certificate). Absent: `httpFetch`.
   */
  shopFetch?(url: string | URL, init?: RequestInit): Promise<Response>;
  configure(config: ShopConfig): Promise<void>;
  /** Products matching a free-text query, the way a customer would search. */
  findProducts(query: string): Promise<Product[]>;
  placeOrder(asset: string, options?: OrderOptions): Promise<PlacedOrder>;
  paymentPage(order: PlacedOrder): Promise<PaymentPageView>;
  status(order: PlacedOrder): Promise<StatusPayload>;
  /** The raw answer of the status endpoint — for the cases that expect a refusal (PS-07). */
  statusResponse(order: PlacedOrder): Promise<{ status: number; body: string }>;
  /** A well-formed order id that does not exist on this platform — for PS-07. */
  unknownOrderId(): string;
  /**
   * A key of the right shape that is not the order's — for PS-07, on platforms that
   * check the shape of the key before the guard runs (WooCommerce's route pattern).
   * Absent: the case uses a plainly wrong string.
   */
  wrongSecret?(): string;
  /** The raw answer of the payment page — 200 for the owner, a redirect for anyone else. */
  pageResponse(order: PlacedOrder): Promise<{ status: number }>;
  refresh(order: PlacedOrder): Promise<void>;
  close(order: PlacedOrder): Promise<void>;
  /**
   * Whether close() cancels an order that is paid. Absent: it does (Shopware cancels the order's
   * transaction whatever its state). False where the platform refuses (Magento cancels no invoiced
   * order): a case that needs a cancelled order with a payment on it (RF-18) cancels the order
   * first and pays it afterwards, with the payment request read before.
   */
  readonly cancelsPaidOrders?: boolean;
  /**
   * The assets the checkout offers right now on the configured chain, as a guest sees the
   * list of payment methods (PS-13…15). Absent on a platform that does not check the
   * receiving account yet: the cases are skipped there.
   */
  offeredAssets?(): Promise<string[]>;
  /**
   * What the plugin's configuration screen says about the chain's saved receiving account
   * (PS-13…15). Absent like offeredAssets().
   */
  accountFindings?(chain: string): Promise<AccountFinding[]>;
  /*
   * Refunds (the RF cases), over whatever the platform's back office uses: Shopware's admin
   * API, Magento's REST API with an admin token. All optional; a platform without them skips those cases. Every one of them acts as a
   * user of the back office: a refund names who created it, and a caller that is no user is
   * refused by the plugin.
   */
  /**
   * The payments the order received on its LedgerDirect payment, newest first, with their
   * refunds, from the shop's own tables: no node is asked and nothing is booked by reading it,
   * so it shows what the shop did by itself (RF-15). With `refresh` the shop fetches what is
   * on the ledger first, as the merchant's "Refresh" button does: for a payment on an order
   * nothing polls any more.
   */
  receivedPayments?(order: PlacedOrder, options?: { refresh?: boolean }): Promise<ReceivedPaymentView[]>;
  /** What the request would do. Asks the ledger; stores nothing. */
  refundPreview?(order: PlacedOrder, ask: RefundAsk): Promise<RefundPreviewView>;
  /** Creates the refund, awaiting execution, or says why not. */
  createRefund?(order: PlacedOrder, ask: RefundAsk): Promise<RefundAnswer>;
  /**
   * The refund after the shop looked at the ledger for its payment. `sync` says what that look
   * was: `synced`, `throttled` (the account was read seconds ago) or `failed`.
   */
  refundStatus?(refundId: string): Promise<{ refund: RefundView; sync: string }>;
  /** Withdraws the refund; `outcome` is `cancelled`, `executed`, `not_verified` or `conflict`. */
  cancelRefund?(refundId: string): Promise<{ refund: RefundView; outcome: string }>;
  /** Names the transaction that paid the refund, one the shop did not recognise by itself. */
  attachRefundHash?(refundId: string, hash: string): Promise<RefundAnswer>;
  /**
   * What the order's payment page shows in place of the payment request while a refund holds
   * the order: `open` for a refund that is being processed, `executed` for one that was paid
   * out. Null for a page that asks for the payment as usual.
   */
  refundNotice?(order: PlacedOrder): Promise<'open' | 'executed' | null>;
  /** Whatever settles orders without a browser: cron URL, scheduled task, WP-cron. Returns what it answered. */
  safetyNet(): Promise<unknown>;
  /**
   * Every transaction hash the shop has stored for this receiving account and payment
   * identifier — what the merchant can see in the order panel. How PS-11 proves that a
   * payment on a cancelled order is on record once the safety net has run.
   */
  recordedHashes(destinationAccount: string, paymentIdentifier: string, chain?: string): Promise<string[]>;
  /**
   * A value that changes exactly when the platform synced with the node — how PS-08 is
   * proven. Null when the platform cannot expose it; the case then falls back to timing.
   */
  nodeRequests(): Promise<number | null>;
  /**
   * A customer account with an address on file, made for one recording: a logged-in customer's
   * checkout shows no address form. The password is made up here and never logged. Absent on a
   * platform whose driver cannot register one.
   */
  createCustomer?(): Promise<{ email: string; password: string }>;
  /** The product number of the article the driver buys by default, for a walk that buys it in the browser. */
  testProductNumber?(): Promise<string>;
  /** The installed plugin's version, for a recording's manifest. Absent or null: not known. */
  pluginVersion?(): Promise<string | null>;
}
