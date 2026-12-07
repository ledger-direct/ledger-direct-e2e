import { Wallet } from 'xrpl';
import { decimalUnits, fromDecimalUnits } from '../../src/amounts.js';
import type { Ledger, PaymentRequest, PaymentResult } from '../../src/chains/chain.js';
import { TESTNET_ISSUED } from '../../src/chains/xrpl/assets.js';
import type { Driver, PaymentPageView, PlacedOrder, ReceivedPaymentView, RefundAnswer, RefundAsk, RefundNotice, RefundPreviewView, RefundRecord, RefundView, ShopConfig, StatusPayload } from '../../src/drivers/driver.js';

/**
 * A shop with refunds, in memory: what the Shopware plugin does with the core's refund
 * services, reduced to what the refund cases look at. No network, no key that was ever
 * funded. A case that passes here has its steps in an order a shop can follow; a fault
 * switched on here is a plugin that gets one rule wrong, and the case for that rule has to
 * fail on it.
 *
 * Like the plugin, it never sends: it hands out a payment request and learns of a payment
 * only when it looks at the ledger (a status request, the scheduler).
 *
 * What is on the ledger and what the shop has stored are two lists. This shop looks at the
 * receiving account for an order that still waits (its status, the scheduler) and on a
 * refresh that is not throttled; for an order that is closed or held by a refund, a status
 * request answers from what is stored. That is this model's rule, chosen so that a payment
 * on such an order reaches the list only with a refresh; a plugin may look more often. The
 * scheduler also looks at the receiving account of every order with a refund, and then for
 * payments after the refund, as the core asks of a platform's scheduled task.
 *
 * Its status is the core's (INVARIANTS.md, "Payment status"): schema 2, every key present, and a
 * hold passed first, so a held order is `refund` (`open` or `executed`) whatever arrived.
 */
export type Fault =
  | 'no-booking' | 'books-again' | 'tag-zero' | 'mainnet-request' | 'no-reference' | 'no-hold' | 'paid-after-refund'
  | 'any-amount-executes' | 'no-duplicate-lock' | 'surplus-changes-state' | 'cancelled-executes' | 'scheduler-ignores-refunds'
  | 'no-paid-before' | 'wrong-asset-as-order-refund' | 'no-cap' | 'cancelled-order-not-refundable' | 'no-duplicate-finding'
  | 'partial-shows-full' | 'lists-nothing'
  | 'request-in-token' | 'partial-without-shortfall' | 'refresh-settles' | 'attach-wrong-hash' | 'attach-says-reference'
  | 'refund-to-third'
  // The status of a held order, and its schema.
  | 'hold-as-waiting' | 'hold-swapped' | 'refund-without-sum' | 'hold-without-redirect' | 'hold-after-cancel'
  | 'schema-1-with-refund-key' | 'schema-1-refund-state' | 'schema-2-without-refund'
  // Payments after a refund.
  | 'no-payment-after-refund' | 'after-includes-before' | 'payment-after-refund-twice' | 'scheduler-settles';

/** `ledger` is the ledger the payment is in: one per transaction, in the order they were sent. */
interface Incoming { hash: string; amount: string; asset: string; sender: string; ledger: number }
interface Outgoing { hash: string; to: string; tag?: string; amount: string; asset: string; invoiceId?: string; used: boolean }
/** `payments` is what the shop has stored, `onLedger` what arrived: the first follows the second with a look at the ledger. */
interface Order { id: string; reference: string; secret: string; asset: string; requested: string; tag: string; state: string; payments: Incoming[]; onLedger: Incoming[] }
/** `createdLedger`: the newest ledger when the refund was created; a payment in it is before the refund. */
interface Refund extends RefundRecord { orderId: string; sourceHash: string; assetCode: string; createdLedger: number }

const OPEN = ['open', 'paid_partially'];
const units = (amount: string): bigint => {
  const u = decimalUnits(amount);
  if (u === null) throw new Error(`fake shop: "${amount}" is no decimal`);
  return u;
};
const text = (u: bigint): string => fromDecimalUnits(u < 0n ? 0n : u);

export class RefundShop {
  // Fresh random wallets only — never anything derived from a real seed.
  readonly merchant = Wallet.generate();
  readonly customer = Wallet.generate();
  /** An account that is neither: where a shop with the fault `refund-to-third` sends a refund. */
  readonly third = Wallet.generate().classicAddress;
  readonly faults = new Set<Fault>();
  /** Every payment the merchant's key signed, in order. */
  readonly signedByMerchant: PaymentRequest[] = [];
  /** How often a refund's status was asked for. */
  statusRequests = 0;
  /** So many of the next refreshes answer what was stored before: the shop read the account a moment ago. */
  throttledRefreshes = 0;
  /** How often the list of received payments was asked for with a refresh. */
  refreshes = 0;
  /** How often the list of received payments was asked for at all. */
  lists = 0;
  /** How many refunds were created. */
  created = 0;

  private readonly orders = new Map<string, Order>();
  private readonly refunds = new Map<string, Refund>();
  private readonly outgoing: Outgoing[] = [];
  private seen = 0;
  private counter = 0;
  /** The newest ledger: every transaction closes one. */
  private ledgerIndex = 0;
  private clock = 1_800_000_000;

  readonly shopConfig: ShopConfig = { chain: 'XRPL', destinationAccount: this.merchant.classicAddress, network: 'testnet', assets: ['XRP', 'RLUSD'], quoteExpirySeconds: 300 };

  private hex(length: number): string {
    return (++this.counter).toString(16).toUpperCase().padStart(length, '0');
  }

  ledger(): Ledger {
    return {
      chain: 'XRPL',
      nativeAsset: 'XRP',
      assets: () => [{ code: 'XRP', native: true }, { code: 'RLUSD', native: false, issuer: 'rIssuer' }],
      createFresh: async () => ({ address: this.merchant.classicAddress, seed: this.merchant.seed!, trustlines: {} }),
      addressOf: (seed: string) => this.signer(seed).classicAddress,
      pay: async (request: PaymentRequest): Promise<PaymentResult> => {
        const signer = this.signer(request.seed);
        const hash = this.hex(64);
        const ledger = ++this.ledgerIndex;
        if (signer === this.merchant) {
          this.signedByMerchant.push(request);
          this.outgoing.push({ hash, to: request.to, tag: request.identifier, amount: request.amount, asset: request.asset, invoiceId: request.invoiceId, used: false });
        } else {
          const order = [...this.orders.values()].find((o) => o.tag === request.identifier && request.to === this.merchant.classicAddress);
          order?.onLedger.push({ hash, amount: request.amount, asset: request.asset, sender: this.customer.classicAddress, ledger });
        }
        return { hash, result: 'tesSUCCESS', validated: true, delivered: request.amount, explorer: `https://explorer.invalid/${hash}`, from: signer.classicAddress };
      },
      close: async () => {},
    } as unknown as Ledger;
  }

  /** The two keys of this world. Any other is a mistake in a case or a test, and nothing is paid with it. */
  private signer(seed: string): Wallet {
    if (seed === this.merchant.seed) return this.merchant;
    if (seed === this.customer.seed) return this.customer;
    throw new Error('fake ledger: a seed that is neither the merchant\'s nor the customer\'s');
  }

  /* ---------- what the shop knows ---------- */

  /** A look at the receiving account: what arrived for the order is stored. */
  private sync(order: Order): void {
    order.payments = [...order.onLedger];
  }

  private order(placed: PlacedOrder): Order {
    const order = this.orders.get(placed.id);
    if (!order) throw new Error('fake shop: no such order');
    return order;
  }

  private received(order: Order): bigint {
    return order.payments.filter((p) => p.asset === order.asset).reduce((sum, p) => sum + units(p.amount), 0n);
  }

  private refundsOf(order: Order): Refund[] {
    return [...this.refunds.values()].filter((r) => r.orderId === order.id);
  }

  /** A refund of the order's money that is not cancelled holds the order: an open one, else the newest executed one. */
  private holding(order: Order): Refund | undefined {
    if (this.faults.has('no-hold')) return undefined;
    const held = this.refundsOf(order).filter((r) => r.purpose === 'order_refund' && r.status !== 'cancelled');
    return held.find((r) => r.status === 'awaiting_execution') ?? held[held.length - 1];
  }

  /** The hold as the status is given it (the core's `holdOn()`): `open`, `executed` or none. */
  private holdOn(order: Order): 'open' | 'executed' | undefined {
    const held = this.holding(order);
    if (held !== undefined) return held.status === 'awaiting_execution' ? 'open' : 'executed';
    // A status that still holds the order for a refund that was withdrawn.
    const withdrawn = this.refundsOf(order).some((r) => r.purpose === 'order_refund' && r.status === 'cancelled');
    return this.faults.has('hold-after-cancel') && withdrawn ? 'open' : undefined;
  }

  /**
   * The core's look for payments after a refund (`lookForPaymentsAfter()`), on what is stored:
   * every payment on the order in a ledger after the one a refund of the order's money was created
   * in, in any asset, is a finding `payment_after_refund` on the newest such refund that is not
   * cancelled; once per refund and payment. No time passes here, so every refund is followed up.
   */
  private lookForPaymentsAfter(order: Order): void {
    for (const payment of order.payments) {
      const after = (r: Refund): boolean => (this.faults.has('after-includes-before') ? payment.ledger >= r.createdLedger : payment.ledger > r.createdLedger);
      const carriers = this.refundsOf(order).filter((r) => r.purpose === 'order_refund' && r.status !== 'cancelled' && after(r));
      const carrier = carriers[carriers.length - 1];
      if (carrier === undefined) continue;
      const known = carrier.findings.some((f) => f.code === 'payment_after_refund' && f.hash === payment.hash);
      if (!known || this.faults.has('payment-after-refund-twice')) carrier.findings.push({ code: 'payment_after_refund', hash: payment.hash });
    }
  }

  /**
   * The look at the receiving account for an order that still waits, and what it does to the
   * order. A closed order and one a refund holds are not looked at and not settled.
   */
  private settle(order: Order): void {
    const breaksHold = this.faults.has('paid-after-refund');
    if (!OPEN.includes(order.state)) {
      if (breaksHold && order.state.startsWith('refunded')) {
        this.sync(order);
        if (this.received(order) >= units(order.requested)) order.state = 'paid';
      }
      return;
    }
    if (this.holding(order) && !breaksHold) return;
    this.sync(order);
    if (order.payments.length === 0) return;
    order.state = this.received(order) >= units(order.requested) ? 'paid' : 'paid_partially';
  }

  /** What is claimed of a payment: delivered by executed refunds, asked for by open ones. */
  private claimed(hash: string, purpose?: string): bigint {
    return [...this.refunds.values()]
      .filter((r) => r.sourceHash === hash && r.status !== 'cancelled' && (purpose === undefined || r.purpose === purpose))
      .reduce((sum, r) => sum + units(r.status === 'executed' ? (r.execution?.deliveredAmount ?? r.amount) : r.amount), 0n);
  }

  private limits(order: Order, payment: Incoming): Record<string, string> {
    if (this.faults.has('cancelled-order-not-refundable') && order.state === 'cancelled') return {};
    const refundable = units(payment.amount) - this.claimed(payment.hash);
    if (refundable <= 0n) return {};
    if (payment.asset !== order.asset) {
      return this.faults.has('wrong-asset-as-order-refund') ? { wrong_asset_return: text(refundable), order_refund: text(refundable) } : { wrong_asset_return: text(refundable) };
    }
    const received = this.received(order);
    const requested = units(order.requested);
    const credited = received < requested ? received : requested;
    const forOrder = credited - this.refundsOf(order).filter((r) => r.purpose === 'order_refund' && r.status !== 'cancelled').reduce((s, r) => s + units(r.status === 'executed' ? (r.execution?.deliveredAmount ?? r.amount) : r.amount), 0n);
    const surplus = (received > requested ? received - requested : 0n) - this.refundsOf(order).filter((r) => r.purpose === 'surplus_return' && r.status !== 'cancelled').reduce((s, r) => s + units(r.amount), 0n);
    const limits: Record<string, string> = {};
    const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
    if (min(refundable, forOrder) > 0n) limits.order_refund = text(min(refundable, forOrder));
    if (min(refundable, surplus) > 0n) limits.surplus_return = text(min(refundable, surplus));
    return limits;
  }

  private assess(order: Order, ask: RefundAsk): { notices: RefundNotice[]; amount: string | null; payment?: Incoming } {
    const notices: RefundNotice[] = [];
    const block = (code: string): void => void notices.push({ code, blocks: true, context: {} });
    const payment = order.payments.find((p) => p.hash === ask.sourceHash);
    if (!payment) {
      block('source_not_found');
      return { notices, amount: null };
    }
    const limit = this.limits(order, payment)[ask.purpose];
    if (limit === undefined && !this.faults.has('no-cap')) {
      block(payment.asset !== order.asset || ask.purpose === 'wrong_asset_return' ? 'purpose_not_allowed' : ask.purpose === 'surplus_return' ? 'amount_exceeds_surplus' : 'amount_exceeds_refundable');
      return { notices, amount: null, payment };
    }
    const amount = ask.everything ? (limit ?? '0') : (ask.amount ?? '');
    if (decimalUnits(amount) === null || units(amount) === 0n) block('amount_invalid');
    else if (!this.faults.has('no-cap') && units(amount) > units(limit ?? '0')) block(ask.purpose === 'surplus_return' ? 'amount_exceeds_surplus' : 'amount_exceeds_refundable');
    if (ask.ownWalletConfirmed !== true) block('confirmation_required');
    const before = this.outgoing.find((o) => !o.used && o.to === payment.sender);
    if (before && !this.faults.has('no-paid-before')) notices.push({ code: 'paid_before', blocks: false, context: { hash: before.hash, amount: before.amount } });
    return { notices, amount, payment };
  }

  private view(refund: Refund): RefundView {
    const { orderId: _order, sourceHash: _source, assetCode: _asset, createdLedger: _ledger, ...record } = refund;
    let paymentUri: string | null = null;
    if (refund.status === 'awaiting_execution') {
      const token = this.faults.has('request-in-token') ? [`currency=${TESTNET_ISSUED.RLUSD.currency}`, `issuer=${TESTNET_ISSUED.RLUSD.issuer}`] : [];
      const query = [`to=${refund.destination}`, ...(this.faults.has('tag-zero') ? ['dt=0'] : []), `amount=${refund.amount}`, ...token, ...(this.faults.has('no-reference') ? [] : [`invoiceid=${refund.reference}`]), `network=${this.faults.has('mainnet-request') ? 'MAINNET' : 'TESTNET'}`];
      paymentUri = `https://xrplf.org//send?${query.join('&')}`;
    }
    return { ...structuredClone(record), paymentUri };
  }

  /** The look at the paying account: every outgoing payment not seen yet is held against the refunds. */
  private reconcile(): void {
    for (; this.seen < this.outgoing.length; this.seen++) {
      const sent = this.outgoing[this.seen];
      const refund = [...this.refunds.values()].find((r) => r.reference === sent.invoiceId);
      if (!refund) continue;
      const exact = sent.to === refund.destination && (sent.tag ?? null) === refund.destinationTag && sent.asset === refund.assetCode && units(sent.amount) === units(refund.amount);
      const executes = refund.status === 'awaiting_execution' && (exact || this.faults.has('any-amount-executes'));
      if (executes || (refund.status === 'cancelled' && exact && this.faults.has('cancelled-executes'))) {
        this.execute(refund, sent, 'reference', []);
      } else if (refund.status === 'awaiting_execution') {
        refund.findings.push({ code: 'amount_mismatch', hash: sent.hash });
      } else if (refund.status === 'cancelled') {
        refund.findings.push({ code: 'after_cancel', hash: sent.hash });
      } else if (!this.faults.has('no-duplicate-finding')) {
        refund.findings.push({ code: 'duplicate', hash: sent.hash });
      }
    }
    for (const refund of this.refunds.values()) {
      if (refund.status === 'executed' && (refund.bookedAt === null || this.faults.has('books-again'))) this.book(refund);
    }
  }

  private execute(refund: Refund, sent: Outgoing, matchedBy: string, deviations: string[]): void {
    sent.used = true;
    refund.status = 'executed';
    refund.execution = { hash: sent.hash, deliveredAmount: sent.amount, matchedBy, deviations };
  }

  private book(refund: Refund): void {
    if (this.faults.has('no-booking')) return;
    const order = this.orders.get(refund.orderId) as Order;
    refund.bookedAt = ++this.clock;
    if (refund.purpose !== 'order_refund' && !this.faults.has('surplus-changes-state')) {
      refund.bookingNote = `no state change for ${refund.purpose}`;
      return;
    }
    const requested = units(order.requested);
    const received = this.received(order);
    const credited = received < requested ? received : requested;
    const refunded = this.refundsOf(order).filter((r) => r.purpose === 'order_refund' && r.status === 'executed').reduce((s, r) => s + units(r.execution?.deliveredAmount ?? r.amount), 0n);
    const target = refunded >= credited || this.faults.has('partial-shows-full') || refund.purpose !== 'order_refund' ? 'refunded' : 'refunded_partially';
    if (order.state === target) refund.bookingNote = `already ${target}`;
    else if (['paid', 'paid_partially', 'cancelled'].includes(order.state) || (order.state === 'refunded_partially' && target === 'refunded')) {
      order.state = target;
      refund.bookingNote = target;
    } else refund.bookingNote = `state unchanged, no transition from ${order.state}`;
  }

  /* ---------- the driver the cases see ---------- */

  driver(): Driver {
    const shop = this;
    return {
      name: 'shopware',
      configure: async () => {},
      placeOrder: async (asset: string): Promise<PlacedOrder> => {
        const id = shop.hex(32).toLowerCase();
        const order: Order = { id, reference: `1${shop.counter}`, secret: 'the-code', asset, requested: asset === 'XRP' ? '0.8' : '1.00', tag: String(1000 + shop.counter), state: 'open', payments: [], onLedger: [] };
        shop.orders.set(id, order);
        return { id, reference: order.reference, secret: order.secret };
      },
      paymentPage: async (placed: PlacedOrder): Promise<PaymentPageView> => {
        const order = shop.order(placed);
        if (OPEN.includes(order.state) && shop.holding(order)) throw new Error('Shopware: payment page did not render the markup contract');
        const received = shop.received(order);
        return { state: received === 0n ? 'waiting' : received < units(order.requested) ? 'partial' : 'settled', amountDisplayed: order.requested, asset: order.asset, destinationAccount: shop.merchant.classicAddress, paymentIdentifier: order.tag, statusUrl: 'http://shop.invalid/check' };
      },
      refundNotice: async (placed: PlacedOrder) => {
        const order = shop.order(placed);
        const held = OPEN.includes(order.state) ? shop.holding(order) : undefined;
        return held === undefined ? null : held.status === 'awaiting_execution' ? 'open' : 'executed';
      },
      status: async (placed: PlacedOrder): Promise<StatusPayload> => {
        const order = shop.order(placed);
        shop.settle(order);
        const closed = !OPEN.includes(order.state);
        const hold = shop.holdOn(order);
        const received = shop.received(order);
        const wrong = order.payments.some((p) => p.asset !== order.asset);
        const arrived = received > 0n ? Number(text(received)) : wrong ? Number(order.payments[0].amount) : null;
        // Sent away: a closed order to its page; one a refund holds to the payment page, which shows the notice.
        const away = closed ? 'http://shop.invalid/order' : 'http://shop.invalid/pay';
        let answer: Pick<StatusPayload, 'state' | 'amount_paid' | 'shortfall' | 'redirect'> & { refund: StatusPayload['refund'] };
        if (hold !== undefined && shop.faults.has('hold-as-waiting')) {
          // The answer before core 0.14 (schema 1, below): the quote alone, without a sum, and sent away.
          answer = { state: 'waiting', amount_paid: null, shortfall: null, refund: null, redirect: away };
        } else if (hold !== undefined) {
          // A hold is passed first: whatever arrived, the order is `refund`, and nothing is asked for.
          const swapped = hold === 'open' ? 'executed' : 'open';
          answer = {
            state: 'refund',
            amount_paid: shop.faults.has('refund-without-sum') ? null : arrived,
            shortfall: null,
            refund: shop.faults.has('hold-swapped') ? swapped : hold,
            ...(shop.faults.has('hold-without-redirect') ? {} : { redirect: away }),
          };
        } else {
          const state = received >= units(order.requested) ? 'settled' : received > 0n ? 'partial' : wrong ? 'wrong_asset' : 'waiting';
          answer = {
            state,
            amount_paid: arrived,
            shortfall: state === 'settled' || state === 'waiting' || shop.faults.has('partial-without-shortfall') ? null : Number(text(units(order.requested) - received)),
            refund: null,
            ...(closed ? { redirect: 'http://shop.invalid/order' } : {}),
          };
        }
        // The core's keys in its order, then what the plugin appends.
        const { redirect, refund, ...fields } = answer;
        const before014 = shop.faults.has('hold-as-waiting');
        const schema1 = before014 || shop.faults.has('schema-1-with-refund-key') || shop.faults.has('schema-1-refund-state');
        const keepsKey = !before014 && !shop.faults.has('schema-1-refund-state') && !shop.faults.has('schema-2-without-refund');
        return {
          schema_version: schema1 ? 1 : 2,
          state: fields.state,
          base_asset: order.asset,
          amount_requested: Number(order.requested),
          amount_paid: fields.amount_paid,
          shortfall: fields.shortfall,
          seconds_left: null,
          ...(keepsKey ? { refund } : {}),
          ...(redirect === undefined ? {} : { redirect }),
        };
      },
      close: async (placed: PlacedOrder) => { shop.order(placed).state = 'cancelled'; },
      safetyNet: async () => {
        if (!shop.faults.has('scheduler-ignores-refunds')) {
          shop.reconcile();
          // The receiving account of an order with a refund is read first, then the core looks for payments after it.
          for (const order of shop.orders.values()) {
            if (shop.refundsOf(order).length === 0) continue;
            shop.sync(order);
            if (!shop.faults.has('no-payment-after-refund')) shop.lookForPaymentsAfter(order);
          }
        }
        for (const order of shop.orders.values()) {
          shop.settle(order);
          // A scheduler that settles what it read, also on an order whose money went back.
          if (shop.faults.has('scheduler-settles') && order.state.startsWith('refunded') && shop.received(order) >= units(order.requested)) order.state = 'paid';
        }
        return { ran: 'the scheduler' };
      },
      orderState: async (placed: PlacedOrder) => {
        const { state, payments } = shop.order(placed);
        return { state: { name: state, is_paid: state === 'paid', is_incomplete: state === 'paid_partially', is_awaiting: state === 'open', is_refunded: state === 'refunded', is_refunded_partially: state === 'refunded_partially' }, payments: payments.map((p) => ({ transaction_id: p.hash })), intent: { hash: payments[payments.length - 1]?.hash } };
      },
      receivedPayments: async (placed: PlacedOrder, options: { refresh?: boolean } = {}): Promise<ReceivedPaymentView[]> => {
        const order = shop.order(placed);
        shop.lists++;
        if (shop.faults.has('lists-nothing')) return [];
        if (options.refresh) {
          shop.refreshes++;
          // A throttled refresh is no look at the ledger: it answers what was stored before.
          if (shop.throttledRefreshes > 0) shop.throttledRefreshes--;
          else {
            shop.sync(order);
            shop.settle(order);
            if (shop.faults.has('refresh-settles') && shop.received(order) >= units(order.requested)) order.state = 'paid';
          }
        }
        return [...order.payments].reverse().map((p) => ({
          hash: p.hash, sender: p.sender, amount: p.amount, asset: p.asset, quotedAsset: p.asset === order.asset, limits: shop.limits(order, p),
          refunds: [...shop.refunds.values()].filter((r) => r.sourceHash === p.hash).map((r) => { const { paymentUri: _uri, ...record } = shop.view(r); return record; }),
        }));
      },
      refundPreview: async (placed: PlacedOrder, ask: RefundAsk): Promise<RefundPreviewView> => {
        const { notices, amount, payment } = shop.assess(shop.order(placed), ask);
        return { allowed: !notices.some((n) => n.blocks), notices, amount, destination: payment?.sender ?? null, destinationTag: null };
      },
      createRefund: async (placed: PlacedOrder, ask: RefundAsk): Promise<RefundAnswer> => {
        const order = shop.order(placed);
        const { notices, amount, payment } = shop.assess(order, ask);
        if (notices.some((n) => n.blocks) || !payment || amount === null) return { refused: notices };
        // A shop that names another account than the sender, in the record and in the request alike.
        const destination = shop.faults.has('refund-to-third') ? shop.third : payment.sender;
        const same = [...shop.refunds.values()].some((r) => r.status === 'awaiting_execution' && r.destination === destination && r.assetCode === payment.asset && units(r.amount) === units(amount));
        if (same && !shop.faults.has('no-duplicate-lock')) return { refused: [{ code: 'duplicate_open_refund', blocks: true, context: {} }] };
        const refund: Refund = {
          id: shop.hex(32).toLowerCase(), status: 'awaiting_execution', purpose: ask.purpose, amount, asset: { native: payment.asset === 'XRP', currency: payment.asset, issuer: null },
          destination, destinationTag: null, reference: shop.hex(64), payingAccount: shop.merchant.classicAddress,
          execution: null, bookedAt: null, bookingNote: null, findings: [], orderId: order.id, sourceHash: payment.hash, assetCode: payment.asset,
          createdLedger: shop.ledgerIndex,
        };
        shop.refunds.set(refund.id, refund);
        shop.created++;
        return { refund: shop.view(refund) };
      },
      refundStatus: async (refundId: string) => {
        shop.statusRequests++;
        shop.reconcile();
        return { refund: shop.view(shop.refunds.get(refundId) as Refund), sync: 'synced' };
      },
      cancelRefund: async (refundId: string) => {
        shop.reconcile();
        const refund = shop.refunds.get(refundId) as Refund;
        if (refund.status === 'awaiting_execution') refund.status = 'cancelled';
        return { refund: shop.view(refund), outcome: refund.status === 'cancelled' ? 'cancelled' : 'executed' };
      },
      attachRefundHash: async (refundId: string, hash: string): Promise<RefundAnswer> => {
        const refund = shop.refunds.get(refundId) as Refund;
        const refuse = (code: string): RefundAnswer => ({ refused: [{ code, blocks: true, context: {} }] });
        if (refund.status === 'executed') return refuse('already_executed');
        const sent = shop.outgoing.find((o) => o.hash === hash);
        if (!sent) return refuse('transaction_not_found');
        if (sent.to !== refund.destination || (sent.tag ?? null) !== refund.destinationTag || sent.asset !== refund.assetCode) return refuse('transaction_mismatch');
        const deviations = [...(units(sent.amount) === units(refund.amount) ? [] : ['amount']), ...(refund.status === 'cancelled' ? ['after_cancel'] : [])];
        shop.execute(refund, sent, shop.faults.has('attach-says-reference') ? 'reference' : 'attached', deviations);
        if (shop.faults.has('attach-wrong-hash') && refund.execution) refund.execution.hash = refund.sourceHash;
        shop.book(refund);
        return { refund: shop.view(refund) };
      },
    } as unknown as Driver;
  }
}
