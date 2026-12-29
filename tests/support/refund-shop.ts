import { Wallet } from 'xrpl';
import { decimalUnits, fromDecimalUnits } from '../../src/amounts.js';
import type { AccountSetResult, Balances, Ledger, PaymentRequest, PaymentResult, SweepResult } from '../../src/chains/chain.js';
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
 *
 * The ledger knows, besides the two keys, the accounts a case makes for itself (createFresh after
 * the run's receiving account): their trust lines, their balances, `RequireDest`. Such an account
 * opens with the reserve and a little for fees, as the treasury opens one on Xahau; a case that pays
 * from it has the treasury send what it pays (OPENING).
 * The shop asks it about the destination, as the core's preview does: a sender that requires a tag
 * or a payment with a source tag is not paid back without one, an account the ledger does not know
 * gets no refund below the reserve, and a token goes back only to an account with the trust line.
 *
 * A destination is the sender or an address somebody typed in (`stated`), with a tag typed twice
 * or none (core INVARIANTS.md, "Refund", the destination and its tag): no tag needs the merchant's
 * confirmation, a typed sender's address meets the sender's rule, and a tag goes only with an
 * address typed in. Of a payment that carries a refund's reference the tag is held against the
 * refund before the amount, as the core's matcher does. On Xahau (`new RefundShop('XAHAU')`) the
 * native asset is XAH and a refund's request names the network XAHAUTESTNET.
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
  | 'no-payment-after-refund' | 'after-includes-before' | 'payment-after-refund-twice' | 'scheduler-settles' | 'task-does-not-sync'
  // What the status says once the merchant refreshed the list of received payments.
  | 'refresh-drops-hold' | 'sum-gone-after-refresh' | 'net-amount-paid'
  // The cancelled order of RF-18: close() leaves it as it was; a refresh shows it paid although it stays cancelled.
  | 'close-does-not-cancel' | 'refresh-pays-cancelled'
  // The sender: its account and its payment, as the preview reads them (RF-05, RF-06, RF-10).
  | 'sender-misread' | 'quotes-native' | 'trustline-not-checked' | 'trustline-without-asset' | 'preview-creates'
  | 'require-dest-not-checked' | 'confirmation-overrides-sender' | 'wrong-shared-reason' | 'source-tag-not-checked' | 'source-tag-hidden' | 'source-tag-filled-in'
  // Xahau (RF-09).
  | 'xahau-request-on-xrpl'
  // A destination somebody typed in (RF-11, RF-12, RF-20, RF-21).
  | 'stated-as-sender' | 'typed-tag-dropped' | 'no-creator' | 'tag-asks-confirmation' | 'request-without-dt'
  | 'stated-without-confirmation' | 'confirmation-not-recorded' | 'typed-sender-escapes' | 'typed-sender-tag-refused'
  | 'tagless-executes' | 'mismatch-as-amount' | 'books-findings'
  // Withdrawing a refund (RF-08, RF-12): the shop does not withdraw it, says it did without storing it, or fails.
  | 'cancel-not-verified' | 'cancel-not-stored' | 'cancel-throws'
  // The ledger, not the shop: an account change that does not take.
  | 'flag-refused' | 'trustline-stays';

/** `ledger` is the ledger the payment is in: one per transaction, in the order they were sent. */
interface Incoming { hash: string; amount: string; asset: string; sender: string; ledger: number; sourceTag?: string }
interface Outgoing { hash: string; to: string; tag?: string; amount: string; asset: string; invoiceId?: string; used: boolean }
/** `payments` is what the shop has stored, `onLedger` what arrived: the first follows the second with a look at the ledger. */
interface Order { id: string; reference: string; secret: string; asset: string; requested: string; tag: string; state: string; payments: Incoming[]; onLedger: Incoming[] }
/** `createdLedger`: the newest ledger when the refund was created; a payment in it is before the refund. */
interface Refund extends RefundRecord { orderId: string; sourceHash: string; assetCode: string; createdLedger: number }

/** An account a case made for itself: its native balance, its trust lines with their balances, and `RequireDest`. */
interface OwnAccount { wallet: Wallet; requireDest: boolean; native: bigint; lines: Map<string, bigint> }

/** Where a refund goes, as the core reads the request: the account, the tag (null for none) and how the account came to be named. */
interface Destination { account: string; tag: string | null; origin: 'sender' | 'stated' }

const OPEN = ['open', 'paid_partially'];
/** The ledger's base reserve: a payment of less does not open an account. */
const RESERVE = '1';
/** What an account a case makes holds at first: the reserve and fees, less than an order costs. */
const OPENING = '1.5';
/** Who the shop names as the creator of a refund: the user the driver logs in with. */
const USER = 'admin';

/** A tag as typed: digits only, within 32 bits, without its leading zeros. Null for anything else (core `RefundService::parseTag()`). */
function parseTag(typed: string): string | null {
  if (!/^\d+$/.test(typed) || typed.replace(/^0+/, '').length > 10 || BigInt(typed) > 4294967295n) return null;
  return BigInt(typed).toString();
}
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
  /** The accounts the cases made for themselves, by address. */
  readonly own = new Map<string, OwnAccount>();
  /** Every change of an account (a flag, a trust line), with the account it was signed for. */
  readonly accountChanges: { address: string; change: string }[] = [];
  /** The accounts swept back to the treasury, in order. */
  readonly swept: string[] = [];
  readonly nativeAsset: string;
  /** An account that is neither: where a shop with the fault `refund-to-third` sends a refund. */
  readonly third = Wallet.generate().classicAddress;
  readonly faults = new Set<Fault>();
  /**
   * False for a platform that cancels no paid order, as Magento cancels no invoiced one: close()
   * refuses an order with money on it, and the driver says so (`cancelsPaidOrders`).
   */
  cancelsPaidOrders = true;
  /** Every payment the merchant's key signed, in order. */
  readonly signedByMerchant: PaymentRequest[] = [];
  /** How often a refund's status was asked for. */
  statusRequests = 0;
  /** So many of the next status requests answer what was stored before, without a look at the ledger: the shop read the account a moment ago. */
  throttledStatuses = 0;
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

  readonly shopConfig: ShopConfig;
  /** Whether the run's receiving account was handed out: the first createFresh() is the run's, every later one a case's own. */
  private receivingHandedOut = false;
  /** Orders whose received payments were refreshed with a look at the ledger. */
  private readonly refreshed = new Set<string>();

  constructor(readonly chain: 'XRPL' | 'XAHAU' = 'XRPL') {
    this.nativeAsset = chain === 'XAHAU' ? 'XAH' : 'XRP';
    this.shopConfig = { chain, destinationAccount: this.merchant.classicAddress, network: 'testnet', assets: this.assetCodes(), quoteExpirySeconds: 300 };
  }

  /** The chain's assets: on the XRP Ledger XRP and RLUSD, on Xahau XAH alone. */
  private assetCodes(): string[] {
    return this.chain === 'XAHAU' ? ['XAH'] : ['XRP', 'RLUSD'];
  }

  private hex(length: number): string {
    return (++this.counter).toString(16).toUpperCase().padStart(length, '0');
  }

  ledger(): Ledger {
    const issued = (code: string): boolean => code !== this.nativeAsset;
    const result = (hash: string, code: string): AccountSetResult => ({ hash, result: code, explorer: `https://explorer.invalid/${hash}` });
    return {
      chain: this.chain,
      nativeAsset: this.nativeAsset,
      assets: () => this.assetCodes().map((code) => (issued(code) ? { code, native: false, issuer: TESTNET_ISSUED.RLUSD.issuer } : { code, native: true })),
      createFresh: async (options: { trustlines?: boolean } = {}) => {
        if (!this.receivingHandedOut) {
          this.receivingHandedOut = true;
          return { address: this.merchant.classicAddress, seed: this.merchant.seed!, trustlines: {} };
        }
        const wallet = Wallet.generate();
        const lines = new Map(options.trustlines ? this.assetCodes().filter(issued).map((code) => [code, 0n] as const) : []);
        this.own.set(wallet.classicAddress, { wallet, requireDest: false, native: units(OPENING), lines });
        return { address: wallet.classicAddress, seed: wallet.seed!, trustlines: Object.fromEntries([...lines.keys()].map((code) => [code, 'tesSUCCESS'])) };
      },
      addressOf: (seed: string) => this.signer(seed).classicAddress,
      balances: async (address: string): Promise<Balances> => {
        const account = this.own.get(address);
        const lines = account ? [...account.lines] : this.assetCodes().filter(issued).map((code) => [code, 0n] as const);
        return { address, native: account ? text(account.native) : '100', tokens: Object.fromEntries(lines.map(([code, units]) => [code, text(units)])), trustlines: lines.map(([code]) => code) };
      },
      pay: async (request: PaymentRequest): Promise<PaymentResult> => {
        const signer = this.signer(request.seed);
        const hash = this.hex(64);
        const failed = (code: string): PaymentResult => ({ hash, result: code, validated: false, delivered: null, explorer: `https://explorer.invalid/${hash}`, from: signer.classicAddress });
        // What the ledger refuses: more of the native asset than an account holds above the reserve, a token from an account that does not hold it, to one without the line, a payment without the tag an account requires.
        const from = this.own.get(signer.classicAddress);
        const to = this.own.get(request.to);
        if (to?.requireDest && request.identifier === undefined) return failed('tecDST_TAG_NEEDED');
        if (!issued(request.asset)) {
          if (from && from.native - units(RESERVE) < units(request.amount)) return failed('tecUNFUNDED_PAYMENT');
          if (from) from.native -= units(request.amount);
          if (to) to.native += units(request.amount);
        } else {
          if (from && (from.lines.get(request.asset) ?? 0n) < units(request.amount)) return failed('tecPATH_PARTIAL');
          if (to && !to.lines.has(request.asset)) return failed('tecPATH_DRY');
          if (from) from.lines.set(request.asset, (from.lines.get(request.asset) as bigint) - units(request.amount));
          if (to) to.lines.set(request.asset, (to.lines.get(request.asset) as bigint) + units(request.amount));
        }
        const ledger = ++this.ledgerIndex;
        if (signer === this.merchant) {
          this.signedByMerchant.push(request);
          this.outgoing.push({ hash, to: request.to, tag: request.identifier, amount: request.amount, asset: request.asset, invoiceId: request.invoiceId, used: false });
        } else {
          const order = [...this.orders.values()].find((o) => o.tag === request.identifier && request.to === this.merchant.classicAddress);
          const sender = this.faults.has('sender-misread') ? this.customer.classicAddress : signer.classicAddress;
          order?.onLedger.push({ hash, amount: request.amount, asset: request.asset, sender, ledger, ...(request.sourceTag === undefined ? {} : { sourceTag: request.sourceTag }) });
        }
        return { hash, result: 'tesSUCCESS', validated: true, delivered: request.amount, explorer: `https://explorer.invalid/${hash}`, from: signer.classicAddress };
      },
      requireDestinationTag: async (seed: string): Promise<AccountSetResult> => {
        const account = this.ownAccount(seed, 'RequireDest');
        if (!this.faults.has('flag-refused')) account.requireDest = true;
        return result(this.hex(64), this.faults.has('flag-refused') ? 'tecNO_PERMISSION' : 'tesSUCCESS');
      },
      removeTrustline: async (seed: string, asset: string): Promise<AccountSetResult> => {
        const account = this.ownAccount(seed, `${asset} trust line`);
        // The ledger deletes a line at a balance of zero only; one that holds tokens stays, with a limit of zero.
        if (account.lines.get(asset) === 0n && !this.faults.has('trustline-stays')) account.lines.delete(asset);
        return result(this.hex(64), 'tesSUCCESS');
      },
      sweep: async (seed: string, to: string): Promise<SweepResult> => {
        const from = this.signer(seed);
        if (from === this.customer || to !== this.customer.classicAddress) throw new Error('fake ledger: a sweep goes from a throwaway account to the treasury');
        this.swept.push(from.classicAddress);
        const account = this.own.get(from.classicAddress);
        const tokens = Object.fromEntries([...(account?.lines ?? [])].filter(([, held]) => held > 0n).map(([code, held]) => [code, text(held)]));
        for (const code of Object.keys(tokens)) account?.lines.set(code, 0n);
        return { native: '98', tokens, hashes: [], failed: [] };
      },
      close: async () => {},
    } as unknown as Ledger;
  }

  /** The keys of this world: the merchant's, the customer's (the treasury) and the cases' own. Any other is a mistake, and nothing is paid with it. */
  private signer(seed: string): Wallet {
    if (seed === this.merchant.seed) return this.merchant;
    if (seed === this.customer.seed) return this.customer;
    const own = [...this.own.values()].find((account) => account.wallet.seed === seed);
    if (own) return own.wallet;
    throw new Error('fake ledger: a seed that is neither the merchant\'s nor the customer\'s nor a case\'s own');
  }

  /** An account change is for a case's own account only: the treasury and the receiving account are never changed. */
  private ownAccount(seed: string, change: string): OwnAccount {
    const address = this.signer(seed).classicAddress;
    const account = this.own.get(address);
    if (!account) throw new Error(`fake ledger: ${change} asked for ${address}, which is no case's own account`);
    this.accountChanges.push({ address, change });
    return account;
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
    // A refresh that lifts the hold: the order is answered as if no refund held it.
    if (this.faults.has('refresh-drops-hold') && this.refreshed.has(order.id)) return undefined;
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

  /**
   * Where the refund would go, as the core reads the request (`RefundService::destination()`): the
   * sender, or the address typed in with its tag typed twice. The sender's address taken from the
   * payment is never combined with a typed tag; typed in, it may be.
   */
  private destination(ask: RefundAsk, payment: Incoming, block: (code: string, context?: Record<string, unknown>) => void): Destination {
    const stated = (ask.destination ?? '').trim();
    const typed = (ask.destinationTag ?? '').trim();
    const repeat = (ask.destinationTagRepeat ?? '').trim();
    if (stated === '') {
      if (typed !== '' || repeat !== '') block('tag_invalid', { reason: 'tag_without_destination' });
      return { account: payment.sender, tag: null, origin: 'sender' };
    }
    let tag: string | null = null;
    if (typed !== '' || repeat !== '') {
      const first = parseTag(typed);
      if (first === null) block('tag_invalid', { reason: 'not_a_tag' });
      else if (first !== parseTag(repeat)) block('tag_invalid', { reason: 'repetition_differs' });
      // A shop that takes the rule for the sender's own address for one typed in as well.
      else if (stated === payment.sender && this.faults.has('typed-sender-tag-refused')) block('tag_invalid', { reason: 'tag_without_destination' });
      else tag = first;
    }
    return { account: stated, tag, origin: 'stated' };
  }

  private assess(order: Order, ask: RefundAsk): { notices: RefundNotice[]; amount: string | null; payment?: Incoming; destination?: Destination } {
    const notices: RefundNotice[] = [];
    const block = (code: string, context: Record<string, unknown> = {}): void => void notices.push({ code, blocks: true, context });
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
    const destination = this.destination(ask, payment, block);
    // The destination's account and the payment, as the ledger has them now (core INVARIANTS.md, "Refund", the destination table).
    const account = this.own.get(destination.account);
    const known = account !== undefined || [this.customer.classicAddress, this.merchant.classicAddress].includes(destination.account);
    if (!known) {
      // An account nobody opened: only a payment of the native asset from the reserve up opens it.
      const opens = payment.asset === this.nativeAsset && decimalUnits(amount) !== null && units(amount) >= units(RESERVE);
      notices.push({ code: 'destination_not_activated', blocks: !opens, context: { reserve: RESERVE } });
    }
    const token = payment.asset !== this.nativeAsset ? TESTNET_ISSUED[payment.asset as keyof typeof TESTNET_ISSUED] : undefined;
    if (token && account && !account.lines.has(payment.asset) && !this.faults.has('trustline-not-checked')) {
      notices.push({ code: 'trustline_missing', blocks: true, context: this.faults.has('trustline-without-asset') ? {} : { currency: token.currency, issuer: token.issuer } });
    }
    const confirmed = ask.ownWalletConfirmed === true;
    const requiresTag = account?.requireDest === true && !this.faults.has('require-dest-not-checked');
    if (destination.tag === null) {
      // The rule for the sender holds whether its address was taken from the payment or typed in.
      const sender = destination.account === payment.sender && !(destination.origin === 'stated' && this.faults.has('typed-sender-escapes'));
      const sourceTag = this.faults.has('source-tag-not-checked') ? undefined : payment.sourceTag;
      const reason = !sender ? undefined : requiresTag ? 'requires_tag' : sourceTag !== undefined ? 'source_tag' : undefined;
      if (confirmed && this.faults.has('confirmation-overrides-sender')) {
        // A shop that takes the merchant's word over every rule.
      } else if (reason !== undefined) {
        const shown = payment.sourceTag === undefined || this.faults.has('source-tag-hidden') ? {} : { source_tag: payment.sourceTag };
        notices.push({ code: 'sender_may_be_shared', blocks: true, context: { sender: payment.sender, reason: this.faults.has('wrong-shared-reason') ? 'source_unreadable' : reason, ...shown } });
      } else if (requiresTag) {
        block('tag_required', { destination: destination.account });
      } else if (!confirmed && !(destination.origin === 'stated' && this.faults.has('stated-without-confirmation'))) {
        block('confirmation_required', { destination: destination.account });
      }
    } else if (!confirmed && this.faults.has('tag-asks-confirmation')) {
      block('confirmation_required', { destination: destination.account });
    } else if (!requiresTag) {
      // The ledger will not refuse a wrong tag here: advice, not a refusal.
      notices.push({ code: 'check_tag_in_wallet', blocks: false, context: { destination: destination.account } });
    }
    // The core's lock (Refund::openKey): one open refund per paying account, destination, tag, asset and
    // amount, across every order of the shop: the order is not part of the key.
    const open = amount !== null && decimalUnits(amount) !== null ? [...this.refunds.values()].find((r) => r.status === 'awaiting_execution' && r.payingAccount === this.merchant.classicAddress
      && r.destination === destination.account && r.destinationTag === destination.tag && r.assetCode === payment.asset && units(r.amount) === units(amount)) : undefined;
    if (open && !this.faults.has('no-duplicate-lock')) notices.push({ code: 'duplicate_open_refund', blocks: true, context: { refund: open.id } });
    const before = this.outgoing.find((o) => !o.used && o.to === destination.account);
    if (before && !this.faults.has('no-paid-before')) notices.push({ code: 'paid_before', blocks: false, context: { hash: before.hash, amount: before.amount } });
    return { notices, amount, payment, destination };
  }

  private view(refund: Refund): RefundView {
    const { orderId: _order, sourceHash: _source, assetCode: _asset, createdLedger: _ledger, ...record } = refund;
    let paymentUri: string | null = null;
    if (refund.status === 'awaiting_execution') {
      const token = this.faults.has('request-in-token') ? [`currency=${TESTNET_ISSUED.RLUSD.currency}`, `issuer=${TESTNET_ISSUED.RLUSD.issuer}`] : [];
      // `dt` only for a refund with a tag; a shop that leaves it out, or writes tag 0 for none.
      const dt = refund.destinationTag !== null ? (this.faults.has('request-without-dt') ? [] : [`dt=${refund.destinationTag}`]) : this.faults.has('tag-zero') ? ['dt=0'] : [];
      const query = [`to=${refund.destination}`, ...dt, `amount=${refund.amount}`, ...token, ...(this.faults.has('no-reference') ? [] : [`invoiceid=${refund.reference}`]), `network=${this.network()}`];
      paymentUri = `https://xrplf.org//send?${query.join('&')}`;
    }
    return { ...structuredClone(record), paymentUri };
  }

  /** The network key of a refund's request: the chain's testnet, or what a broken shop names. */
  private network(): string {
    if (this.faults.has('mainnet-request')) return 'MAINNET';
    return this.chain === 'XAHAU' && !this.faults.has('xahau-request-on-xrpl') ? 'XAHAUTESTNET' : 'TESTNET';
  }

  /** The refunds that still await execution, of every order: what the core's lock holds against a new one. */
  openRefunds(): string[] {
    return [...this.refunds.values()].filter((r) => r.status === 'awaiting_execution').map((r) => r.id);
  }

  /** Stores a refund of the payment, awaiting execution; `confirmed` is the merchant's word that a destination without a tag is the customer's own wallet. */
  private store(order: Order, purpose: RefundAsk['purpose'], payment: Incoming, amount: string, destination: Destination, confirmed: boolean): Refund {
    const refund: Refund = {
      id: this.hex(32).toLowerCase(), status: 'awaiting_execution', purpose, amount, asset: { native: payment.asset === this.nativeAsset, currency: payment.asset, issuer: null },
      destination: destination.account,
      destinationTag: this.faults.has('typed-tag-dropped') ? null : destination.tag,
      destinationOrigin: this.faults.has('stated-as-sender') ? 'sender' : destination.origin,
      attestation: destination.tag === null && confirmed && !this.faults.has('confirmation-not-recorded') ? 'own_wallet' : null,
      createdBy: this.faults.has('no-creator') ? null : USER,
      reference: this.hex(64), payingAccount: this.merchant.classicAddress,
      execution: null, bookedAt: null, bookingNote: null, findings: [], orderId: order.id, sourceHash: payment.hash, assetCode: payment.asset,
      createdLedger: this.ledgerIndex,
    };
    this.refunds.set(refund.id, refund);
    this.created++;
    return refund;
  }

  /**
   * The look at the paying account: every outgoing payment not seen yet is held against the refund
   * its reference names, in the core's order (`RefundMatcher::againstReferenced()`): the destination,
   * then the tag, then the amount; only a payment that fits in all three executes an open refund.
   */
  private reconcile(): void {
    for (; this.seen < this.outgoing.length; this.seen++) {
      const sent = this.outgoing[this.seen];
      const refund = [...this.refunds.values()].find((r) => r.reference === sent.invoiceId);
      if (!refund) continue;
      const tagFits = (sent.tag ?? null) === refund.destinationTag || this.faults.has('tagless-executes');
      const amountFits = sent.asset === refund.assetCode && units(sent.amount) === units(refund.amount);
      const exact = sent.to === refund.destination && tagFits && amountFits;
      const finding = (code: string): void => {
        refund.findings.push({ code, hash: sent.hash });
        // A shop that books whatever it found for a refund, not only its execution.
        if (this.faults.has('books-findings') && refund.bookedAt === null) this.book(refund);
      };
      const executes = refund.status === 'awaiting_execution' && (exact || this.faults.has('any-amount-executes'));
      if (executes || (refund.status === 'cancelled' && exact && this.faults.has('cancelled-executes'))) {
        this.execute(refund, sent, 'reference', []);
      } else if (sent.to !== refund.destination) {
        finding('destination_mismatch');
      } else if (!tagFits) {
        finding(this.faults.has('mismatch-as-amount') ? 'amount_mismatch' : 'tag_mismatch');
      } else if (!amountFits) {
        finding('amount_mismatch');
      } else if (refund.status === 'cancelled') {
        finding('after_cancel');
      } else if (!this.faults.has('no-duplicate-finding')) {
        finding('duplicate');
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
      placeOrder: async (asked: string): Promise<PlacedOrder> => {
        const id = shop.hex(32).toLowerCase();
        // A shop that quotes in its native asset whatever was asked for.
        const asset = shop.faults.has('quotes-native') ? shop.nativeAsset : asked;
        const order: Order = { id, reference: `1${shop.counter}`, secret: 'the-code', asset, requested: asset === shop.nativeAsset ? '0.8' : '1.00', tag: String(1000 + shop.counter), state: 'open', payments: [], onLedger: [] };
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
          // What is left after the refund instead of what arrived.
          const net = received - shop.refundsOf(order).filter((r) => r.purpose === 'order_refund' && r.status !== 'cancelled').reduce((sum, r) => sum + units(r.status === 'executed' ? (r.execution?.deliveredAmount ?? r.amount) : r.amount), 0n);
          const sumGone = shop.faults.has('refund-without-sum') || (shop.faults.has('sum-gone-after-refresh') && shop.refreshed.has(order.id));
          answer = {
            state: 'refund',
            amount_paid: sumGone ? null : shop.faults.has('net-amount-paid') ? Number(text(net)) : arrived,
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
      ...(shop.cancelsPaidOrders ? {} : { cancelsPaidOrders: false }),
      close: async (placed: PlacedOrder) => {
        const order = shop.order(placed);
        if (!shop.cancelsPaidOrders && shop.received(order) > 0n) throw new Error(`fake shop: order ${order.reference} has money on it and cannot be cancelled`);
        if (!shop.faults.has('close-does-not-cancel')) order.state = 'cancelled';
      },
      safetyNet: async () => {
        if (!shop.faults.has('scheduler-ignores-refunds')) {
          shop.reconcile();
          // The receiving account of an order with a refund is read first, then the core looks for payments after it.
          for (const order of shop.orders.values()) {
            if (shop.refundsOf(order).length === 0) continue;
            if (!shop.faults.has('task-does-not-sync')) shop.sync(order);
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
        const { id, state, payments } = shop.order(placed);
        const paidAfterRefresh = state === 'cancelled' && shop.faults.has('refresh-pays-cancelled') && shop.refreshed.has(id);
        return { state: { name: state, is_paid: state === 'paid' || paidAfterRefresh, is_incomplete: state === 'paid_partially', is_awaiting: state === 'open', is_refunded: state === 'refunded', is_refunded_partially: state === 'refunded_partially', is_cancelled: state === 'cancelled' }, payments: payments.map((p) => ({ transaction_id: p.hash })), intent: { hash: payments[payments.length - 1]?.hash } };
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
            shop.refreshed.add(order.id);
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
        const order = shop.order(placed);
        const { notices, amount, payment, destination } = shop.assess(order, ask);
        // A preview that stores what it was asked about.
        if (shop.faults.has('preview-creates') && payment && destination) shop.store(order, ask.purpose, payment, amount ?? payment.amount, destination, ask.ownWalletConfirmed === true);
        const sourceTag = payment?.sourceTag ?? null;
        return {
          allowed: !notices.some((n) => n.blocks), notices, amount, destination: destination?.account ?? null,
          // A preview that fills in the source tag as the refund's tag, or does not show it.
          destinationTag: shop.faults.has('source-tag-filled-in') ? sourceTag : (destination?.tag ?? null),
          sourceTag: shop.faults.has('source-tag-hidden') ? null : sourceTag,
        };
      },
      createRefund: async (placed: PlacedOrder, ask: RefundAsk): Promise<RefundAnswer> => {
        const order = shop.order(placed);
        const { notices, amount, payment, destination } = shop.assess(order, ask);
        if (notices.some((n) => n.blocks) || !payment || amount === null || !destination) return { refused: notices };
        // A shop that names another account than the one asked for, in the record and in the request alike.
        const to = shop.faults.has('refund-to-third') ? { ...destination, account: shop.third } : destination;
        return { refund: shop.view(shop.store(order, ask.purpose, payment, amount, to, ask.ownWalletConfirmed === true)) };
      },
      refundStatus: async (refundId: string) => {
        shop.statusRequests++;
        const throttled = shop.throttledStatuses > 0;
        if (throttled) shop.throttledStatuses--;
        else shop.reconcile();
        return { refund: shop.view(shop.refunds.get(refundId) as Refund), sync: throttled ? 'throttled' : 'synced' };
      },
      cancelRefund: async (refundId: string) => {
        if (shop.faults.has('cancel-throws')) throw new Error('the shop answered 500');
        shop.reconcile();
        const refund = shop.refunds.get(refundId) as Refund;
        if (refund.status === 'awaiting_execution' && shop.faults.has('cancel-not-verified')) return { refund: shop.view(refund), outcome: 'not_verified' };
        if (refund.status === 'awaiting_execution' && shop.faults.has('cancel-not-stored')) return { refund: { ...shop.view(refund), status: 'cancelled' }, outcome: 'cancelled' };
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
