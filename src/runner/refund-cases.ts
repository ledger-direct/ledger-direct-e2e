import { amountValue, decimalUnits, halfOf, sameDecimal, sumDecimals } from '../amounts.js';
import type { PaymentResult } from '../chains/chain.js';
import type { Driver, PaymentPageView, PlacedOrder, ReceivedPaymentView, RefundAnswer, RefundAsk, RefundView } from '../drivers/driver.js';
import { readPlatformState } from '../drivers/platform.js';
import type { CaseRunner } from './cases.js';
import { CaseContext, type MerchantPayment, sleep } from './context.js';
import { parseRefundRequest, refundAsset } from './refund-request.js';

/**
 * The refund cases (core docs/manual-tests/refund.md), for a native asset.
 *
 * **LedgerDirect never sends.** In every case the shop only hands out a payment request;
 * the harness plays the merchant and signs it from the shop's receiving account. What it
 * signs is what the request says (refund-request.ts): the cases compute no amount of a
 * refund, they read it. The two numbers a case does make up are the ones a person would:
 * "half of it", and "half a coin too much".
 *
 * Reading a refund's status makes the shop look at the ledger and book what it finds, so a
 * case that is about what the shop does by itself (RF-15) reads the list of received
 * payments instead, which asks no node and books nothing.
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

type RefundMethods = 'receivedPayments' | 'refundPreview' | 'createRefund' | 'refundStatus' | 'cancelRefund' | 'attachRefundHash' | 'refundNotice';
type RefundDriver = Driver & Required<Pick<Driver, RefundMethods>>;

/** The driver with its refund methods; the run has checked that the case's are there (needsDriver). */
function shop(ctx: CaseContext): RefundDriver {
  return ctx.driver as RefundDriver;
}

/** An order paid in full in the native asset, with the payment that settled it. */
async function settledOrder(ctx: CaseContext): Promise<{ order: PlacedOrder; page: PaymentPageView; paid: PaymentResult }> {
  const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
  const paid = await ctx.pay(page, page.amountDisplayed);
  const settled = await ctx.pollUntil(order, (s) => s.redirect !== undefined, 'the order to settle', pace.orderPollMs);
  ctx.expect(settled.state === 'settled', 'the order is settled');
  return { order, page, paid };
}

/**
 * The payment in the shop's list of what the order received.
 *
 * With `refresh` the shop is asked to fetch what is on the ledger first, for a payment on an
 * order nothing polls any more. The shop reads a receiving account at most every few seconds,
 * so a refresh right after another look answers what was stored before: it is asked again
 * until the payment is there or the case's time is up.
 */
async function received(ctx: CaseContext, order: PlacedOrder, hash: string, options: { refresh?: boolean } = {}): Promise<ReceivedPaymentView> {
  const deadline = Date.now() + ctx.timeoutMs;
  let payment: ReceivedPaymentView | undefined;
  do {
    payment = (await shop(ctx).receivedPayments(order, options)).find((p) => p.hash === hash);
    if (payment !== undefined || !options.refresh) break;
    await sleep(pace.refundPollMs);
  } while (Date.now() < deadline);
  ctx.expect(payment !== undefined, `the shop lists the payment ${hash.slice(0, 8)}… among what the order received`);
  return payment as ReceivedPaymentView;
}

function describeRefusal(answer: RefundAnswer): string {
  return (answer.refused ?? []).filter((n) => n.blocks).map((n) => n.code).join(', ') || 'no reason given';
}

/** Creates the refund, which the case expects to be accepted, and notes it. */
async function create(ctx: CaseContext, order: PlacedOrder, ask: RefundAsk): Promise<RefundView> {
  const answer = await shop(ctx).createRefund(order, ask);
  if (!answer.refund) throw new Error(`expectation failed: the refund is created (refused: ${describeRefusal(answer)})`);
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

/** Pays the refund's request as the merchant, to the customer of the run (requestOf), and waits until the shop has found the payment. */
async function payAndWait(ctx: CaseContext, refund: RefundView): Promise<{ executed: RefundView; tx: PaymentResult }> {
  const tx = await ctx.payAsMerchant(requestOf(ctx, refund));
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

function refusedWith(ctx: CaseContext, answer: RefundAnswer, code: string, what: string): void {
  const codes = (answer.refused ?? []).filter((n) => n.blocks).map((n) => n.code);
  ctx.expect(answer.refund === undefined && codes.includes(code), `${what} is refused with ${code}${answer.refund ? ' (it was created)' : codes.length > 0 ? ` (refused with ${codes.join(', ')})` : ''}`);
}

export const REFUND_RUNNERS: Record<string, CaseRunner> = {
  'RF-01': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    const payment = await received(ctx, order, paid.hash);
    ctx.expect(payment.sender === ctx.customerAccount, 'the shop names the customer as the sender');

    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    ctx.expect(refund.destination === ctx.customerAccount && refund.destinationTag === null, 'the refund goes to the sender, without a tag');
    ctx.expect(sameDecimal(refund.amount, payment.amount), `the refund asks for all the payment delivered (${refund.amount} of ${payment.amount})`);
    const request = requestOf(ctx, refund);
    ctx.expect(request.identifier === undefined, 'the request has no dt: a refund without a tag must not get tag 0');

    const { executed } = await payAndWait(ctx, refund);
    ctx.expect(executed.execution?.matchedBy === 'reference' && executed.execution.deviations.length === 0, 'matched by its reference, without a deviation');
    ctx.expect(executed.paymentUri === null, 'an executed refund is not offered for signing again');
    await expectBookedOnce(ctx, executed);
    ctx.expect((await platform(ctx, order)).refunded === 'full', 'the order shows as refunded');
  },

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

    const third = await shop(ctx).createRefund(order, { sourceHash: paid.hash, purpose: 'order_refund', amount: SMALLEST_NATIVE, ownWalletConfirmed: true });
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
    const ask: RefundAsk = { sourceHash: paid.hash, purpose: 'order_refund', amount: halfOf(payment.amount), ownWalletConfirmed: true };
    await create(ctx, order, ask);
    const second = await shop(ctx).createRefund(order, ask);
    refusedWith(ctx, second, 'duplicate_open_refund', 'a second refund to the same destination, tag, asset and amount');
  },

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
    const paid = amountValue(status.amount_paid);
    const both = sumDecimals([half, shortfall]);
    ctx.expect(paid !== null && (sameDecimal(paid, half) || (both !== null && sameDecimal(paid, both))), `the status names what arrived as amount_paid (${paid ?? 'nothing'})`);
    ctx.expect(status.redirect !== undefined, 'a page that is still open is sent away');
    ctx.expect((await platform(ctx, order)).paid === false, 'the order is not marked paid by itself');
    await received(ctx, order, late.hash, { refresh: true });
    // The refresh is a look at the ledger, and a look is what settles an order: it must not settle this one.
    ctx.expect((await platform(ctx, order)).paid === false, 'the order is still not marked paid once the shop has listed the late payment');

    // The scheduled task reads the receiving account and records the late payment on the refund.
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
  },

  'RF-18': async (ctx) => {
    const { order, paid } = await settledOrder(ctx);
    await ctx.driver.close(order);
    ctx.note('merchant cancelled the order');
    const payment = await received(ctx, order, paid.hash);
    ctx.expect(payment.limits.order_refund !== undefined && sameDecimal(payment.limits.order_refund, payment.amount), 'the payment is refundable in full although the order is cancelled');

    const refund = await create(ctx, order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    const { executed } = await payAndWait(ctx, refund);
    await expectBookedOnce(ctx, executed);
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
