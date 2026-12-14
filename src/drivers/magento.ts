import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Agent, Pool } from 'undici';
import type { AccountFinding, Driver, OrderOptions, PaymentPageView, PlacedOrder, Product, ReceivedPaymentView, RefundAnswer, RefundAsk, RefundPreviewView, RefundView, ShopConfig, StatusPayload } from './driver.js';
import { decimalUnits } from '../amounts.js';
import { httpFetch } from '../http.js';
import { readPaymentPage, readRefundNotice } from './page.js';
import { readNotices, readPreview, readReceivedPayment, readRefundView, refundAskFields, RefundPayloadError } from './refund.js';
import { CaseSkipped } from '../runner/context.js';
import { orderChain } from './chains.js';
import { throttleKeys } from './throttle.js';

export interface MagentoOptions {
  /** How the shop is reached over HTTP from this machine, e.g. https://localhost:8444 */
  baseUrl: string;
  /** The compose folder of the shop (markshust layout: bin/docker-compose wrapper, phpfpm service). */
  composeDir: string;
  /** A running compose project to address by name (`docker compose -p`) instead of the folder. */
  composeProject?: string;
  /** The compose service with PHP and the Magento install (default: phpfpm). */
  service?: string;
  adminUser?: string;
  adminPassword?: string;
  /** SKU of the cheap test article the driver creates on first use. */
  testProductSku?: string;
  /**
   * Accept the dev shop's self-signed certificate on the connections to the shop; default when
   * the host is localhost. Every other connection of the process (testnet RPC, faucets) keeps
   * checking certificates.
   */
  allowSelfSigned?: boolean;
}

/**
 * The connections for the shop's requests: for an HTTPS shop whose self-signed certificate is
 * allowed (by default on localhost), an agent that accepts it on connections to the shop's origin
 * only. A redirect followed to any other origin gets a connection that checks certificates.
 * Otherwise none, and the requests take the process's default.
 */
export function shopDispatcher(baseUrl: string, allowSelfSigned?: boolean): Agent | undefined {
  const url = new URL(baseUrl);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' || !(allowSelfSigned ?? local)) return undefined;
  return new Agent({
    factory: (origin, options) =>
      new URL(String(origin)).origin === url.origin
        ? new Pool(origin, { ...options, connect: { rejectUnauthorized: false } })
        : new Pool(origin, options),
  });
}

/** Magento's method code per chain and asset: one payment method per catalogue asset (module 1.2.0 for Xahau). */
const PAYMENT_METHODS: Record<string, Record<string, string>> = {
  XRPL: { XRP: 'xrp_payment', RLUSD: 'xrpl_rlusd_payment', USDC: 'xrpl_usdc_payment' },
  XAHAU: { XAH: 'xahau_xah_payment' },
};

/** The module's transaction repository per chain, as etc/di.xml names it; Xahau's is a virtual type. */
const TRANSACTION_REPOSITORY: Record<string, string> = {
  XRPL: 'Hardcastle\\LedgerDirect\\Port\\MagentoXrplTransactionRepository',
  XAHAU: 'Hardcastle\\LedgerDirect\\Xahau\\TransactionRepository',
};
const CRON_JOB = 'ledger_direct_settle_pending_orders';
const SYSTEM_LOG = '/var/www/html/var/log/system.log';
const SETTLEMENT_LOG_LINE = 'LedgerDirect: scheduled settlement run';
const REFUND_ROUTES = '/rest/V1/ledger-direct';

/** The counts of the cron's refund phase in its log line, under `refunds`, as Shopware's scheduled task logs them. */
const REFUND_RUN_KEYS = ['accounts', 'incomplete', 'executed', 'findings', 'unreachable', 'booked', 'failed', 'payments_after_refund'] as const;

/**
 * What the cron's log line `LedgerDirect: scheduled settlement run` says (the message, then its
 * context as JSON): whether it synced an account, how many orders it checked and settled, and, from
 * a module whose cron follows up refunds, the counts of that phase as `refunds`. A line without
 * `refunds` gives a summary without it.
 */
export function readSettlementRun(line: string): Record<string, unknown> {
  const json = line.match(/\{.*\}/)?.[0];
  const logged = json ? (JSON.parse(json) as { accounts_synced?: number; checked?: number; settled?: number; refunds?: unknown }) : {};
  const summary: Record<string, unknown> = { synced: (logged.accounts_synced ?? 0) > 0, checked: logged.checked, settled: logged.settled };
  const refunds = logged.refunds;
  if (typeof refunds === 'object' && refunds !== null && !Array.isArray(refunds)) {
    const counts = refunds as Record<string, unknown>;
    summary.refunds = Object.fromEntries(REFUND_RUN_KEYS.filter((key) => typeof counts[key] === 'number').map((key) => [key, counts[key]]));
  }
  return summary;
}

/**
 * Whether Magento shows the order as refunded, from its totals in the order's currency: in full once
 * the credit memos reach what was paid, in part below that. Not from the state: an order with goods
 * still to ship stays `processing` after a full credit memo. An order nobody paid (never invoiced,
 * nothing paid) is refunded in neither way, whatever was booked on it.
 */
export function magentoRefunded(totalPaid: string, totalRefunded: string): { is_refunded: boolean; is_refunded_partially: boolean } {
  const paid = decimalUnits(totalPaid);
  const refunded = decimalUnits(totalRefunded);
  if (paid === null || refunded === null) throw new Error(`Magento: order totals that are no decimals (paid "${totalPaid}", refunded "${totalRefunded}")`);
  return { is_refunded: paid > 0n && refunded >= paid, is_refunded_partially: refunded > 0n && refunded < paid };
}

/**
 * The module's list of what an order received (`GET /V1/ledger-direct/orders/:orderId/payments`): an
 * order has one payment record, so its payments are at the top, each read as Shopware's are.
 */
export function readMagentoReceivedPayments(raw: unknown): ReceivedPaymentView[] {
  const answer = raw as { refundsUnreadable?: unknown; payments?: unknown } | null;
  if (answer?.refundsUnreadable === true) throw new Error('Magento: the shop could not read its refund table for this order');
  if (!Array.isArray(answer?.payments)) throw new RefundPayloadError('payments', 'a list');
  return answer.payments.map((row, p) => readReceivedPayment(row, `payments[${p}]`));
}

/** The body of the preview and the create route: the order's entity id as text, and what was asked (refundAskFields). */
export function magentoRefundBody(orderId: string, ask: RefundAsk): Record<string, string | boolean> {
  return { orderId, ...refundAskFields(ask) };
}

/** A refund route's answer: its status and its body, null for one that is no JSON. */
interface RouteAnswer { status: number; body: unknown }

/** The word of a refund route's error (`parameters.error`); undefined for an answer that is not one of the routes' own. */
function errorWord(answer: RouteAnswer): string | undefined {
  const word = (answer.body as { parameters?: { error?: unknown } } | null)?.parameters?.error;
  return typeof word === 'string' ? word : undefined;
}

function unexpected(what: string, answer: RouteAnswer): Error {
  const word = errorWord(answer);
  const field = (answer.body as { parameters?: { field?: unknown } } | null)?.parameters?.field;
  const reason = word === undefined ? JSON.stringify(answer.body).slice(0, 300) : `${word}${typeof field === 'string' ? ` (${field})` : ''}`;
  return new Error(`Magento: ${what} answered ${answer.status}: ${reason}`);
}

/** Bootstraps Magento in a PHP script fed to the container; $argv[1..] are the arguments. */
const BOOTSTRAP = `<?php
require '/var/www/html/app/bootstrap.php';
$om = \\Magento\\Framework\\App\\Bootstrap::create(BP, $_SERVER)->getObjectManager();
`;

/**
 * The store configuration a ShopConfig means in Magento: the chain's group holds its testnet
 * switch and account (`ledger_direct` for the XRP Ledger, `ledger_direct_<chain>` for every
 * other), the quote validity is global, and each payment method of the chain is on exactly when
 * its asset is asked for. The other chains' methods are not touched.
 */
export function magentoSettings(config: ShopConfig): { chain: string; settings: Record<string, string | number> } {
  const chain = (config.chain || 'XRPL').toUpperCase();
  const methods = PAYMENT_METHODS[chain];
  if (!methods) throw new Error(`Magento: no payment methods on ${chain}`);
  const group = chain === 'XRPL' ? 'payment/ledger_direct' : `payment/ledger_direct_${chain.toLowerCase()}`;
  const settings: Record<string, string | number> = {
    [`${group}/use_testnet`]: 1,
    [`${group}/${chain.toLowerCase()}_testnet_account`]: config.destinationAccount,
    'payment/ledger_direct/quote_expiry': config.quoteExpirySeconds,
  };
  for (const [asset, method] of Object.entries(methods)) {
    settings[`payment/${method}/active`] = config.assets.includes(asset) ? 1 : 0;
  }
  return { chain, settings };
}

/**
 * Magento 2. Orders go through the REST API the way a headless storefront
 * places them — guest cart, item, addresses and shipping, payment method —
 * so the checkout is real and no browser is involved. Configuration, the
 * cron job and the throttle mark have no REST face and run as PHP inside the
 * container; order state and cancelling use the admin REST API.
 */
export class MagentoDriver implements Driver {
  readonly name = 'magento' as const;
  /** Magento cancels no invoiced order: close() answers false for a paid one. */
  readonly cancelsPaidOrders = false;

  private adminToken?: string;
  private account?: string;
  /** The chain configure() last pointed the shop at; XRPL until then. */
  private chain = 'XRPL';
  private currency?: string;
  private testProductSku?: string;
  private readonly assetOf = new Map<string, string>();
  private readonly dispatcher: Agent | undefined;

  constructor(private readonly options: MagentoOptions) {
    this.dispatcher = shopDispatcher(options.baseUrl, options.allowSelfSigned);
  }

  /**
   * `httpFetch` over the shop's connections. They accept the dev shop's certificate on the shop's
   * origin only; any other URL, directly or by redirect, has its certificate checked.
   */
  shopFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    return httpFetch(input, this.dispatcher ? { ...init, dispatcher: this.dispatcher } : init);
  }

  /**
   * The chain's group holds its testnet switch and accounts (`ledger_direct` for the XRP Ledger,
   * `ledger_direct_<chain>` for every other); the quote validity is global. Every payment method
   * of the chain is switched on or off by the assets asked for; the other chains' methods are
   * left as they are.
   */
  async configure(config: ShopConfig): Promise<void> {
    const { chain, settings } = magentoSettings(config);
    await this.php(`${BOOTSTRAP}
$om->get(\\Magento\\Framework\\App\\State::class)->setAreaCode('adminhtml');
$writer = $om->get(\\Magento\\Framework\\App\\Config\\Storage\\WriterInterface::class);
foreach (json_decode($argv[1], true, 512, JSON_THROW_ON_ERROR) as $path => $value) {
  $writer->save($path, $value);
}
$om->get(\\Magento\\Framework\\App\\Cache\\TypeListInterface::class)->cleanType('config');
echo json_encode(['ok' => true]), "\\n";`, JSON.stringify(settings));
    this.chain = chain;
    this.account = config.destinationAccount;
    await this.ensureTestProduct();
  }

  async findProducts(query: string): Promise<Product[]> {
    const url = new URL(`${this.options.baseUrl}/rest/V1/products`);
    url.searchParams.set('searchCriteria[filterGroups][0][filters][0][field]', 'name');
    url.searchParams.set('searchCriteria[filterGroups][0][filters][0][value]', `%${query}%`);
    url.searchParams.set('searchCriteria[filterGroups][0][filters][0][conditionType]', 'like');
    url.searchParams.set('searchCriteria[filterGroups][1][filters][0][field]', 'type_id');
    url.searchParams.set('searchCriteria[filterGroups][1][filters][0][value]', 'simple');
    url.searchParams.set('searchCriteria[pageSize]', '10');
    url.searchParams.set('fields', 'items[sku,name,price]');
    const r = (await this.admin('GET', url.pathname + url.search)) as { items: Array<{ sku: string; name: string; price: number }> | null };
    const currency = await this.storeCurrency();
    // The SKU is what the cart takes, so it is the id here.
    return (r.items ?? []).map((p) => ({ id: p.sku, number: p.sku, name: p.name, price: String(p.price), currency }));
  }

  /**
   * A guest's cart with the article, addresses and the cheapest shipping method: what the
   * checkout has when it lists the payment methods. A guest, every time: the catalogue's PS-06
   * is the rule, not the exception.
   */
  private async guestCartWithShipping(sku: string, quantity: number): Promise<{ cartId: string; address: Record<string, unknown> & { email: string } }> {
    const cartId = (await this.rest('POST', '/rest/V1/guest-carts')) as string;
    await this.rest('POST', `/rest/V1/guest-carts/${cartId}/items`, { cartItem: { sku, qty: quantity, quote_id: cartId } });
    const stamp = Date.now();
    const address = { firstname: 'E2E', lastname: `Run ${stamp}`, street: ['Testweg 1'], city: 'Berlin', postcode: '10115', country_id: 'DE', telephone: '000', email: `e2e-${stamp}@example.invalid` };
    const methods = (await this.rest('POST', `/rest/V1/guest-carts/${cartId}/estimate-shipping-methods`, { address: { country_id: address.country_id, postcode: address.postcode } })) as Array<{ carrier_code: string; method_code: string; amount: number; available: boolean }>;
    const shipping = methods.filter((m) => m.available).sort((a, b) => a.amount - b.amount)[0];
    if (!shipping) throw new Error('Magento: no shipping method available for the test address');
    await this.rest('POST', `/rest/V1/guest-carts/${cartId}/shipping-information`, {
      addressInformation: { shipping_address: address, billing_address: address, shipping_carrier_code: shipping.carrier_code, shipping_method_code: shipping.method_code },
    });
    return { cartId, address };
  }

  /**
   * The payment methods a guest's checkout offers for a cart of the test article (the module's
   * payment_method_is_active observer, plugin with core 0.12), as the configured chain's assets.
   */
  async offeredAssets(): Promise<string[]> {
    const { cartId } = await this.guestCartWithShipping(this.testProductSku ?? (await this.ensureTestProduct()), 1);
    const listed = (await this.rest('GET', `/rest/V1/guest-carts/${cartId}/payment-methods`)) as Array<{ code: string }>;
    const codes = new Set(listed.map((m) => m.code));
    return Object.entries(PAYMENT_METHODS[this.chain] ?? {}).filter(([, code]) => codes.has(code)).map(([asset]) => asset);
  }

  /** What the configuration says about the chain's saved receiving account, as the core's findings. */
  async accountFindings(chain: string): Promise<AccountFinding[]> {
    const r = (await this.php(`${BOOTSTRAP}
$chains = $om->get('Hardcastle\\LedgerDirect\\Model\\ChainServices');
if (!method_exists($chains, 'accountCheck')) { echo json_encode(['missing' => true]), "\\n"; return; }
$config = $om->get('Hardcastle\\LedgerDirect\\Port\\MagentoConfigProvider');
$chain = $argv[1];
$assets = [];
foreach (\\Hardcastle\\LedgerDirect\\Core\\ChainCatalog::chain($chain)->assets as $asset) {
  if ($config->isAssetEnabled($chain, $asset->code)) { $assets[] = $asset->code; }
}
$assessment = $chains->accountCheck($chain)->assess($config->getDestinationAccount($chain), $config->getNetwork($chain), $assets);
echo json_encode(['findings' => array_map(static fn ($f) => ['code' => $f->code, 'asset' => $f->asset, 'blocksOffer' => $f->blocksOffer], $assessment->findings)]), "\\n";`, chain.toUpperCase())) as { findings?: AccountFinding[] };
    if (!r.findings) throw new CaseSkipped('the module has no receiving-account check (needs core 0.12)');
    return r.findings;
  }

  async placeOrder(asset: string, options: OrderOptions = {}): Promise<PlacedOrder> {
    const chain = orderChain(options.chain, this.chain, asset, Object.fromEntries(Object.entries(PAYMENT_METHODS).map(([c, m]) => [c, Object.keys(m)])));
    const method = PAYMENT_METHODS[chain][asset];
    const sku = options.productId ?? this.testProductSku ?? (await this.ensureTestProduct());

    const { cartId, address } = await this.guestCartWithShipping(sku, options.quantity ?? 1);
    const orderId = String(await this.rest('POST', `/rest/V1/guest-carts/${cartId}/payment-information`, { email: address.email, paymentMethod: { method } }));

    // The per-order key Magento generates for guest access to an order.
    const order = (await this.admin('GET', `/rest/V1/orders/${orderId}?fields=increment_id,protect_code`)) as { increment_id: string; protect_code: string };
    this.assetOf.set(orderId, asset);
    return { id: orderId, reference: order.increment_id, secret: order.protect_code, chain };
  }

  async paymentPage(order: PlacedOrder): Promise<PaymentPageView> {
    const response = await this.shopFetch(this.pageUrl(order), { redirect: 'manual' });
    if (response.status !== 200) throw new Error(`Magento: payment page answered ${response.status}`);
    const html = await response.text();
    const page = readPaymentPage(html);
    if (!page) throw new Error(`Magento: payment page for order ${order.id} did not render the markup contract`);
    return { ...page, asset: page.asset ?? this.assetOf.get(order.id) ?? 'XRP', statusUrl: this.statusUrl(order), pageUrl: this.pageUrl(order) };
  }

  async status(order: PlacedOrder): Promise<StatusPayload> {
    const response = await this.shopFetch(this.statusUrl(order), { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Magento: status endpoint answered ${response.status}`);
    return (await response.json()) as StatusPayload;
  }

  async statusResponse(order: PlacedOrder): Promise<{ status: number; body: string }> {
    const response = await this.shopFetch(this.statusUrl(order), { headers: { Accept: 'application/json' } });
    return { status: response.status, body: await response.text() };
  }

  unknownOrderId(): string {
    return '999999999';
  }

  async pageResponse(order: PlacedOrder): Promise<{ status: number }> {
    const response = await this.shopFetch(this.pageUrl(order), { redirect: 'manual' });
    return { status: response.status };
  }

  /**
   * The "get an updated amount" form of the expired block: a POST with the form key
   * Magento rendered, from the session that rendered it — so the page's cookies travel along.
   */
  async refresh(order: PlacedOrder): Promise<void> {
    const page = await this.shopFetch(this.pageUrl(order), { redirect: 'manual' });
    const html = await page.text();
    const formKey = html.match(/name="form_key" value="([^"]+)"/)?.[1];
    if (!formKey) throw new Error(`Magento: the payment page for order ${order.id} shows no form key`);
    const cookies = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const response = await this.shopFetch(`${this.options.baseUrl}/ledger-direct/payment/refresh`, {
      method: 'POST',
      headers: cookies ? { Cookie: cookies } : {},
      body: new URLSearchParams({ form_key: formKey, id: order.id, key: order.secret }),
      redirect: 'manual',
    });
    // Magento answers the form with a redirect back to the payment page; anything else is a refusal.
    if (response.status < 300 || response.status >= 400) {
      throw new Error(`Magento: refresh answered ${response.status}: ${(await response.text()).replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  }

  async close(order: PlacedOrder): Promise<void> {
    const ok = await this.admin('POST', `/rest/V1/orders/${order.id}/cancel`);
    if (ok !== true) throw new Error(`Magento: cancel of order ${order.id} answered ${JSON.stringify(ok)}`);
  }

  /*
   * Refunds, over the module's REST routes under /V1/ledger-direct/ with the admin token the driver
   * logs in with: a refund names who created it, and the routes refuse a caller that is no admin user
   * (an integration's token) with 403 `user_required`. Magento answers every success with 200 and an
   * error as `{message, parameters}`, its word in `parameters.error`; the methods give the cases the
   * meanings the Shopware driver gives them.
   */

  async receivedPayments(order: PlacedOrder, options: { refresh?: boolean } = {}): Promise<ReceivedPaymentView[]> {
    const what = 'listing the received payments';
    const answer = await this.refundRoute(options.refresh ? 'POST' : 'GET', `${REFUND_ROUTES}/orders/${order.id}/payments${options.refresh ? '/refresh' : ''}`, undefined, what);
    if (answer.status !== 200) throw unexpected(what, answer);
    // A refresh that could not read the ledger answers the list from before; a case must not take that for "nothing arrived".
    if (options.refresh && (answer.body as { sync?: unknown } | null)?.sync === 'failed') throw new Error('Magento: the shop could not read the ledger for the refresh; the list may lack payments');
    return readMagentoReceivedPayments(answer.body);
  }

  async refundPreview(order: PlacedOrder, ask: RefundAsk): Promise<RefundPreviewView> {
    const what = 'previewing the refund';
    const answer = await this.refundRoute('POST', `${REFUND_ROUTES}/refunds/preview`, magentoRefundBody(order.id, ask), what);
    if (answer.status !== 200) throw unexpected(what, answer);
    return readPreview((answer.body as { preview?: unknown } | null)?.preview);
  }

  async createRefund(order: PlacedOrder, ask: RefundAsk): Promise<RefundAnswer> {
    const what = 'creating the refund';
    return this.refundOrRefusal(what, await this.refundRoute('POST', `${REFUND_ROUTES}/refunds`, magentoRefundBody(order.id, ask), what));
  }

  async refundStatus(refundId: string): Promise<{ refund: RefundView; sync: string }> {
    const what = 'reading the refund';
    const answer = await this.refundRoute('GET', `${REFUND_ROUTES}/refunds/${refundId}`, undefined, what);
    if (answer.status !== 200) throw unexpected(what, answer);
    const sync = (answer.body as { sync?: unknown } | null)?.sync;
    if (typeof sync !== 'string') throw new RefundPayloadError('sync', 'a text');
    return { refund: readRefundView(answer.body), sync };
  }

  async cancelRefund(refundId: string): Promise<{ refund: RefundView; outcome: string }> {
    const what = 'cancelling the refund';
    const answer = await this.refundRoute('POST', `${REFUND_ROUTES}/refunds/${refundId}/cancel`, undefined, what);
    if (answer.status !== 200) throw unexpected(what, answer);
    const outcome = (answer.body as { outcome?: unknown } | null)?.outcome;
    if (typeof outcome !== 'string') throw new RefundPayloadError('outcome', 'a text');
    return { refund: readRefundView(answer.body), outcome };
  }

  async attachRefundHash(refundId: string, hash: string): Promise<RefundAnswer> {
    const what = 'naming the transaction';
    return this.refundOrRefusal(what, await this.refundRoute('POST', `${REFUND_ROUTES}/refunds/${refundId}/attach`, { hash }, what));
  }

  /** The order's payment page, read for the notice that stands in for the payment request while a refund holds the order. */
  async refundNotice(order: PlacedOrder): Promise<'open' | 'executed' | null> {
    const response = await this.shopFetch(this.pageUrl(order), { redirect: 'manual' });
    return response.status === 200 ? readRefundNotice(await response.text()) : null;
  }

  /** The refund the route answered with (200), or the core's reasons for refusing it (422 `refund_refused`). */
  private refundOrRefusal(what: string, answer: RouteAnswer): RefundAnswer {
    if (answer.status === 200) return { refund: readRefundView(answer.body) };
    if (answer.status === 422 && errorWord(answer) === 'refund_refused') {
      return { refused: readNotices((answer.body as { parameters: { notices?: unknown } }).parameters.notices, 'parameters.notices') };
    }
    throw unexpected(what, answer);
  }

  /**
   * One of the module's refund routes, whatever it answers. A 404 that is not the route's own (those
   * name their word) is Magento's "no such route": the module has no refunds, and the case is skipped.
   */
  private async refundRoute(method: string, path: string, body: unknown, what: string): Promise<RouteAnswer> {
    const answer = await this.raw(method, path, body, await this.token());
    if (answer.status === 404 && errorWord(answer) === undefined) throw new CaseSkipped(`the module has no route for ${what} (needs the refund routes)`);
    return { status: answer.status, body: answer.body };
  }

  /**
   * The cron job, run once regardless of its schedule. What it did is read back from the line it
   * logs (readSettlementRun: accounts synced, orders checked and settled, refunds followed up);
   * absent when the log has none.
   */
  async safetyNet(): Promise<unknown> {
    const before = await this.settlementLogLines();
    await this.php(`${BOOTSTRAP}
$om->get(\\Magento\\Framework\\App\\State::class)->setAreaCode('crontab');
$om->get(\\Hardcastle\\LedgerDirect\\Cron\\SettlePendingOrders::class)->execute();
echo json_encode(['ran' => '${CRON_JOB}']), "\\n";`);
    const after = await this.settlementLogLines();
    return after.count > before.count && after.last ? { ran: CRON_JOB, ...readSettlementRun(after.last) } : { ran: CRON_JOB };
  }

  /**
   * The core's throttle mark in Magento's cache, holding the time of the last sync of
   * the receiving account: it changes exactly when a sync ran. Null before configure().
   */
  async nodeRequests(): Promise<number | null> {
    if (!this.account) return null;
    const r = (await this.php(`${BOOTSTRAP}
$om->get(\\Magento\\Framework\\App\\State::class)->setAreaCode('frontend');
$cache = $om->get(\\Hardcastle\\LedgerDirect\\Model\\Cache\\RateCache::class);
$value = null;
foreach (json_decode($argv[1], true, 512, JSON_THROW_ON_ERROR) as $key) {
  $value ??= $cache->get($key);
}
echo json_encode(['value' => $value]), "\\n";`, JSON.stringify(throttleKeys(this.chain, 'testnet', this.account)))) as { value: number | string | null };
    return r.value === null ? 0 : Number.parseInt(String(r.value), 10);
  }

  /**
   * Evidence for the report and the platform-state checks of the cases. Refunded in full or in part
   * is read from the order's totals (magentoRefunded), which PHP hands over as text.
   */
  async orderState(order: PlacedOrder): Promise<Record<string, unknown>> {
    const raw = (await this.php(`${BOOTSTRAP}
$om->get(\\Magento\\Framework\\App\\State::class)->setAreaCode('frontend');
$order = $om->get(\\Magento\\Sales\\Api\\OrderRepositoryInterface::class)->get((int) $argv[1]);
$payment = $order->getPayment();
$raw = $payment->getAdditionalData();
$intent = $raw ? (json_decode($raw, true)['xrpl'] ?? null) : null;
// The settling hash is the invoice's transaction id; a partial or wrong-asset hit is noted on the payment.
$payments = [];
foreach ($order->getInvoiceCollection() as $invoice) {
  if ($invoice->getTransactionId()) { $payments[] = ['transaction_id' => $invoice->getTransactionId(), 'invoice' => $invoice->getIncrementId()]; }
}
echo json_encode([
  'id_order' => (int) $order->getEntityId(),
  'reference' => $order->getIncrementId(),
  'state' => ['name' => $order->getStatus(), 'is_paid' => $order->getState() === 'processing', 'is_incomplete' => $order->getStatus() === 'ledger_direct_payment_incomplete', 'is_awaiting' => $order->getState() === 'pending_payment', 'is_cancelled' => $order->getState() === \\Magento\\Sales\\Model\\Order::STATE_CANCELED],
  'payments' => $payments,
  'last_trans_id' => $payment->getLastTransId(),
  'total_paid_real' => (float) $order->getTotalPaid(),
  'totals' => ['paid' => sprintf('%.4F', (float) $order->getTotalPaid()), 'refunded' => sprintf('%.4F', (float) $order->getTotalRefunded())],
  'intent' => $intent,
]), "\\n";`, order.id)) as Record<string, unknown> & { state: Record<string, unknown>; totals: { paid: string; refunded: string } };
    return { ...raw, state: { ...raw.state, ...magentoRefunded(raw.totals.paid, raw.totals.refunded) } };
  }

  // --- helpers ---------------------------------------------------------

  private pageUrl(order: PlacedOrder): string {
    return `${this.options.baseUrl}/ledger-direct/payment/index?id=${order.id}&key=${encodeURIComponent(order.secret)}`;
  }

  private statusUrl(order: PlacedOrder): string {
    return `${this.options.baseUrl}/ledger-direct/payment/status?id=${order.id}&key=${encodeURIComponent(order.secret)}`;
  }

  private async storeCurrency(): Promise<string> {
    if (this.currency) return this.currency;
    const configs = (await this.admin('GET', '/rest/V1/store/storeConfigs')) as Array<{ default_display_currency_code: string }>;
    return (this.currency = configs[0]?.default_display_currency_code ?? 'USD');
  }

  /** A 1.00 article, created once: the catalogue wants small orders, where rounding bites hardest. */
  private async ensureTestProduct(): Promise<string> {
    if (this.testProductSku) return this.testProductSku;
    const sku = this.options.testProductSku ?? 'LD-E2E-001';
    const existing = await this.shopFetch(`${this.options.baseUrl}/rest/V1/products/${encodeURIComponent(sku)}`, { headers: { Authorization: `Bearer ${await this.token()}` } });
    if (existing.status !== 200) {
      await this.admin('POST', '/rest/V1/products', {
        product: {
          sku,
          name: 'LedgerDirect E2E test article',
          price: 1,
          type_id: 'simple',
          attribute_set_id: 4,
          status: 1,
          visibility: 4,
          weight: 0.1,
          extension_attributes: { website_ids: [1], stock_item: { qty: 100000, is_in_stock: true, manage_stock: true } },
        },
      });
      // Dev stacks index "by schedule" with no cron running: without this the article is "not available".
      await this.exec(['bin/magento', 'indexer:reindex', 'inventory', 'cataloginventory_stock', 'catalog_product_price', 'catalogsearch_fulltext']);
    }
    return (this.testProductSku = sku);
  }

  private async settlementLogLines(): Promise<{ count: number; last?: string }> {
    const out = await this.exec(['sh', '-c', `grep -F "${SETTLEMENT_LOG_LINE}" ${SYSTEM_LOG} 2>/dev/null | wc -l; grep -F "${SETTLEMENT_LOG_LINE}" ${SYSTEM_LOG} 2>/dev/null | tail -1`]);
    const [count, ...rest] = out.trim().split('\n');
    return { count: Number.parseInt(count ?? '0', 10) || 0, last: rest.join('\n') || undefined };
  }

  async recordedHashes(destinationAccount: string, paymentIdentifier: string, chain?: string): Promise<string[]> {
    const resolved = (chain ?? this.chain).toUpperCase();
    const repository = TRANSACTION_REPOSITORY[resolved];
    if (!repository) throw new Error(`Magento: no transaction repository on ${resolved}`);
    const answer = (await this.php(`${BOOTSTRAP}
$transactions = $om->get('${repository}')->findTransactions($argv[1], (int) $argv[2]);
echo json_encode(['hashes' => array_map(static fn ($t) => $t->hash, $transactions)]), "\\n";`, destinationAccount, paymentIdentifier)) as { hashes?: string[] };
    return answer.hashes ?? [];
  }

  /** Runs a PHP script inside the shop container; the script prints one JSON line. */
  private async php(script: string, ...args: string[]): Promise<unknown> {
    const stdout = await this.exec(['php', '--', ...args], script);
    const line = stdout.trim().split('\n').reverse().find((l) => l.startsWith('{'));
    if (!line) throw new Error(`Magento: the container printed no JSON: ${stdout.trim().slice(-300)}`);
    return JSON.parse(line) as unknown;
  }

  private exec(command: string[], stdin?: string): Promise<string> {
    // The markshust template wraps compose files in bin/docker-compose; a plain stack has docker compose.
    const wrapper = join(this.options.composeDir, 'bin', 'docker-compose');
    const [bin, prefix] = this.options.composeProject
      ? ['docker', ['compose', '-p', this.options.composeProject]]
      : existsSync(wrapper) ? [wrapper, []] : ['docker', ['compose']];
    const argv = [...prefix, 'exec', '-T', this.options.service ?? 'phpfpm', ...command];
    return new Promise<string>((resolve, reject) => {
      const child = spawn(bin, argv, { cwd: this.options.composeDir });
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`Magento: container command exited ${code}: ${(err || out).trim().split('\n').slice(-3).join(' | ')}`));
      });
      child.stdin.end(stdin ?? '');
    });
  }

  private async rest(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.request(method, path, body);
  }

  private async admin(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.request(method, path, body, await this.token());
  }

  private async request(method: string, path: string, body?: unknown, token?: string): Promise<unknown> {
    const answer = await this.raw(method, path, body, token);
    if (answer.status < 200 || answer.status >= 300) throw new Error(`Magento REST ${method} ${path} answered ${answer.status}: ${answer.text.slice(0, 300)}`);
    return answer.text ? JSON.parse(answer.text) : null;
  }

  /** A REST answer whatever its status, for the refund routes, whose refusals are answers too; a body that is no JSON reads as null. */
  private async raw(method: string, path: string, body: unknown, token?: string): Promise<RouteAnswer & { text: string }> {
    const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await this.shopFetch(`${this.options.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // An error page, kept as its text.
    }
    return { status: response.status, body: parsed, text };
  }

  private async token(): Promise<string> {
    if (this.adminToken) return this.adminToken;
    const response = await this.shopFetch(`${this.options.baseUrl}/rest/V1/integration/admin/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: this.options.adminUser ?? 'john.smith', password: this.options.adminPassword ?? 'password123' }),
    });
    if (!response.ok) throw new Error(`Magento admin login failed: ${response.status}`);
    return (this.adminToken = (await response.json()) as string);
  }
}

