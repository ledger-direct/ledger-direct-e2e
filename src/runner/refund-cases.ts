import { randomInt } from 'node:crypto';
import { amountValue, decimalUnits, halfOf, sameDecimal, sumDecimals } from '../amounts.js';
import type { PaymentResult } from '../chains/chain.js';
import type { Driver, PaymentPageView, PlacedOrder, ReceivedPaymentView, RefundAnswer, RefundAsk, RefundNotice, RefundPreviewView, RefundView, StatusPayload } from '../drivers/driver.js';
import { readPlatformState } from '../drivers/platform.js';
import type { CaseRunner } from './cases.js';
import { CaseContext, type MerchantPayment, sleep } from './context.js';
import { issuedAssetNamed, parseRefundRequest, refundAsset } from './refund-request.js';

/**
 * The refund cases (core docs/manual-tests/refund.md).
 *
 * **LedgerDirect never sends.** In every case the shop only hands out a payment request;
 * the harness plays the merchant and signs it from the shop's receiving account. What it
 * signs is what the request says (refund-request.ts): the cases compute no amount of a
 * refund, they read it. The numbers a case does make up are the ones a person would: "half
 * of it", "half a coin too much", and a customer's number at an exchange (RF-10's source tag,
 * the tag a customer names with an address).
 *
 * Reading a refund's status makes the shop look at the ledger and book what it finds, so a
 * case that is about what the shop does by itself (RF-15) reads the list of received
 * payments instead, which asks no node and books nothing.
 *
 * A case that changes the customer's account (RF-05: a trust line, RF-06: a flag) pays from
 * an account of its own (CaseContext.withOwnCustomer), never from the treasury.
 *
 * A refund to an address the customer named (RF-11, RF-12, RF-20) goes to an account of the
 * case's own (CaseContext.withNamedDestination): the core refuses an address that is not on
 * the ledger, and the treasury is the sender, not another address. Each case names an address
 * of its own, so no two of them meet on the core's lock below. RF-21 names the sender's own
 * address, the treasury, with a tag of its own.
 *
 * A case leaves no refund open behind it. The core refuses a second open refund with the same
 * paying account, destination, tag, asset and amount, whatever the order (LD-0053), and the
 * cases of a run pay from the same receiving account to the same customer: one refund left
 * open would refuse a later case's refund of the same amount. A case closes what it opens;
 * when it ends, passed or failed, whatever it created that still awaits execution is withdrawn
 * (leavesNoneOpen), and its evidence says so.
 */

/** How long the cases wait between two looks; a test sets both to nothing. */
export const pace = {
  /** Between two status requests of a refund: the shop reads a paying account at most every five seconds. */
  refundPollMs: 6000,
  /** Between two polls of an order's payment status. */
  orderPollMs: 8000,
};

/** The smallest amount of the native asset: a drop. */
const SMALLEST_NATIVE = '0.000001';

/** What a customer pays too much in RF-03, and so what goes back as surplus. */
const SURPLUS = '0.5';

/**
 * What a customer's number at an exchange looks like: the exchange's account is shared, the
 * tag says whose money it is. A fresh one per case, so no two cases name the same.
 */
function customerNumber(): string {
  return String(randomInt(100_000, 1_000_000_000));
}

type RefundMethods = 'receivedPayments' | 'refundPreview' | 'createRefund' | 'refundStatus' | 'cancelRefund' | 'attachRefundHash' | 'refundNotice';
type RefundDriver = Driver & Required<Pick<Driver, RefundMethods>>;

/** The driver with its refund methods; the run has checked that the case's are there (needsDriver). */
function shop(ctx: CaseContext): RefundDriver {
  return ctx.driver as RefundDriver;
}

/**
 * An order paid in full, with the payment that settled it: in the native asset by the run's
 * customer, unless the case names the asset and who pays.
 */
async function settledOrder(ctx: CaseContext, options: { asset?: string; pay?: (page: PaymentPageView) => Promise<PaymentResult> } = {}): Promise<{ order: PlacedOrder; page: PaymentPageView; paid: PaymentResult }> {
  const asset = options.asset ?? ctx.ledger.nativeAsset;
  const { order, page } = await ctx.placeOrder(asset);
  const paid = await (options.pay ?? ((p) => ctx.pay(p, p.amountDisplayed)))(page);
  const settled = await ctx.pollUntil(order, (s) => s.redirect !== undefined, 'the order to settle', pace.orderPollMs);
  ctx.expect(settled.state === 'settled', 'the order is settled');
  return { order, page, paid };
}

/**
 * The payment in the shop's list of what the order received. With `refresh` the shop is asked
 * to fetch what is on the ledger first, as the merchant's button does.
 */
async function received(ctx: CaseContext, order: PlacedOrder, hash: string, options: { refresh?: boolean } = {}): Promise<ReceivedPaymentView> {
  const payment = (await shop(ctx).receivedPayments(order, options)).find((p) => p.hash === hash);
  ctx.expect(payment !== undefined, `the shop lists the payment ${hash.slice(0, 8)}… among what the order received`);
  return payment as ReceivedPaymentView;
}

/** The refunds each case created, with their order: what is withdrawn when the case ends, should one still be open. */
const createdIn = new WeakMap<CaseContext, Map<string, PlacedOrder>>();

/** Asks the shop to create a refund, and keeps the id of one it creates. Every refund a case creates is created here. */
async function ask(ctx: CaseContext, order: PlacedOrder, refundAsk: RefundAsk): Promise<RefundAnswer> {
  const answer = await shop(ctx).createRefund(order, refundAsk);
  if (answer.refund) {
    const created = createdIn.get(ctx) ?? new Map<string, PlacedOrder>();
    created.set(answer.refund.id, order);
    createdIn.set(ctx, created);
  }
  return answer;
}

/**
 * Withdraws a refund the case is done with, as part of what the case checks: the shop answers
 * `cancelled`, and the refund reads back as cancelled. Left open, it would refuse every later
 * case's refund to the same destination, tag, asset and amount (the core's duplicate lock), so a
 * withdrawal that does not take fails the case; the run's safety net (withdrawLeftOpen) then
 * tries once more.
 */
async function withdraw(ctx: CaseContext, refundId: string): Promise<void> {
  const answer = await shop(ctx).cancelRefund(refundId);
  ctx.note(`refund ${refundId} withdrawn by the case (${answer.outcome})`);
  ctx.expect(answer.outcome === 'cancelled', `the shop answers the withdrawal of refund ${refundId} with cancelled (${answer.outcome})`);
  const back = await shop(ctx).refundStatus(refundId);
  ctx.expect(back.refund.status === 'cancelled', `refund ${refundId} reads back as cancelled (${back.refund.status})`);
}

/**
 * Withdraws a refund of a case that failed already, without failing it again: the failure the
 * case had stays the one reported, and what goes wrong here is noted.
 */
async function withdrawAfterFailure(ctx: CaseContext, refundId: string): Promise<void> {
  try {
    const answer = await shop(ctx).cancelRefund(refundId);
    ctx.note(`refund ${refundId} withdrawn by the case (${answer.outcome})`);
  } catch (error) {
    ctx.note(`could not withdraw refund ${refundId} after the case failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Withdraws, when a case ends, each refund it created that still awaits execution, read from
 * the list of received payments as stored (it asks no node and books nothing). A case that
 * keeps the rules has closed its refunds by then; this is for one that stopped half-way. It
 * never fails the case: what it could not withdraw is noted.
 */
async function withdrawLeftOpen(ctx: CaseContext): Promise<void> {
  const created = createdIn.get(ctx);
  if (!created || created.size === 0) return;
  const driver = ctx.driver;
  if (!driver.receivedPayments || !driver.cancelRefund) {
    ctx.note(`could not look for refunds left open: the ${driver.name} driver has no ${driver.receivedPayments ? 'cancelRefund' : 'receivedPayments'}`);
    return;
  }
  for (const order of new Set(created.values())) {
    try {
      const open = (await driver.receivedPayments(order)).flatMap((p) => p.refunds).filter((r) => created.has(r.id) && r.status === 'awaiting_execution');
      for (const refund of open) {
        const cancelled = await driver.cancelRefund(refund.id);
        ctx.note(cancelled.outcome === 'cancelled'
          ? `refund ${refund.id} was still open when the case ended: withdrawn (cancelled)`
          : `refund ${refund.id} was still open when the case ended and is not withdrawn (${cancelled.outcome})`);
      }
    } catch (error) {
      ctx.note(`could not withdraw the refunds left open on order ${order.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** A refund case, and after it, passed or failed, what it left open withdrawn. */
function leavesNoneOpen(run: CaseRunner): CaseRunner {
  return async (ctx) => {
    try {
      await run(ctx);
    } finally {
      await withdrawLeftOpen(ctx);
    }
  };
}

function describeRefusal(answer: RefundAnswer): string {
  return (answer.refused ?? []).filter((n) => n.blocks).map((n) => n.code).join(', ') || 'no reason given';
}

/** Creates the refund, which the case expects to be accepted, and notes it. `what` names it in the failure. */
async function create(ctx: CaseContext, order: PlacedOrder, refundAsk: RefundAsk, what = 'the refund'): Promise<RefundView> {
  const answer = await ask(ctx, order, refundAsk);
  if (!answer.refund) throw new Error(`expectation failed: ${what} is created (refused: ${describeRefusal(answer)})`);
  const refund = answer.refund;
  ctx.note(`refund ${refund.id}: ${refund.amount} ${refund.asset.currency} to ${refund.destination}${refund.destinationTag === null ? ', no tag' : `, tag ${refund.destinationTag}`}, ${refund.purpose}`);
  ctx.expect(refund.status === 'awaiting_execution' && refund.execution === null && refund.bookedAt === null, 'a created refund awaits execution: nothing is executed or booked before the ledger shows its payment');
  return refund;
}

/**
 * The request of a refund that awaits execution, read as a wallet reads it, and the one
 * place a case gets something to sign for a refund.
 *
 * `payTo` is the account the case expects the money to go to: the run's own customer, who
 * paid the order, unless the case names another (a destination the merchant entered). The
 * shop's record and its request agreeing with each other is not enough: what is signed here
 * is the treasury's test money, and it goes to an account this run knows or nowhere.
 */
export function requestOf(ctx: CaseContext, refund: RefundView, payTo: string = ctx.customerAccount): MerchantPayment {
  if (refund.paymentUri === null) throw new Error(`expectation failed: refund ${refund.id} has a payment request`);
  const request = parseRefundRequest(refund.paymentUri, ctx.ledger.chain);
  ctx.note(`payment request: ${refund.paymentUri}`);
  ctx.expect(request.to === payTo, `the request pays the account this case expects, ${payTo === ctx.customerAccount ? 'the customer of this run' : payTo} (it names ${request.to})`);
  ctx.expect(refund.payingAccount === ctx.shop.destinationAccount, 'the refund is to be paid from the shop\'s receiving account');
  const asset = refundAsset(refund.asset, ctx.ledger.chain);
  ctx.expect(request.asset === asset, `the request is in the refund's asset (${request.asset} asked, the refund is in ${asset})`);
  ctx.expect(request.to === refund.destination && (request.identifier ?? null) === refund.destinationTag, 'the request names the refund\'s destination and tag');
  ctx.expect(request.amount === refund.amount && request.invoiceId === refund.reference, 'the request names the refund\'s exact amount and its reference as invoiceid');
  return request;
}

/** Asks for the refund's status until `until` accepts it. Each request makes the shop look at the ledger (throttled). */
async function untilRefund(ctx: CaseContext, refundId: string, until: (refund: RefundView) => boolean, label: string): Promise<RefundView> {
  const deadline = Date.now() + ctx.timeoutMs;
  let last: { refund: RefundView; sync: string } | undefined;
  do {
    last = await shop(ctx).refundStatus(refundId);
    if (until(last.refund)) return last.refund;
    await sleep(pace.refundPollMs);
  } while (Date.now() < deadline);
  throw new Error(`timed out waiting for ${label}; the refund is ${last.refund.status}, last look ${last.sync}, findings: ${last.refund.findings.map((f) => f.code).join(', ') || 'none'}`);
}

/**
 * Pays the refund's request as the merchant, to the account the case expects (requestOf: the
 * customer of the run unless the case names another), and waits until the shop has found the payment.
 */
async function payAndWait(ctx: CaseContext, refund: RefundView, payTo?: string): Promise<{ executed: RefundView; tx: PaymentResult }> {
  const tx = await ctx.payAsMerchant(requestOf(ctx, refund, payTo));
  const executed = await untilRefund(ctx, refund.id, (r) => r.status === 'executed', 'the refund to be executed');
  ctx.expect(executed.execution?.hash === tx.hash, 'the refund is executed by the merchant\'s payment');
  return { executed, tx };
}

/** Booked is what the platform did once the ledger showed the payment; the next look must find it done, not do it again. */
async function expectBookedOnce(ctx: CaseContext, executed: RefundView): Promise<void> {
  ctx.expect(executed.bookedAt !== null, `the execution is booked (${executed.bookingNote ?? 'no note'})`);
  await sleep(pace.refundPollMs);
  const again = (await shop(ctx).refundStatus(executed.id)).refund;
  ctx.expect(again.bookedAt === executed.bookedAt && again.bookingNote === executed.bookingNote, 'a second look finds it booked and books nothing again');
}

async function platform(ctx: CaseContext, order: PlacedOrder): Promise<{ paid: boolean; incomplete: boolean; refunded: 'full' | 'partial' | false | undefined; name?: string }> {
  const state = await readPlatformState(ctx.driver, order);
  if (!state) throw new Error(`${ctx.driver.name} cannot show what the platform recorded for the order`);
  ctx.evidence.push({ kind: 'state', text: `order state "${state.name ?? '?'}"` });
  return { paid: state.paid, incomplete: state.incomplete, refunded: state.refunded, name: state.name };
}

/** The codes that block a preview, or "allowed". */
function blocking(preview: RefundPreviewView): string {
  return preview.notices.filter((n) => n.blocks).map((n) => n.code).join(', ') || 'allowed';
}

/**
 * A preview of a refund to the sender without a tag, refused because the sender may be an
 * account many customers share (core INVARIANTS.md, "Refund", the destination table): the
 * notice `sender_may_be_shared` with its reason.
 */
function sharedSender(ctx: CaseContext, preview: RefundPreviewView, reason: string, what: string): RefundNotice {
  return sharedSenderAmong(ctx, preview.notices, reason, what, blocking(preview));
}

/** The same rule where the refund was asked for, not previewed (RF-21): refused, nothing created. */
function refusedAsSharedSender(ctx: CaseContext, answer: RefundAnswer, reason: string, what: string): RefundNotice {
  return sharedSenderAmong(ctx, answer.refused ?? [], reason, what, answer.refund ? 'it was created' : describeRefusal(answer));
}

/** `otherwise` says what the shop answered instead of the notice. */
function sharedSenderAmong(ctx: CaseContext, notices: RefundNotice[], reason: string, what: string, otherwise: string): RefundNotice {
  const notice = notices.find((n) => n.blocks && n.code === 'sender_may_be_shared');
  ctx.expect(notice?.context.reason === reason, `${what} is refused with sender_may_be_shared, reason ${reason} (${notice ? `reason ${String(notice.context.reason)}` : otherwise})`);
  return notice as RefundNotice;
}

/**
 * A refund to an address the customer named (step 1b), as its record has it: that address with
 * the origin `stated`, the tag as it was typed or none, and the user who entered it (core
 * INVARIANTS.md, "Refund", the destination and its tag; LD-0050). `whose` names the address.
 */
function expectStated(ctx: CaseContext, refund: RefundView, address: string, tag: string | null, whose: string): void {
  ctx.expect(refund.destination === address && refund.destinationOrigin === 'stated', `the refund goes to ${whose}, recorded as entered by hand (${refund.destination}, origin ${refund.destinationOrigin})`);
  ctx.expect(refund.destinationTag === tag, tag === null ? `the refund carries no tag (${refund.destinationTag})` : `the refund carries the tag as typed, ${tag} (${refund.destinationTag ?? 'none'})`);
  ctx.expect(refund.createdBy !== null, `who entered the address is on the record (${refund.createdBy ?? 'nobody'})`);
}

/**
 * What the status names as `amount_paid` once a payment that came after a refund is stored
 * (RF-17, after the refresh): what arrived, never what is left after the refund. While the
 * refund is open, the order's payment is still open and the late payment is stored with it:
 * `amount_paid` is all that arrived. Once the refund is executed and booked the payment is
 * closed, and no look at the ledger writes into its record any more: `amount_paid` may still
 * be what arrived before, and the late payment shows as a finding and in the list of received
 * payments.
 */
export function expectArrived(ctx: CaseContext, status: StatusPayload, before: string, all: string): void {
  const paid = amountValue(status.amount_paid);
  if (status.refund === 'open') {
    ctx.expect(paid !== null && sameDecimal(paid, all), `while the refund is open the status names all that arrived as amount_paid, the late payment included (${paid ?? 'nothing'} of ${all})`);
  } else {
    ctx.expect(paid !== null && (sameDecimal(paid, before) || sameDecimal(paid, all)), `with the late payment stored the status still names what arrived as amount_paid (${paid ?? 'nothing'}; ${before} before the refund, ${all} with the late payment)`);
  }
}

/**
 * An order the merchant cancelled, with a payment on it (RF-18): paid in full and then cancelled.
 * Where the driver says the platform cancels no paid order (Magento cancels no invoiced one), it is
 * cancelled first and paid afterwards with the request read before; nothing waits for that payment,
 * so the merchant's refresh fetches it, until the shop lists it. Before any refund the platform must
 * show the order cancelled (expectCancelled): after the merchant cancelled it and, where it was
 * cancelled before it was paid, again once the refresh fetched the payment, and not paid either.
 */
async function cancelledWithPayment(ctx: CaseContext): Promise<{ order: PlacedOrder; paid: PaymentResult }> {
  if (ctx.driver.cancelsPaidOrders !== false) {
    const { order, paid } = await settledOrder(ctx);
    await ctx.driver.close(order);
    ctx.note('merchant cancelled the order');
    await expectCancelled(ctx, order, 'after the merchant cancelled it');
    return { order, paid };
  }
  const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
  await ctx.driver.close(order);
  ctx.note(`merchant cancelled the order before it was paid: the ${ctx.driver.name} driver says the platform cancels no paid order`);
  await expectCancelled(ctx, order, 'after the merchant cancelled it');
  const paid = await ctx.pay(page, page.amountDisplayed);
  const deadline = Date.now() + ctx.timeoutMs;
  do {
    if ((await shop(ctx).receivedPayments(order, { refresh: true })).some((p) => p.hash === paid.hash)) {
      await expectCancelled(ctx, order, 'after the refresh fetched the payment', { unpaid: true });
      return { order, paid };
    }
    await sleep(pace.refundPollMs);
  } while (Date.now() < deadline);
  throw new Error(`timed out waiting for the shop to list the payment ${paid.hash.slice(0, 8)}… on the cancelled order`);
}

/**
 * RF-18's premise: the platform shows the order cancelled, and with `unpaid` not paid either (a
 * refresh that fetches a payment on a cancelled order must not settle it). Where the driver does not
 * say whether the order is cancelled, that is noted and the case goes on.
 */
async function expectCancelled(ctx: CaseContext, order: PlacedOrder, when: string, { unpaid = false }: { unpaid?: boolean } = {}): Promise<void> {
  const state = await readPlatformState(ctx.driver, order);
  if (state?.cancelled === undefined) {
    ctx.note(`not checked ${when}: the ${ctx.driver.name} driver does not say whether the platform shows the order cancelled`);
    return;
  }
  ctx.evidence.push({ kind: 'state', text: `order state "${state.name ?? '?'}" ${when}` });
  ctx.expect(state.cancelled, `the platform shows the order cancelled ${when} (${state.name ?? '?'})`);
  if (unpaid) ctx.expect(!state.paid, `the platform does not show the cancelled order paid ${when} (${state.name ?? '?'})`);
}

/** RF-01, and RF-09 on Xahau: a whole payment goes back to the sender. `request` looks at the refund's request before it is signed. */
async function wholePaymentBack(ctx: CaseContext, request?: (refund: RefundView) => void): Promise<void> {
  const { order, paid } = await settledOrder(ctx);
  const payment = await received(ctx, order, paid.hash);
  ctx.expect(payment.sender === ctx.customerAccount, 'the shop names the customer as the sender');

  const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
  ctx.expect(refund.destination === ctx.customerAccount && refund.destinationTag === null, 'the refund goes to the sender, without a tag');
  ctx.expect(sameDecimal(refund.amount, payment.amount), `the refund asks for all the payment delivered (${refund.amount} of ${payment.amount})`);
  request?.(refund);
  const signed = requestOf(ctx, refund);
  ctx.expect(signed.identifier === undefined, 'the request has no dt: a refund without a tag must not get tag 0');

  const { executed } = await payAndWait(ctx, refund);
  ctx.expect(executed.execution?.matchedBy === 'reference' && executed.execution.deviations.length === 0, 'matched by its reference, without a deviation');
  ctx.expect(executed.paymentUri === null, 'an executed refund is not offered for signing again');
  await expectBookedOnce(ctx, executed);
  ctx.expect((await platform(ctx, order)).refunded === 'full', 'the order shows as refunded');
}

function refusedWith(ctx: CaseContext, answer: RefundAnswer, code: string, what: string): void {
  const codes = (answer.refused ?? []).filter((n) => n.blocks).map((n) => n.code);
  ctx.expect(answer.refund === undefined && codes.includes(code), `${what} is refused with ${code}${answer.refund ? ' (it was created)' : codes.length > 0 ? ` (refused with ${codes.join(', ')})` : ''}`);
}

const REFUND_CASES: Record<string, CaseRunner> = {
  'RF-01': (ctx) => wholePaymentBack(ctx),

  'RF-02': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);

    const first = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', amount: halfOf(payment.amount), ownWalletConfirmed: true });
    const one = await payAndWait(ctx, first);
    ctx.expect(one.executed.bookedAt !== null, 'the first part is booked');
    ctx.expect((await platform(ctx, order)).refunded === 'partial', 'after the first part the order shows as partially refunded');

    const rest = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    ctx.expect(sumDecimals([first.amount, rest.amount]) !== null && sameDecimal(sumDecimals([first.amount, rest.amount]) as string, payment.amount), `the rest is what is left of the payment (${first.amount} + ${rest.amount} of ${payment.amount})`);
    const two = await payAndWait(ctx, rest);
    ctx.expect(two.executed.bookedAt !== null, 'the rest is booked');
    ctx.expect((await platform(ctx, order)).refunded === 'full', 'after the rest the order shows as refunded');

    const third = await ask(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', amount: SMALLEST_NATIVE, ownWalletConfirmed: true });
    refusedWith(ctx, third, 'amount_exceeds_refundable', 'a third refund of the smallest unit');
  },

  'RF-03': async (ctx) => {
    const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    const tooMuch = sumDecimals([page.amountDisplayed, SURPLUS]);
    if (tooMuch === null) throw new Error(`the page's amount "${page.amountDisplayed}" is no decimal`);
    const paid = await ctx.pay(page, tooMuch);
    await ctx.pollUntil(order, (s) => s.redirect !== undefined, 'the order to settle', pace.orderPollMs);
    const payment = await received(ctx, order, paid.hash);
    ctx.expect(payment.limits.surplus_return !== undefined && sameDecimal(payment.limits.surplus_return, SURPLUS), `what can go back as surplus is exactly the excess (${payment.limits.surplus_return ?? 'nothing'} of ${SURPLUS})`);

    const beyond = await shop(ctx).refundPreview(order, { sourceHash: paid.hash, purpose: 'surplus_return', amount: sumDecimals([SURPLUS, SMALLEST_NATIVE]) as string, ownWalletConfirmed: true });
    ctx.expect(!beyond.allowed && beyond.notices.some((n) => n.blocks && n.code === 'amount_exceeds_surplus'), 'a return of more than the excess is refused with amount_exceeds_surplus');

    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'surplus_return', everything: true, ownWalletConfirmed: true });
    ctx.expect(sameDecimal(refund.amount, SURPLUS), `the return asks for exactly the excess (${refund.amount})`);
    const { executed } = await payAndWait(ctx, refund);
    await expectBookedOnce(ctx, executed);
    const state = await platform(ctx, order);
    ctx.expect(state.paid === true && state.refunded === false, 'the order is still paid: returning a surplus does not change its state');
  },

  'RF-04': async (ctx) => {
    const token = ctx.ledger.assets().find((a) => !a.native)?.code;
    if (token === undefined) throw new Error(`${ctx.ledger.chain} has no issued asset to quote the order in`);
    const { order, page } = await ctx.placeOrder(token);
    ctx.expect(page.asset === token, `the order is quoted in ${token}`);
    // The same number in the native asset: the customer's wallet reports success, the shop credits nothing.
    const paid = await ctx.pay(page, page.amountDisplayed, ctx.ledger.nativeAsset);
    await ctx.pollUntil(order, (s) => s.state === 'wrong_asset', 'wrong_asset', pace.orderPollMs);
    const before = await platform(ctx, order);
    const payment = await received(ctx, order, paid.hash);
    ctx.expect(payment.quotedAsset === false && payment.asset === ctx.ledger.nativeAsset, `the shop lists the payment as ${ctx.ledger.nativeAsset}, not the quoted asset`);

    const asOrderRefund = await shop(ctx).refundPreview(order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    ctx.expect(!asOrderRefund.allowed && asOrderRefund.notices.some((n) => n.blocks && n.code === 'purpose_not_allowed'), 'an order refund of that payment is refused with purpose_not_allowed');

    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'wrong_asset_return', everything: true, ownWalletConfirmed: true });
    ctx.expect(refund.purpose === 'wrong_asset_return' && refund.asset.native === true, 'the return is in the asset that was delivered');
    ctx.expect(sameDecimal(refund.amount, payment.amount), 'the return asks for what was delivered');
    const request = requestOf(ctx, refund);
    ctx.expect(request.asset === ctx.ledger.nativeAsset, `the request is in ${ctx.ledger.nativeAsset}`);
    const { executed } = await payAndWait(ctx, refund);
    await expectBookedOnce(ctx, executed);
    const after = await platform(ctx, order);
    ctx.expect(after.name === before.name && after.refunded === false, `the order's state does not change (${before.name ?? '?'} → ${after.name ?? '?'})`);
  },

  'RF-05': async (ctx) => {
    const token = ctx.ledger.assets().find((a) => !a.native)?.code;
    if (token === undefined) throw new Error(`${ctx.ledger.chain} has no issued asset to quote the order in`);
    // The account is made before the order: the faucet and its trust lines take time a quote does not have.
    await ctx.withOwnCustomer({ trustlines: true }, async (customer) => {
      const { order, paid } = await settledOrder(ctx, {
        asset: token,
        pay: async (page) => {
          ctx.expect(page.asset === token, `the order is quoted in ${token} (${page.asset})`);
          // Exactly what the order asks for, and all of it paid: the ledger deletes a trust line only at a balance of zero.
          await customer.fund(page.amountDisplayed, token);
          return customer.pay(page, page.amountDisplayed, token);
        },
      });
      const payment = await received(ctx, order, paid.hash);
      ctx.expect(payment.sender === customer.address, 'the shop names the case\'s own customer as the sender');

      await customer.removeTrustline(token);
      const lines = (await ctx.ledger.balances(customer.address)).trustlines;
      ctx.expect(!lines.includes(token), `the customer's ${token} trust line is gone from the ledger (lines: ${lines.join(', ') || 'none'})`);

      const preview = await shop(ctx).refundPreview(order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
      const missing = preview.notices.find((n) => n.blocks && n.code === 'trustline_missing');
      ctx.expect(missing !== undefined, `a refund to the customer is refused with trustline_missing (${blocking(preview)})`);
      const named = issuedAssetNamed((missing as RefundNotice).context, ctx.ledger.chain);
      ctx.expect(named === token, `the refusal names the currency and the issuer of ${token} (${JSON.stringify((missing as RefundNotice).context)})`);
      const after = await received(ctx, order, paid.hash);
      ctx.expect(after.refunds.length === 0, `nothing is created (${after.refunds.length} refund(s) of the payment)`);
    });
  },

  'RF-06': async (ctx) => {
    await ctx.withOwnCustomer({ trustlines: false }, async (customer) => {
      const { order, paid } = await settledOrder(ctx, {
        pay: async (page) => {
          // What the account opens with is no measure: on Xahau the treasury opens it with 20 XAH, less than an order there.
          await customer.fund(page.amountDisplayed, page.asset);
          return customer.pay(page, page.amountDisplayed);
        },
      });
      const payment = await received(ctx, order, paid.hash);
      ctx.expect(payment.sender === customer.address, 'the shop names the case\'s own customer as the sender');

      const set = await customer.requireDestinationTag();
      ctx.expect(set.result === 'tesSUCCESS', `RequireDest is set on the customer's account (${set.result})`);

      const ask: RefundAsk = { sourceHash: paid.hash, purpose: 'order_refund', everything: true };
      sharedSender(ctx, await shop(ctx).refundPreview(order, ask), 'requires_tag', 'a refund to the sender without a tag');
      // The merchant's word that the address is the customer's own wallet: a tag the account requires is not the merchant's to waive.
      sharedSender(ctx, await shop(ctx).refundPreview(order, { ...ask, ownWalletConfirmed: true }), 'requires_tag', 'the confirmation does not help: the same refund with it');
    });
  },

  'RF-07': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);
    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', amount: halfOf(payment.amount), ownWalletConfirmed: true });
    const request = requestOf(ctx, refund);
    // The merchant changes the amount in the wallet before signing.
    const less = halfOf(request.amount);
    const tx = await ctx.payAsMerchant({ ...request, amount: less });

    const open = await untilRefund(ctx, refund.id, (r) => r.findings.some((f) => f.code === 'amount_mismatch' && f.hash === tx.hash), 'the finding amount_mismatch');
    ctx.expect(open.status === 'awaiting_execution' && open.bookedAt === null, 'the refund stays open: a payment in another amount executes nothing by itself');

    const named = await shop(ctx).attachRefundHash(refund.id, tx.hash);
    if (!named.refund) throw new Error(`expectation failed: naming the transaction executes the refund (refused: ${describeRefusal(named)})`);
    ctx.expect(named.refund.status === 'executed' && named.refund.execution?.hash === tx.hash, 'executed by the transaction the merchant named');
    ctx.expect(named.refund.execution?.matchedBy === 'attached' && (named.refund.execution?.deviations ?? []).includes('amount'), 'matched by attached, with the deviation amount');
    ctx.expect(sameDecimal(named.refund.amount, request.amount) && named.refund.execution?.deliveredAmount !== null && sameDecimal(named.refund.execution?.deliveredAmount ?? '', less), `requested and delivered amount both show (${named.refund.amount} asked, ${named.refund.execution?.deliveredAmount ?? '?'} delivered)`);
    ctx.expect(named.refund.bookedAt !== null, 'the execution is booked');
  },

  'RF-08': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);
    const same: RefundAsk = { sourceHash: paid.hash, purpose: 'order_refund', amount: halfOf(payment.amount), ownWalletConfirmed: true };
    const first = await create(ctx, order, same);
    try {
      const second = await ask(ctx, order, same);
      refusedWith(ctx, second, 'duplicate_open_refund', 'a second refund to the same destination, tag, asset and amount');
    } catch (error) {
      await withdrawAfterFailure(ctx, first.id);
      throw error;
    }
    await withdraw(ctx, first.id);
  },

  'RF-09': (ctx) => wholePaymentBack(ctx, (refund) => {
    ctx.expect(/[?&]network=XAHAUTESTNET$/.test(refund.paymentUri ?? ''), `the request ends in network=XAHAUTESTNET (${refund.paymentUri ?? 'no request'})`);
  }),

  'RF-10': async (ctx) => {
    const sourceTag = customerNumber();
    const { order, paid } = await settledOrder(ctx, { pay: (page) => ctx.pay(page, page.amountDisplayed, page.asset, { sourceTag }) });
    await received(ctx, order, paid.hash);

    const preview = await shop(ctx).refundPreview(order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    const notice = sharedSender(ctx, preview, 'source_tag', 'a refund to the sender with the confirmation');
    ctx.expect(notice.context.source_tag === sourceTag && preview.sourceTag === sourceTag, `the source tag ${sourceTag} is shown as a question to ask the customer (the notice names ${String(notice.context.source_tag ?? 'none')}, the preview ${preview.sourceTag ?? 'none'})`);
    ctx.expect(preview.destinationTag === null, `the tag is filled in nowhere: the refund would carry none (${preview.destinationTag ?? 'none'})`);
  },

  // The address is made before the order, as in RF-05: the faucet takes time a quote does not have.
  'RF-11': (ctx) => ctx.withNamedDestination(async (named) => {
    const { order, paid } = await settledOrder(ctx);
    await received(ctx, order, paid.hash);
    const tag = customerNumber();

    // Typed twice, as the customer gave it, and without the merchant's confirmation: a tag needs none.
    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, destination: named, destinationTag: tag, destinationTagRepeat: tag }, 'a refund to the named address with a tag and without the confirmation');
    ctx.note('no confirmation was asked for: the refund was created without it');
    expectStated(ctx, refund, named, tag, 'the address the customer named');
    // The request carries the tag as dt (requestOf holds it to the record), and the merchant's payment carries it.
    await payAndWait(ctx, refund, named);
  }),

  'RF-12': (ctx) => ctx.withNamedDestination(async (named) => {
    const { order, paid } = await settledOrder(ctx);
    await received(ctx, order, paid.hash);
    const tag = customerNumber();
    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, destination: named, destinationTag: tag, destinationTagRepeat: tag });
    expectStated(ctx, refund, named, tag, 'the address the customer named');

    // The merchant leaves the tag out in the wallet: the request as the shop handed it out, but for its dt.
    const { identifier: left, ...withoutTag } = requestOf(ctx, refund, named);
    ctx.note(`the request is paid as read but for its tag: dt ${left ?? 'none'} is left out on purpose`);
    const tx = await ctx.payAsMerchant(withoutTag);

    const seen = await untilRefund(ctx, refund.id, (r) => r.status !== 'awaiting_execution' || r.findings.some((f) => f.hash === tx.hash), 'the shop to see the payment without the tag');
    ctx.expect(seen.status === 'awaiting_execution' && seen.execution === null, `the refund stays awaiting_execution: a payment without its tag executes nothing (${seen.status})`);
    ctx.expect(seen.findings.some((f) => f.code === 'tag_mismatch' && f.hash === tx.hash), `the payment is the finding tag_mismatch (${seen.findings.filter((f) => f.hash === tx.hash).map((f) => f.code).join(', ')})`);
    const state = await platform(ctx, order);
    ctx.expect(seen.bookedAt === null && state.refunded === false, `nothing is booked: no booking on the refund, and the order does not show as refunded (${seen.bookingNote ?? 'no note'}, order ${state.name ?? '?'})`);

    // Closed once the finding is seen; what arrived without the tag comes back with the address's return to the treasury.
    await withdraw(ctx, refund.id);
  }),

  'RF-13': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);
    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', amount: halfOf(payment.amount), ownWalletConfirmed: true });
    const request = requestOf(ctx, refund);

    const cancelled = await shop(ctx).cancelRefund(refund.id);
    ctx.expect(cancelled.outcome === 'cancelled' && cancelled.refund.status === 'cancelled' && cancelled.refund.paymentUri === null, `the refund is withdrawn and no longer offered for signing (${cancelled.outcome})`);
    // The request was scanned before the refund was withdrawn, and is signed after.
    const tx = await ctx.payAsMerchant(request);

    const found = await untilRefund(ctx, refund.id, (r) => r.findings.some((f) => f.code === 'after_cancel' && f.hash === tx.hash), 'the finding after_cancel');
    ctx.expect(found.status === 'cancelled' && found.bookedAt === null, 'the payment is a finding: a cancelled refund is not executed by itself');

    const named = await shop(ctx).attachRefundHash(refund.id, tx.hash);
    if (!named.refund) throw new Error(`expectation failed: naming the transaction executes the refund (refused: ${describeRefusal(named)})`);
    ctx.expect(named.refund.status === 'executed' && named.refund.execution?.hash === tx.hash, 'executed by the transaction the merchant named');
    ctx.expect(named.refund.execution?.matchedBy === 'attached' && (named.refund.execution?.deviations ?? []).includes('after_cancel'), 'matched by attached, with the deviation after_cancel');
    ctx.expect(named.refund.bookedAt !== null, 'the execution is booked');
  },

  'RF-14': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);
    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', amount: halfOf(payment.amount), ownWalletConfirmed: true });
    const request = requestOf(ctx, refund);
    const first = await ctx.payAsMerchant(request);
    const second = await ctx.payAsMerchant(request);

    const twice = await untilRefund(ctx, refund.id, (r) => r.status === 'executed' && r.findings.some((f) => f.code === 'duplicate'), 'the execution and the finding duplicate');
    ctx.expect(twice.execution?.hash === first.hash, 'executed by the first payment');
    ctx.expect(twice.findings.some((f) => f.code === 'duplicate' && f.hash === second.hash), 'the second payment is the finding duplicate');
    await expectBookedOnce(ctx, twice);
    ctx.expect((await platform(ctx, order)).refunded === 'partial', 'the order shows one partial refund');
  },

  'RF-15': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);
    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', amount: halfOf(payment.amount), ownWalletConfirmed: true });
    const tx = await ctx.payAsMerchant(requestOf(ctx, refund));

    // Nobody asks for the refund's status: only the shop's own scheduler can find the payment.
    // The list of received payments is read from the shop's tables; it asks no node and books nothing.
    const deadline = Date.now() + ctx.timeoutMs;
    let record = undefined as ReceivedPaymentView['refunds'][number] | undefined;
    do {
      const answer = await ctx.driver.safetyNet();
      ctx.note(`scheduler answered ${JSON.stringify(answer ?? null)}`);
      record = (await shop(ctx).receivedPayments(order)).find((p) => p.hash === paid.hash)?.refunds.find((r) => r.id === refund.id);
      if (record?.status === 'executed' && record.bookedAt !== null) break;
      await sleep(pace.refundPollMs);
    } while (Date.now() < deadline);
    ctx.expect(record?.status === 'executed' && record.execution?.hash === tx.hash, 'the scheduler found the payment without anybody asking for the refund');
    ctx.expect(record?.bookedAt !== null && record?.bookedAt !== undefined, `and booked it (${record?.bookingNote ?? 'no note'})`);
    ctx.expect((await platform(ctx, order)).refunded === 'partial', 'the order shows as partially refunded');
  },

  'RF-16': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);
    const amount = halfOf(payment.amount);
    // By hand, before any refund exists: no request, no reference.
    const byHand = await ctx.payAsMerchant({ to: ctx.customerAccount, amount, asset: ctx.ledger.nativeAsset });

    const ask: RefundAsk = { sourceHash: paid.hash, purpose: 'order_refund', amount, ownWalletConfirmed: true };
    const preview = await shop(ctx).refundPreview(order, ask);
    ctx.expect(preview.notices.some((n) => n.code === 'paid_before' && n.context.hash === byHand.hash), 'the preview shows the earlier payment (paid_before)');

    const refund = await create(ctx, order, ask);
    const named = await shop(ctx).attachRefundHash(refund.id, byHand.hash);
    if (!named.refund) throw new Error(`expectation failed: naming the earlier transaction executes the refund (refused: ${describeRefusal(named)})`);
    ctx.expect(named.refund.status === 'executed' && named.refund.execution?.hash === byHand.hash && named.refund.execution.matchedBy === 'attached', 'executed by the earlier transaction, matched by attached');
    ctx.expect(named.refund.bookedAt !== null, 'the execution is booked');
  },

  'RF-17': async (ctx) => {
    const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    const half = halfOf(page.amountDisplayed);
    const part = await ctx.pay(page, half);
    const partial = await ctx.pollUntil(order, (s) => s.state === 'partial', 'partial', pace.orderPollMs);
    // Read now and paid at the end. Checked now too: without it the case cannot be played, and nothing is refunded for a case that cannot.
    const shortfall = amountValue(partial.shortfall) ?? '';
    ctx.expect((decimalUnits(shortfall) ?? 0n) > 0n, `the partial status names what is still to pay, a decimal above zero ("${shortfall}")`);
    ctx.note(`the page asked for the rest before the refund: ${shortfall} ${page.asset}`);

    await received(ctx, order, part.hash);
    const refund = await create(ctx, order, { sourceHash: part.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    const { executed } = await payAndWait(ctx, refund);
    ctx.expect(executed.bookedAt !== null, 'the refund is booked');

    // A customer with the old tab, or with the details written down: the request from before the refund.
    const late = await ctx.pay(page, shortfall);
    const status = await ctx.status(order);
    ctx.expect(status.state === 'refund' && status.refund === 'executed', `the status answers refund (executed), not settled (${status.state}${status.refund ? ` ${status.refund}` : ''})`);
    // What arrived, not what is left after the refund: the part, and the late payment once the shop has stored it.
    // Both are decimals: the shortfall was checked above, and half of the page's amount is one.
    const both = sumDecimals([half, shortfall]) as string;
    const paid = amountValue(status.amount_paid);
    ctx.expect(paid !== null && (sameDecimal(paid, half) || sameDecimal(paid, both)), `the status names what arrived as amount_paid (${paid ?? 'nothing'})`);
    ctx.expect(status.redirect !== undefined, 'a page that is still open is sent away');
    ctx.expect((await platform(ctx, order)).paid === false, 'the order is not marked paid by itself');

    // The scheduled task first, before anybody refreshes: it has to read the receiving account itself to find
    // the late payment. A status request on a closed order reads nothing; a refresh would store the payment for it.
    // The list of received payments is read from the shop's tables; it asks no node.
    const onRefund = async (): Promise<string[]> => {
      const record = (await shop(ctx).receivedPayments(order)).find((p) => p.hash === part.hash)?.refunds.find((r) => r.id === refund.id);
      return (record?.findings ?? []).filter((f) => f.code === 'payment_after_refund').map((f) => f.hash);
    };
    const deadline = Date.now() + ctx.timeoutMs;
    let after: string[] = [];
    do {
      ctx.note(`scheduler answered ${JSON.stringify((await ctx.driver.safetyNet()) ?? null)}`);
      after = await onRefund();
      if (after.length > 0) break;
      await sleep(pace.refundPollMs);
    } while (Date.now() < deadline);
    ctx.expect(after.includes(late.hash), 'the scheduler records the late payment on the refund as the finding payment_after_refund');
    ctx.expect(after.length === 1, `and no other payment: not the one that was refunded (${after.length} finding(s) payment_after_refund)`);
    await ctx.driver.safetyNet();
    const again = await onRefund();
    ctx.expect(again.length === 1 && again[0] === late.hash, `a second run of the scheduler records it no second time (${again.length} finding(s))`);
    ctx.expect((await platform(ctx, order)).paid === false, 'the scheduler does not mark the order paid either');

    // The merchant's refresh: a look at the ledger, and a look is what settles an order. It must not settle this one.
    await received(ctx, order, late.hash, { refresh: true });
    ctx.expect((await platform(ctx, order)).paid === false, 'the order is still not marked paid once the shop has listed the late payment');
    const refreshed = await ctx.status(order);
    ctx.expect(refreshed.state === 'refund' && refreshed.refund === 'executed', `after the refresh the status still answers refund (executed) (${refreshed.state}${refreshed.refund ? ` ${refreshed.refund}` : ''})`);
    expectArrived(ctx, refreshed, half, both);
  },

  'RF-18': async (ctx) => {
    const { order, paid } = await cancelledWithPayment(ctx);
    const payment = await received(ctx, order, paid.hash);
    ctx.expect(payment.limits.order_refund !== undefined && sameDecimal(payment.limits.order_refund, payment.amount), 'the payment is refundable in full although the order is cancelled');

    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    const { executed } = await payAndWait(ctx, refund);
    await expectBookedOnce(ctx, executed);
  },

  'RF-20': (ctx) => ctx.withNamedDestination(async (named) => {
    const { order, paid } = await settledOrder(ctx);
    await received(ctx, order, paid.hash);
    const toNamed: RefundAsk = { sourceHash: paid.hash, purpose: 'order_refund', everything: true, destination: named };

    refusedWith(ctx, await ask(ctx, order, toNamed), 'confirmation_required', 'a refund to the named address without a tag and without the confirmation');
    // The merchant's word that the customer called the address their own wallet.
    const refund = await create(ctx, order, { ...toNamed, ownWalletConfirmed: true });
    expectStated(ctx, refund, named, null, 'the address the customer named');
    ctx.expect(refund.attestation === 'own_wallet', `the merchant's confirmation is on the record (attestation ${refund.attestation ?? 'none'})`);
    // No tag on the record, and requestOf holds the request to it: no dt, not dt=0.
    await payAndWait(ctx, refund, named);
  }),

  'RF-21': async (ctx) => {
    const sourceTag = customerNumber();
    const { order, paid } = await settledOrder(ctx, { pay: (page) => ctx.pay(page, page.amountDisplayed, page.asset, { sourceTag }) });
    await received(ctx, order, paid.hash);
    // The customer gives the address they paid from, and the merchant types it in.
    const typedIn: RefundAsk = { sourceHash: paid.hash, purpose: 'order_refund', everything: true, destination: ctx.customerAccount };

    const first = await ask(ctx, order, { ...typedIn, ownWalletConfirmed: true });
    const notice = refusedAsSharedSender(ctx, first, 'source_tag', 'a refund to the sender\'s address typed in, without a tag and with the confirmation,');
    ctx.expect(notice.context.source_tag === sourceTag, `the refusal names the source tag ${sourceTag} as the question to ask the customer (${String(notice.context.source_tag ?? 'none')})`);

    // The customer confirms the number the refusal named, and the merchant types it twice.
    const refund = await create(ctx, order, { ...typedIn, destinationTag: sourceTag, destinationTagRepeat: sourceTag }, 'the refund to the sender\'s address with the source tag typed twice');
    expectStated(ctx, refund, ctx.customerAccount, sourceTag, 'the sender\'s address as typed in');
    await payAndWait(ctx, refund);
  },

  'RF-22': async (ctx) => {
    const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    const half = halfOf(page.amountDisplayed);
    const part = await ctx.pay(page, half);
    await ctx.pollUntil(order, (s) => s.state === 'partial', 'partial', pace.orderPollMs);
    await received(ctx, order, part.hash);
    const refund = await create(ctx, order, { sourceHash: part.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });

    ctx.expect((await shop(ctx).refundNotice(order)) === 'open', 'the payment page shows that a refund is being processed, instead of asking for the rest');
    const status = await ctx.status(order);
    ctx.expect(status.state === 'refund' && status.refund === 'open', `the status answers refund (open) (${status.state}${status.refund ? ` ${status.refund}` : ''})`);
    const paid = amountValue(status.amount_paid);
    ctx.expect(paid !== null && sameDecimal(paid, half), `the status names what arrived as amount_paid, not what is left after the refund (${paid ?? 'nothing'})`);
    ctx.expect(status.redirect !== undefined, 'the status sends a page that is still open away');

    const cancelled = await shop(ctx).cancelRefund(refund.id);
    ctx.expect(cancelled.outcome === 'cancelled', `the refund is withdrawn (${cancelled.outcome})`);
    ctx.expect((await shop(ctx).refundNotice(order)) === null, 'the notice is gone');
    const open = await ctx.status(order);
    ctx.expect(open.state === 'partial' && open.redirect === undefined, `the status asks for the rest again and sends nobody away (${open.state}${open.redirect === undefined ? '' : ' + redirect'})`);
    const again = await ctx.driver.paymentPage(order);
    ctx.expect(again.state === 'partial' && again.paymentIdentifier === page.paymentIdentifier, 'the page asks for the rest again, on the same identifier');
  },
};

/** The refund cases, each followed by the withdrawal of what it left open. */
export const REFUND_RUNNERS: Record<string, CaseRunner> = Object.fromEntries(Object.entries(REFUND_CASES).map(([id, run]) => [id, leavesNoneOpen(run)]));
