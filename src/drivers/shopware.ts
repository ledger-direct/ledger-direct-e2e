import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AccountFinding, Driver, HeadlessApi, OrderOptions, PaymentPageView, PlacedOrder, Product, ReceivedPaymentView, RefundAnswer, RefundAsk, RefundPreviewView, RefundView, ShopConfig, StatusPayload } from './driver.js';
import { INTERLEDGER_ASSETS } from '../chains/interledger/assets.js';
import { httpFetch } from '../http.js';
import { orderChain } from './chains.js';
import { readPaymentPage, readRefundNotice } from './page.js';
import { readNotices, readPreview, readRefundRecord, readRefundView, RefundPayloadError } from './refund.js';
import { CaseSkipped } from '../runner/context.js';

const run = promisify(execFile);

/**
 * An https URL with a host, a port where it names one, and a plain path: an incoming payment
 * as a wallet names it, and nothing in it that a quoted SQL string or the shell around it
 * would read as anything but text.
 */
export function isPlainHttpsUrl(value: string): boolean {
  return /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/[A-Za-z0-9._~\/-]*$/.test(value);
}

export interface ShopwareOptions {
  /** Storefront and API base, e.g. http://localhost */
  baseUrl: string;
  /** Sales channel access key (sw-access-key); read from the administration or the database. */
  accessKey: string;
  adminUser?: string;
  adminPassword?: string;
  /** Docker container name for the one thing that has no HTTP face: running the scheduled task. */
  container?: string;
  /**
   * Product number of the cheap test article the driver creates on first use (LD-E2E-001). Set to
   * an article the shop already sells — a demo shop's own — and the driver buys that one instead
   * and creates nothing.
   */
  testProductNumber?: string;
}

/**
 * The plugin's payment method ids: the three XRPL methods keep the ids of the
 * first release, every later method derives its id from the intent type
 * (`md5('stellar-usdc-payment')`) — PaymentMethodInstaller::paymentMethodIdFor().
 */
const LEGACY_PAYMENT_METHOD_IDS: Record<string, string> = {
  XRP: '7ca60321a9d2dac0fe3622a5110f55bb',
  RLUSD: '7ca60321a9d2dac0fe3622a5110f55bd',
  USDC: '7ca60321a9d2dac0fe3622a5110f55be',
};

function methodIdFor(chain: string, asset: string): string {
  if (chain === 'XRPL' && LEGACY_PAYMENT_METHOD_IDS[asset]) return LEGACY_PAYMENT_METHOD_IDS[asset];
  return createHash('md5').update(`${chain.toLowerCase()}-${asset.toLowerCase()}-payment`).digest('hex');
}

/** The issued assets a chain's configuration card has a toggle for (`xrplIsRlusdEnabled`, `stellarIsUsdcEnabled`, …). */
const TOGGLED_ASSETS: Record<string, string[]> = { XRPL: ['RLUSD', 'USDC'], STELLAR: ['USDC', 'EURC'], XAHAU: [], INTERLEDGER: [] };

/** Every asset a chain has a payment method for: the native one and the toggled ones. */
const ASSETS_BY_CHAIN: Record<string, string[]> = { XRPL: ['XRP', ...TOGGLED_ASSETS.XRPL], STELLAR: ['XLM', ...TOGGLED_ASSETS.STELLAR], XAHAU: ['XAH'], INTERLEDGER: [...INTERLEDGER_ASSETS] };

const capitalise = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();

const REFUND_ROUTES = '/api/_action/ledger-direct';

/**
 * The list of an order's received payments as the plugin's admin route answers it
 * (`GET /api/_action/ledger-direct/order/{orderId}/payments`): one entry per order
 * transaction with a payment record, each with its payments, and since the refund routes
 * each payment with what can still go back and its refunds. A refund is listed as the refund
 * routes answer one, `{ refund, paymentUri }`; the list of the first refund routes had the
 * bare payload there, and that is still read.
 *
 * Returns the payments of all of the order's transactions, newest first within each, and for
 * every payment the order transaction it arrived on: a refund is created for that transaction.
 */
export function readShopwareReceivedPayments(raw: unknown): { payments: ReceivedPaymentView[]; transactionByHash: Map<string, string> } {
  const fail = (field: string, expected: string): never => { throw new RefundPayloadError(field, expected); };
  const transactions = (raw as { transactions?: unknown } | null)?.transactions;
  if (!Array.isArray(transactions)) return fail('transactions', 'a list');
  const payments: ReceivedPaymentView[] = [];
  const transactionByHash = new Map<string, string>();
  transactions.forEach((entry, t) => {
    const transaction = entry as { orderTransactionId?: unknown; refundsUnreadable?: unknown; payments?: unknown };
    if (typeof transaction.orderTransactionId !== 'string') return fail(`transactions[${t}].orderTransactionId`, 'a text');
    const orderTransactionId = transaction.orderTransactionId;
    if (transaction.refundsUnreadable === true) throw new Error('Shopware: the shop could not read its refund table for this order');
    if (!Array.isArray(transaction.payments)) return fail(`transactions[${t}].payments`, 'a list');
    transaction.payments.forEach((row, p) => {
      const at = `transactions[${t}].payments[${p}]`;
      const payment = row as { hash?: unknown; sender?: unknown; quotedAsset?: unknown; amount?: { value?: unknown; asset?: unknown }; refunds?: unknown };
      if (typeof payment.hash !== 'string' || payment.hash === '') return fail(`${at}.hash`, 'a text');
      const hash = payment.hash;
      if (typeof payment.sender !== 'string') return fail(`${at}.sender`, 'a text');
      if (typeof payment.quotedAsset !== 'boolean') return fail(`${at}.quotedAsset`, 'a boolean');
      if (typeof payment.amount?.value !== 'string' || typeof payment.amount.asset !== 'string') return fail(`${at}.amount`, 'a value and an asset');
      // A plugin from before the refund routes lists payments without this; the key is there from then on.
      if (!('refunds' in payment)) throw new CaseSkipped('the plugin lists no refunds with the received payments (needs the refund routes)');
      // Null where the core does not count the payment: nothing of it can go back.
      const refunds = payment.refunds as { limits?: unknown; requests?: unknown } | null;
      const limits: Record<string, string> = {};
      if (refunds !== null) {
        if (typeof refunds.limits !== 'object' || refunds.limits === null) return fail(`${at}.refunds.limits`, 'an object');
        for (const [purpose, limit] of Object.entries(refunds.limits)) {
          if (typeof limit !== 'string') return fail(`${at}.refunds.limits.${purpose}`, 'a decimal as text');
          limits[purpose] = limit;
        }
        if (!Array.isArray(refunds.requests)) return fail(`${at}.refunds.requests`, 'a list');
      }
      payments.push({
        hash,
        sender: payment.sender,
        amount: payment.amount.value,
        asset: payment.amount.asset,
        quotedAsset: payment.quotedAsset,
        limits,
        refunds: refunds === null ? [] : (refunds.requests as unknown[]).map(readListedRefund),
      });
      transactionByHash.set(hash, orderTransactionId);
    });
  });
  return { payments, transactionByHash };
}

/** A refund in the list: with its payment request beside it, or, from the first refund routes, the payload alone. */
function readListedRefund(raw: unknown): ReceivedPaymentView['refunds'][number] {
  return typeof raw === 'object' && raw !== null && 'refund' in raw ? readRefundView(raw) : readRefundRecord(raw);
}

/** The body of the preview and the create route: what was asked, as text, and nothing that was not. */
export function refundAskBody(orderTransactionId: string, ask: RefundAsk): Record<string, string | boolean> {
  const body: Record<string, string | boolean> = { orderTransactionId, sourceHash: ask.sourceHash, purpose: ask.purpose };
  for (const field of ['amount', 'destination', 'destinationTag', 'destinationTagRepeat', 'reason'] as const) {
    if (ask[field] !== undefined) body[field] = ask[field];
  }
  // A yes is sent as a JSON boolean; a no is left out, which the routes read as no.
  for (const flag of ['everything', 'ownWalletConfirmed'] as const) {
    if (ask[flag] === true) body[flag] = true;
  }
  return body;
}

const CONFIG_PREFIX = 'LedgerDirect.config.';
const SCHEDULED_TASK = 'ledger_direct.settle_open_transactions';

/**
 * Shopware 6.7. Orders go through the Store API the way a headless client
 * places them — guest registration, cart, order, handle-payment — so the
 * checkout is real and no browser is involved. Configuration, order state
 * and cancelling use the Admin API. The only step without an HTTP face is
 * the scheduled task (PS-09), which runs through the container's console.
 */
export class ShopwareDriver implements Driver {
  readonly name = 'shopware' as const;

  private adminToken?: string;
  /** The chain configure() last pointed the shop at; XRPL until then. */
  private chain = 'XRPL';
  private readonly secretOf = new Map<string, { deepLinkCode: string; returnUrl: string; asset: string }>();
  private storefrontUrl?: string;
  private domain?: { url: string; salesChannelId: string };
  private testProductId?: string;
  /** Per order: the order transaction each received payment arrived on, from the last list read. */
  private readonly transactionOf = new Map<string, Map<string, string>>();

  constructor(private readonly options: ShopwareOptions) {}

  /**
   * One configuration card per chain in the plugin (1.6.0), its keys named after
   * the chain: `xrplEnabled`, `useXrplTestnet`, `xrplTestnetDestinationAccount`,
   * `xrplIsRlusdEnabled` — and the same shape with `stellar`. The quote validity
   * is global under its old key.
   */
  async configure(config: ShopConfig): Promise<void> {
    const chain = (config.chain || 'XRPL').toUpperCase();
    const prefix = chain.toLowerCase();
    this.chain = chain;
    const values: Record<string, unknown> = {
      [CONFIG_PREFIX + `${prefix}Enabled`]: true,
      [CONFIG_PREFIX + `use${capitalise(chain)}Testnet`]: true,
      [CONFIG_PREFIX + `${prefix}TestnetDestinationAccount`]: config.destinationAccount,
      [CONFIG_PREFIX + 'xrplQuoteExpiry']: config.quoteExpirySeconds,
    };
    for (const asset of TOGGLED_ASSETS[chain] ?? []) {
      values[CONFIG_PREFIX + `${prefix}Is${capitalise(asset)}Enabled`] = config.assets.includes(asset);
    }
    await this.admin('POST', '/api/_action/system-config/batch', { null: values });
    await this.enablePaymentMethods(chain, config.assets);
    await this.ensureTestProduct();
  }

  /**
   * A fresh shop has the plugin's payment methods inactive and assigned to no
   * sales channel — plugin:install creates them, the merchant switches them on. The
   * harness does what the merchant would, for the sales channel of its base URL, so
   * a throwaway shop (the nightly run) is ready without a hand in the admin.
   */
  private async enablePaymentMethods(chain: string, assets: string[]): Promise<void> {
    const salesChannelId = await this.salesChannelId();
    for (const asset of assets) {
      await this.admin('PATCH', `/api/payment-method/${methodIdFor(chain, asset)}`, { active: true, salesChannels: [{ id: salesChannelId }] });
    }
  }

  /** The guest's list of payment methods, mapped back to the configured chain's assets. */
  async offeredAssets(): Promise<string[]> {
    const listed = (await this.store('POST', '/store-api/payment-method', { onlyAvailable: true })).body as { elements?: { id: string }[] };
    const ids = new Set((listed.elements ?? []).map((m) => m.id));
    return (ASSETS_BY_CHAIN[this.chain] ?? []).filter((asset) => ids.has(methodIdFor(this.chain, asset)));
  }

  /** The configuration card's check (plugin 1.11, core 0.12): GET /api/_action/ledger-direct/receiving-account/{chain}. */
  async accountFindings(chain: string): Promise<AccountFinding[]> {
    let answer: { findings?: AccountFinding[] };
    try {
      answer = await this.admin('GET', `/api/_action/ledger-direct/receiving-account/${chain.toUpperCase()}`) as { findings?: AccountFinding[] };
    } catch (error) {
      if (error instanceof Error && / answered 404/.test(error.message)) throw new CaseSkipped('the plugin has no receiving-account check (needs 1.11 with core 0.12)');
      throw error;
    }
    return (answer.findings ?? []).map(({ code, asset, blocksOffer }) => ({ code, asset, blocksOffer }));
  }

  async findProducts(query: string): Promise<Product[]> {
    const r = (await this.store('POST', '/store-api/search', { search: query, limit: 10 })).body as { elements?: Array<{ id: string; productNumber: string; translated?: { name?: string }; name?: string; calculatedPrice?: { totalPrice: number } }> };
    const currency = 'EUR';
    return (r.elements ?? []).map((p) => ({ id: p.id, number: p.productNumber, name: p.translated?.name ?? p.name ?? p.productNumber, price: String(p.calculatedPrice?.totalPrice ?? ''), currency }));
  }

  async placeOrder(asset: string, options: OrderOptions = {}): Promise<PlacedOrder> {
    const chain = orderChain(options.chain, this.chain, asset, ASSETS_BY_CHAIN);
    const paymentMethodId = methodIdFor(chain, asset);
    const productId = options.productId ?? this.testProductId ?? (await this.ensureTestProduct());
    const storefrontUrl = await this.salesChannelUrl();

    // A guest, every time: the catalogue's PS-06 is the rule, not the exception.
    const [salutationId, countryId] = await Promise.all([this.firstId('/store-api/salutation'), this.firstId('/store-api/country')]);
    const stamp = Date.now();
    const register = await this.store('POST', '/store-api/account/register', {
      guest: true,
      storefrontUrl,
      salutationId,
      firstName: 'E2E',
      lastName: `Run ${stamp}`,
      email: `e2e-${stamp}@example.invalid`,
      acceptedDataProtection: true,
      billingAddress: { street: 'Testweg 1', zipcode: '10115', city: 'Berlin', countryId },
    });
    const contextToken = register.headers.get('sw-context-token');
    if (!contextToken) throw new Error('Shopware: registration returned no context token');

    await this.store('POST', '/store-api/checkout/cart/line-item', { items: [{ type: 'product', referencedId: productId, quantity: options.quantity ?? 1 }] }, contextToken);
    await this.store('PATCH', '/store-api/context', { paymentMethodId }, contextToken);
    const order = (await this.store('POST', '/store-api/checkout/order', {}, contextToken)).body as { id: string; orderNumber: string; deepLinkCode: string };
    const payment = (await this.store('POST', '/store-api/handle-payment', {
      orderId: order.id,
      finishUrl: `${storefrontUrl}/checkout/finish?orderId=${order.id}`,
      errorUrl: `${storefrontUrl}/account/order/edit/${order.id}`,
    }, contextToken)).body as { redirectUrl?: string };

    // handle-payment answers a relative URL; the returnUrl inside it carries Shopware's payment token.
    const returnUrl = payment.redirectUrl ? new URL(payment.redirectUrl, this.options.baseUrl).searchParams.get('returnUrl') ?? '' : '';
    this.secretOf.set(order.id, { deepLinkCode: order.deepLinkCode, returnUrl, asset });
    return { id: order.id, reference: order.orderNumber, secret: order.deepLinkCode, chain };
  }

  async paymentPage(order: PlacedOrder): Promise<PaymentPageView> {
    const response = await httpFetch(this.pageUrl(order), { redirect: 'manual' });
    if (response.status !== 200) throw new Error(`Shopware: payment page answered ${response.status}`);
    const html = await response.text();
    const page = readPaymentPage(html);
    if (!page) throw new Error(`Shopware: payment page for order ${order.id} did not render the markup contract`);
    return { ...page, asset: page.asset ?? this.secretOf.get(order.id)?.asset ?? 'XRP', statusUrl: this.statusUrl(order), pageUrl: this.pageUrl(order) };
  }

  /**
   * The Store API as a headless front end uses it: `quote` and `check` under
   * the sales channel's access key, the order opened by its deepLinkCode, no
   * session. Plugin 1.8.0 opened `quote` to guests and gave it `page`.
   */
  readonly headless: HeadlessApi = {
    quote: (order) => this.storeApiRaw(`/store-api/ledger-direct/payment/quote/${order.id}`, order),
    status: (order) => this.storeApiRaw(`/store-api/ledger-direct/payment/check/${order.id}`, order),
  };

  private async storeApiRaw(path: string, order: PlacedOrder): Promise<{ status: number; body: string }> {
    const url = new URL(`${this.options.baseUrl}${path}`);
    url.searchParams.set('deepLinkCode', order.secret);
    const returnUrl = this.secretOf.get(order.id)?.returnUrl;
    if (returnUrl) url.searchParams.set('returnUrl', returnUrl);
    const response = await httpFetch(url, { headers: { 'sw-access-key': this.options.accessKey, Accept: 'application/json' } });
    return { status: response.status, body: await response.text() };
  }

  async status(order: PlacedOrder): Promise<StatusPayload> {
    const response = await httpFetch(this.statusUrl(order), { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Shopware: status endpoint answered ${response.status}`);
    return (await response.json()) as StatusPayload;
  }

  async statusResponse(order: PlacedOrder): Promise<{ status: number; body: string }> {
    const response = await httpFetch(this.statusUrl(order), { headers: { Accept: 'application/json' } });
    return { status: response.status, body: await response.text() };
  }

  unknownOrderId(): string {
    return '0123456789abcdef0123456789abcdef';
  }

  async pageResponse(order: PlacedOrder): Promise<{ status: number }> {
    const response = await httpFetch(this.pageUrl(order), { redirect: 'manual' });
    return { status: response.status };
  }

  async refresh(order: PlacedOrder): Promise<void> {
    const url = new URL(`${this.options.baseUrl}/ledger-direct/payment/refresh/${order.id}`);
    url.searchParams.set('deepLinkCode', order.secret);
    await httpFetch(url, { method: 'POST', redirect: 'manual' });
  }

  async close(order: PlacedOrder): Promise<void> {
    const transactionId = await this.transactionId(order.id);
    await this.admin('POST', `/api/_action/order_transaction/${transactionId}/state/cancel`, {});
  }

  /*
   * Refunds, over the plugin's admin routes (`/api/_action/ledger-direct/refund…`), as the
   * user the driver logs in with: a refund names who created it, and the routes refuse a
   * caller that is no user (an integration's key) with 403 `user_required`.
   */

  async receivedPayments(order: PlacedOrder, options: { refresh?: boolean } = {}): Promise<ReceivedPaymentView[]> {
    const path = `${REFUND_ROUTES}/order/${order.id}/payments${options.refresh ? '/refresh' : ''}`;
    const answer = await this.refundRoute(options.refresh ? 'POST' : 'GET', path, undefined, 'listing the received payments');
    if (answer.status !== 200) throw this.unexpected('listing the received payments', answer);
    // A refresh that could not read the ledger answers the list from before; a case must not take that for "nothing arrived".
    if (options.refresh && (answer.body as { sync?: unknown }).sync === 'failed') throw new Error('Shopware: the shop could not read the ledger for the refresh; the list may lack payments');
    const { payments, transactionByHash } = readShopwareReceivedPayments(answer.body);
    this.transactionOf.set(order.id, transactionByHash);
    return payments;
  }

  async refundPreview(order: PlacedOrder, ask: RefundAsk): Promise<RefundPreviewView> {
    const answer = await this.refundRoute('POST', `${REFUND_ROUTES}/refund/preview`, refundAskBody(await this.transactionFor(order, ask.sourceHash), ask), 'previewing the refund');
    if (answer.status !== 200) throw this.unexpected('previewing the refund', answer);
    return readPreview((answer.body as { preview?: unknown }).preview);
  }

  async createRefund(order: PlacedOrder, ask: RefundAsk): Promise<RefundAnswer> {
    const answer = await this.refundRoute('POST', `${REFUND_ROUTES}/refund`, refundAskBody(await this.transactionFor(order, ask.sourceHash), ask), 'creating the refund');
    return this.refundOrRefusal('creating the refund', answer, 201);
  }

  async refundStatus(refundId: string): Promise<{ refund: RefundView; sync: string }> {
    const answer = await this.refundRoute('GET', `${REFUND_ROUTES}/refund/${refundId}`, undefined, 'reading the refund');
    if (answer.status !== 200) throw this.unexpected('reading the refund', answer);
    const sync = (answer.body as { sync?: unknown }).sync;
    if (typeof sync !== 'string') throw new RefundPayloadError('sync', 'a text');
    return { refund: readRefundView(answer.body), sync };
  }

  async cancelRefund(refundId: string): Promise<{ refund: RefundView; outcome: string }> {
    const answer = await this.refundRoute('POST', `${REFUND_ROUTES}/refund/${refundId}/cancel`, {}, 'cancelling the refund');
    if (answer.status !== 200) throw this.unexpected('cancelling the refund', answer);
    const outcome = (answer.body as { outcome?: unknown }).outcome;
    if (typeof outcome !== 'string') throw new RefundPayloadError('outcome', 'a text');
    return { refund: readRefundView(answer.body), outcome };
  }

  async attachRefundHash(refundId: string, hash: string): Promise<RefundAnswer> {
    const answer = await this.refundRoute('POST', `${REFUND_ROUTES}/refund/${refundId}/attach`, { hash }, 'naming the transaction');
    return this.refundOrRefusal('naming the transaction', answer, 200);
  }

  /** The storefront's payment page of the order, read for the notice that stands in for the payment request. */
  async refundNotice(order: PlacedOrder): Promise<'open' | 'executed' | null> {
    const response = await httpFetch(this.pageUrl(order), { redirect: 'manual' });
    return response.status === 200 ? readRefundNotice(await response.text()) : null;
  }

  /** The order transaction a received payment arrived on; the list is read when it is not known yet. */
  private async transactionFor(order: PlacedOrder, sourceHash: string): Promise<string> {
    const known = this.transactionOf.get(order.id)?.get(sourceHash);
    if (known) return known;
    await this.receivedPayments(order);
    const found = this.transactionOf.get(order.id)?.get(sourceHash);
    if (!found) throw new Error(`Shopware: order ${order.reference} has no received payment ${sourceHash}`);
    return found;
  }

  /** The created or executed refund, or the core's reasons for refusing (422 `refund_refused`). */
  private refundOrRefusal(what: string, answer: { status: number; body: unknown }, success: number): RefundAnswer {
    if (answer.status === success) return { refund: readRefundView(answer.body) };
    const body = answer.body as { error?: unknown; notices?: unknown } | null;
    if (answer.status === 422 && body?.error === 'refund_refused') return { refused: readNotices(body.notices) };
    throw this.unexpected(what, answer);
  }

  /**
   * One of the plugin's refund routes. A 404 that is not the route's own answer (those carry
   * `error`) means the plugin has no such route: the case is skipped, not failed.
   */
  private async refundRoute(method: string, path: string, body: unknown, what: string): Promise<{ status: number; body: unknown }> {
    const answer = await this.adminRaw(method, path, body);
    const own = typeof answer.body === 'object' && answer.body !== null && 'error' in answer.body;
    if ((answer.status === 404 || answer.status === 405) && !own) throw new CaseSkipped(`the plugin has no route for ${what} (needs the refund routes)`);
    return answer;
  }

  private unexpected(what: string, answer: { status: number; body: unknown }): Error {
    const body = answer.body as { error?: unknown; field?: unknown } | null;
    const reason = typeof body?.error === 'string' ? `${body.error}${typeof body.field === 'string' ? ` (${body.field})` : ''}` : JSON.stringify(answer.body).slice(0, 300);
    return new Error(`Shopware: ${what} answered ${answer.status}: ${reason}`);
  }

  /** The scheduled task, run once regardless of its schedule — Shopware's cron. */
  async safetyNet(): Promise<unknown> {
    const container = this.options.container ?? 'shopware6_672-shopware-1';
    await run('docker', ['exec', '-u', 'www-data', container, 'bash', '-lc', 'cd /var/www/html && bin/console scheduled-task:register >/dev/null 2>&1; true']);
    const { stdout, stderr } = await run('docker', ['exec', '-u', 'www-data', container, 'bash', '-lc', `cd /var/www/html && bin/console scheduled-task:run-single ${SCHEDULED_TASK} 2>&1`], { maxBuffer: 4 * 1024 * 1024 });
    return { ran: SCHEDULED_TASK, output: (stdout + stderr).trim().split('\n').slice(-3) };
  }

  /**
   * The plugin's table of synced payments, read in the dockware container (root/root is
   * dockware's default): the XRPL or Xahau transaction table by destination tag, the Stellar
   * payment table by memo id. The chain is the one configure() pointed the shop at — an
   * r-address alone does not say whether it is the XRP Ledger's or Xahau's.
   */
  async recordedHashes(destinationAccount: string, paymentIdentifier: string, chain?: string): Promise<string[]> {
    const container = this.options.container ?? 'shopware6_672-shopware-1';
    if (isPlainHttpsUrl(destinationAccount)) {
      // Interledger has no table of payments: what arrived is on the order's own record, the
      // stored intent of the transaction whose incoming payment this is, once it names an amount.
      // The URL is the payment; the identifier (its id) adds nothing to it.
      const field = (name: string): string => `JSON_UNQUOTE(JSON_EXTRACT(custom_fields, '$.ledger_direct.${name}'))`;
      const intents = `SELECT ${field('hash')} FROM order_transaction WHERE ${field('destination_account')} = '${destinationAccount}' AND JSON_TYPE(JSON_EXTRACT(custom_fields, '$.ledger_direct.amount_paid')) = 'OBJECT'`;
      const { stdout } = await run('docker', ['exec', container, 'bash', '-lc', `mysql -h 127.0.0.1 -u root -proot shopware -N -e "${intents}" 2>/dev/null`]);
      return stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '' && l !== 'NULL');
    }
    const xrplForm = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(destinationAccount);
    const stellarForm = /^G[A-Z2-7]{55}$/.test(destinationAccount);
    if (!(xrplForm || stellarForm) || !/^\d+$/.test(paymentIdentifier)) {
      throw new Error('Shopware: recordedHashes() takes an XRPL, Xahau or Stellar receiving account, or an incoming payment\'s URL, and a numeric identifier');
    }
    const sql = stellarForm
      ? `SELECT DISTINCT hash FROM ledger_direct_stellar_payment WHERE destination = '${destinationAccount}' AND memo_id = ${paymentIdentifier}`
      : `SELECT hash FROM ledger_direct_${(chain ?? this.chain).toUpperCase() === 'XAHAU' ? 'xahau' : 'xrpl'}_tx WHERE destination = '${destinationAccount}' AND destination_tag = ${paymentIdentifier}`;
    const { stdout } = await run('docker', ['exec', container, 'bash', '-lc', `mysql -h 127.0.0.1 -u root -proot shopware -N -e "${sql}" 2>/dev/null`]);
    return stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  }

  /**
   * The plugin logs one debug line per actual ledger sync ("LedgerDirect: ledger synced"),
   * in dev.log when APP_ENV=dev. Counting those lines is the observable PS-08 needs; the
   * throttle mark itself lives in the app cache, out of reach. Null when the log is not there
   * (APP_ENV=prod writes no debug lines): "not observable", and PS-08 falls back to timing.
   */
  async nodeRequests(): Promise<number | null> {
    const container = this.options.container ?? 'shopware6_672-shopware-1';
    try {
      const { stdout } = await run('docker', ['exec', container, 'bash', '-lc', 'f=/var/www/html/var/log/dev.log; [ -f "$f" ] || { echo none; exit 0; }; grep -c "LedgerDirect: ledger synced" "$f" || true']);
      const n = Number.parseInt(stdout.trim(), 10);
      return Number.isNaN(n) ? null : n;
    } catch {
      return null;
    }
  }

  /** Registers a customer (not a guest) through the Store API, with the address a guest order uses. */
  async createCustomer(): Promise<{ email: string; password: string }> {
    const storefrontUrl = await this.salesChannelUrl();
    const [salutationId, countryId] = await Promise.all([this.firstId('/store-api/salutation'), this.firstId('/store-api/country')]);
    const email = `e2e-customer-${Date.now()}@example.invalid`;
    const password = randomBytes(18).toString('base64url');
    await this.store('POST', '/store-api/account/register', {
      guest: false,
      storefrontUrl,
      salutationId,
      firstName: 'Ada',
      lastName: 'Agent',
      email,
      password,
      acceptedDataProtection: true,
      billingAddress: { street: 'Testweg 1', zipcode: '10115', city: 'Berlin', countryId },
    });
    return { email, password };
  }

  /** The number of the article placeOrder() buys: LD_E2E_SHOPWARE_TEST_PRODUCT, else the harness's own. */
  async testProductNumber(): Promise<string> {
    await this.ensureTestProduct();
    return this.options.testProductNumber ?? 'LD-E2E-001';
  }

  /** The plugin's version as Shopware's plugin list has it; null when the admin API does not say. */
  async pluginVersion(): Promise<string | null> {
    try {
      const found = (await this.admin('POST', '/api/search/plugin', { filter: [{ type: 'equals', field: 'name', value: 'LedgerDirect' }] })) as { data?: Array<{ version?: string }> };
      return found.data?.[0]?.version ?? null;
    } catch {
      return null;
    }
  }

  /** Evidence for the report and the platform-state checks of the cases. */
  async orderState(order: PlacedOrder): Promise<Record<string, unknown>> {
    const found = (await this.admin('POST', '/api/search/order', {
      ids: [order.id],
      associations: { transactions: { associations: { stateMachineState: {} } } },
    })) as { data: Array<{ orderNumber: string; transactions: Array<{ id: string; stateMachineState: { technicalName: string }; customFields?: Record<string, unknown> }> }> };
    const o = found.data[0];
    const tx = o.transactions[0];
    const state = tx.stateMachineState.technicalName;
    const intent = (tx.customFields?.ledger_direct ?? null) as { hash?: string; amount_paid?: unknown } | null;
    return {
      id_order: order.id,
      reference: o.orderNumber,
      state: { name: state, is_paid: state === 'paid', is_incomplete: state === 'paid_partially', is_awaiting: ['open', 'unconfirmed', 'in_progress'].includes(state), is_refunded: state === 'refunded', is_refunded_partially: state === 'refunded_partially' },
      // One transaction per order; its custom field is the payment record.
      payments: intent?.hash ? [{ transaction_id: intent.hash }] : [],
      total_paid_real: state === 'paid' ? 'paid' : 'open',
      intent,
    };
  }

  // --- helpers ---------------------------------------------------------

  private pageUrl(order: PlacedOrder): string {
    const url = new URL(`${this.options.baseUrl}/ledger-direct/payment/${order.id}`);
    url.searchParams.set('deepLinkCode', order.secret);
    const returnUrl = this.secretOf.get(order.id)?.returnUrl;
    if (returnUrl) url.searchParams.set('returnUrl', returnUrl);
    return url.toString();
  }

  private statusUrl(order: PlacedOrder): string {
    const url = new URL(`${this.options.baseUrl}/ledger-direct/payment/check/${order.id}`);
    url.searchParams.set('deepLinkCode', order.secret);
    const returnUrl = this.secretOf.get(order.id)?.returnUrl;
    if (returnUrl) url.searchParams.set('returnUrl', returnUrl);
    return url.toString();
  }

  private async transactionId(orderId: string): Promise<string> {
    const found = (await this.admin('POST', '/api/search/order-transaction', { filter: [{ type: 'equals', field: 'orderId', value: orderId }] })) as { data: Array<{ id: string }> };
    if (!found.data[0]) throw new Error(`Shopware: order ${orderId} has no transaction`);
    return found.data[0].id;
  }

  private async salesChannelUrl(): Promise<string> {
    return (await this.salesChannelDomain()).url;
  }

  private async salesChannelId(): Promise<string> {
    return (await this.salesChannelDomain()).salesChannelId;
  }

  /**
   * A domain of the sales channel the access key belongs to — the one the harness buys from.
   * Registration insists on a `storefrontUrl` among that channel's domains, so the channel is
   * taken from the Store API context, not guessed from the base URL: a headless channel's
   * domain is `default.headless0`, nowhere near the base URL.
   */
  private async salesChannelDomain(): Promise<{ url: string; salesChannelId: string }> {
    if (this.domain) return this.domain;
    const context = (await this.store('GET', '/store-api/context')).body as { salesChannel?: { id?: string } };
    const salesChannelId = context.salesChannel?.id;
    if (!salesChannelId) throw new Error('Shopware: the Store API context names no sales channel for this access key');
    const found = (await this.admin('POST', '/api/search/sales-channel-domain', { limit: 50, filter: [{ type: 'equals', field: 'salesChannelId', value: salesChannelId }] })) as { data: Array<{ url: string; salesChannelId: string }> };
    const base = new URL(this.options.baseUrl);
    const match = found.data.find((d) => d.url.startsWith(`${base.protocol}//${base.host}`)) ?? found.data[0];
    if (!match) throw new Error('Shopware: no sales channel domain found for the access key\'s sales channel');
    this.domain = { url: match.url, salesChannelId: match.salesChannelId };
    this.storefrontUrl = match.url;
    return this.domain;
  }

  /** A 1.00 EUR article, created once: the catalogue wants small orders, where rounding bites hardest. */
  private async ensureTestProduct(): Promise<string> {
    if (this.testProductId) return this.testProductId;
    const number = this.options.testProductNumber ?? 'LD-E2E-001';
    const existing = (await this.admin('POST', '/api/search/product', { filter: [{ type: 'equals', field: 'productNumber', value: number }] })) as { data: Array<{ id: string }> };
    if (existing.data[0]) return (this.testProductId = existing.data[0].id);
    // An article the shop is supposed to have is not invented under its number.
    if (this.options.testProductNumber) throw new Error(`Shopware: no product ${number} (LD_E2E_SHOPWARE_TEST_PRODUCT) in this shop`);

    const [tax, currency, salesChannel] = await Promise.all([
      this.admin('POST', '/api/search/tax', { filter: [{ type: 'equals', field: 'taxRate', value: 19 }] }) as Promise<{ data: Array<{ id: string }> }>,
      this.admin('POST', '/api/search/currency', { filter: [{ type: 'equals', field: 'isoCode', value: 'EUR' }] }) as Promise<{ data: Array<{ id: string }> }>,
      this.admin('POST', '/api/search/sales-channel', { filter: [{ type: 'equals', field: 'accessKey', value: this.options.accessKey }] }) as Promise<{ data: Array<{ id: string }> }>,
    ]);
    const id = 'e2e00000000000000000000000000001';
    await this.admin('POST', '/api/product', {
      id,
      name: 'LedgerDirect E2E test article',
      productNumber: number,
      stock: 100000,
      active: true,
      taxId: tax.data[0].id,
      price: [{ currencyId: currency.data[0].id, gross: 1.0, net: 0.84, linked: true }],
      visibilities: [{ salesChannelId: salesChannel.data[0].id, visibility: 30 }],
    });
    return (this.testProductId = id);
  }

  private async firstId(path: string): Promise<string> {
    const r = (await this.store('GET', path)).body as { elements?: Array<{ id: string }> } | Array<{ id: string }>;
    const list = Array.isArray(r) ? r : r.elements ?? [];
    if (!list[0]) throw new Error(`Shopware: ${path} returned nothing`);
    return list[0].id;
  }

  private async store(method: string, path: string, body?: unknown, contextToken?: string): Promise<{ body: unknown; headers: Headers }> {
    const headers: Record<string, string> = { 'sw-access-key': this.options.accessKey, Accept: 'application/json', 'Content-Type': 'application/json' };
    if (contextToken) headers['sw-context-token'] = contextToken;
    const response = await httpFetch(`${this.options.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    if (!response.ok) throw new Error(`Shopware store-api ${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
    return { body: text ? JSON.parse(text) : null, headers: response.headers };
  }

  private async admin(method: string, path: string, body?: unknown): Promise<unknown> {
    const answer = await this.adminRaw(method, path, body);
    if (answer.status < 200 || answer.status >= 300) throw new Error(`Shopware admin-api ${method} ${path} answered ${answer.status}: ${answer.text.slice(0, 300)}`);
    return answer.body;
  }

  /** The admin API's answer whatever its status, for a route whose refusals are answers too. */
  private async adminRaw(method: string, path: string, body?: unknown, retry = true): Promise<{ status: number; body: unknown; text: string }> {
    const token = await this.token();
    const response = await httpFetch(`${this.options.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (response.status === 401 && retry) {
      // The access token lives ten minutes; a case that waits longer (PS-10) outlives it.
      this.adminToken = undefined;
      return this.adminRaw(method, path, body, false);
    }
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // An answer that is no JSON (an error page) is kept as its text.
      parsed = null;
    }
    return { status: response.status, body: parsed, text };
  }

  private async token(): Promise<string> {
    if (this.adminToken) return this.adminToken;
    const response = await httpFetch(`${this.options.baseUrl}/api/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'password', client_id: 'administration', scopes: 'write', username: this.options.adminUser ?? 'admin', password: this.options.adminPassword ?? 'shopware' }),
    });
    if (!response.ok) throw new Error(`Shopware admin-api login failed: ${response.status}`);
    const data = (await response.json()) as { access_token: string };
    return (this.adminToken = data.access_token);
  }
}

