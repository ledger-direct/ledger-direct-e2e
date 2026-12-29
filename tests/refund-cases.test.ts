import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CASES, findCase } from '../src/cases/catalogue.js';
import { GuardedLedger, parseBudget, SpendGuard } from '../src/chains/spend.js';
import { RUNNERS } from '../src/runner/cases.js';
import { CaseContext } from '../src/runner/context.js';
import { expectArrived, pace, REFUND_RUNNERS, requestOf } from '../src/runner/refund-cases.js';
import { resolveCaseIds, runCases } from '../src/runner/run.js';
import type { CaseResult } from '../src/report/report.js';
import type { Driver, PlacedOrder, RefundAsk } from '../src/drivers/driver.js';
import { readPlatformState } from '../src/drivers/platform.js';
import { SCHEMAS } from '../src/drivers/status.js';
import { treasurySeedVariable } from '../src/chains/index.js';
import { isolateEnv } from './env.js';
import { Wallet } from 'xrpl';
import type { PaymentRequest } from '../src/chains/chain.js';
import { type Fault, RefundShop } from './support/refund-shop.js';

isolateEnv(['LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED', 'LEDGERDIRECT_TESTNET_XAHAU_TREASURY_SEED', 'LD_E2E_SHOPWARE_SHOP_ACCOUNT', 'LEDGERDIRECT_TESTNET_SHOPWARE_SHOP_ADDRESS']);

const AUTOMATED = ['RF-01', 'RF-02', 'RF-03', 'RF-04', 'RF-05', 'RF-06', 'RF-07', 'RF-08', 'RF-09', 'RF-10', 'RF-11', 'RF-12', 'RF-13', 'RF-14', 'RF-15', 'RF-16', 'RF-17', 'RF-18', 'RF-20', 'RF-21', 'RF-22'];

/** The cases that pay from an account of their own, and change it. */
const OWN_CUSTOMER = ['RF-05', 'RF-06'];

/** The cases that refund to an address the customer named: an account of the case's own, never the treasury. */
const NAMED = ['RF-11', 'RF-12', 'RF-20'];

/** The shop a case is tried against: RF-09 is a case for Xahau, every other one for the XRP Ledger. */
function shopFor(id: string): RefundShop {
  return new RefundShop(id === 'RF-09' ? 'XAHAU' : 'XRPL');
}

const savedPace = { ...pace };

beforeEach(() => {
  pace.refundPollMs = 0;
  pace.orderPollMs = 0;
});

afterEach(() => {
  Object.assign(pace, savedPace);
});

/** One case against the shop in memory, as a run does it: fresh receiving account, the merchant's key in the case's hands. */
async function run(id: string, shop: RefundShop, options: { budget?: string; timeoutMs?: number; driver?: Driver } = {}): Promise<{ result: CaseResult; spent: Record<string, string> }> {
  process.env[treasurySeedVariable(shop.chain)] = shop.customer.seed!;
  const guard = new SpendGuard('50', options.budget ? parseBudget(options.budget) : undefined);
  const report = await runCases({ driver: options.driver ?? shop.driver(), ledger: new GuardedLedger(shop.ledger(), guard), baseUrl: 'http://shop.invalid', caseIds: [id], timeoutMs: options.timeoutMs ?? 50, version: 'test', log: () => {}, keepAccount: true });
  return { result: report.results[0], spent: guard.summary().spent };
}

describe('the refund cases with a runner', () => {
  it('are the ones planned for a native asset, and each is in the set refund', () => {
    expect(Object.keys(REFUND_RUNNERS)).toEqual(AUTOMATED);
    expect(resolveCaseIds('refund')).toEqual(AUTOMATED);
    for (const id of AUTOMATED) expect(RUNNERS[id], id).toBe(REFUND_RUNNERS[id]);
  });

  it('leave the cases of the later steps in the catalogue without a runner', () => {
    const without = CASES.filter((c) => c.id.startsWith('RF-') && !(c.id in RUNNERS)).map((c) => c.id);
    expect(without).toEqual(['RF-19']);
  });

  it.each(AUTOMATED)('%s passes against a shop that keeps the rules, and closes every refund it opened itself', async (id) => {
    const shop = shopFor(id);
    const { result } = await run(id, shop);

    expect(result.reason).toBeUndefined();
    expect(result.outcome).toBe('pass');
    expect(shop.openRefunds()).toEqual([]);
    expect(result.evidence.filter((e) => /still open when the case ended/.test(e.text))).toEqual([]);
  });

  it('leave no key in what a case reports', async () => {
    for (const id of AUTOMATED) {
      const shop = shopFor(id);
      const { result } = await run(id, shop);
      const said = JSON.stringify(result);
      expect(said, id).not.toContain(shop.merchant.seed);
      expect(said, id).not.toContain(shop.customer.seed);
      // The accounts a case made for itself: there are some to look at, and none of their keys is said.
      expect(shop.own.size, id).toBe(OWN_CUSTOMER.includes(id) || NAMED.includes(id) ? 1 : 0);
      for (const { wallet } of shop.own.values()) expect(said, id).not.toContain(wallet.seed);
    }
  });
});

/**
 * LedgerDirect never sends, and the harness computes no refund: the merchant's payments are
 * what the shop's request said, and they are charged like the customer's.
 */
describe('what the merchant signs', () => {
  it('is exactly the request the shop handed out: the customer, no tag, the amount, the reference', async () => {
    const shop = new RefundShop();
    await run('RF-01', shop);

    expect(shop.signedByMerchant).toHaveLength(1);
    const [signed] = shop.signedByMerchant;
    expect(signed.to).toBe(shop.customer.classicAddress);
    expect(signed.identifier).toBeUndefined();
    expect(signed.amount).toBe('0.8');
    expect(signed.asset).toBe('XRP');
    expect(signed.invoiceId).toMatch(/^[0-9A-F]{64}$/);
  });

  it('counts against the run\'s budget: the order and its refund', async () => {
    const { result, spent } = await run('RF-01', new RefundShop(), { budget: 'XRP=1.6' });
    expect(result.outcome).toBe('pass');
    expect(spent).toEqual({ XRP: '1.6' });

    const short = await run('RF-01', new RefundShop(), { budget: 'XRP=1.5' });
    expect(short.result.outcome).toBe('fail');
    expect(short.result.reason).toMatch(/refusing to pay 0.8 XRP: the run has spent 0.8 of its 1.5 XRP/);
  });

  it('never signs a request that is not test money, or one without a reference', async () => {
    for (const fault of ['mainnet-request', 'no-reference'] as const) {
      const shop = new RefundShop();
      shop.faults.add(fault);
      const { result } = await run('RF-01', shop);

      expect(result.outcome, fault).toBe('fail');
      expect(result.reason, fault).toMatch(fault === 'mainnet-request' ? /pays test money only/ : /invoiceid/);
      expect(shop.signedByMerchant, fault).toEqual([]);
    }
  });

  it('never signs a request in another asset than the refund\'s', async () => {
    const shop = new RefundShop();
    shop.faults.add('request-in-token');
    const { result } = await run('RF-01', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/the request is in the refund's asset \(RLUSD asked, the refund is in XRP\)/);
    expect(shop.signedByMerchant).toEqual([]);
  });

  // Every case that signs something read from a refund's request. RF-16 pays by hand, to the customer; RF-08 and RF-22 pay nothing back.
  const SIGNING = ['RF-01', 'RF-02', 'RF-03', 'RF-04', 'RF-07', 'RF-13', 'RF-14', 'RF-15', 'RF-17', 'RF-18'];

  it.each(SIGNING)('%s never signs a refund to another account than the customer of the run, although record and request agree', async (id) => {
    const shop = new RefundShop();
    shop.faults.add('refund-to-third');
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('fail');
    // RF-01 says so itself, before it reads the request; the others are stopped where the request is read.
    expect(result.reason).toMatch(id === 'RF-01' ? /the refund goes to the sender, without a tag/ : /the request pays the account this case expects, the customer of this run/);
    expect(result.reason).not.toContain(shop.merchant.seed);
    expect(shop.signedByMerchant).toEqual([]);
  });

  it('never signs a refund to another account than the customer of the run on Xahau either (RF-09)', async () => {
    const shop = new RefundShop('XAHAU');
    shop.faults.add('refund-to-third');
    const { result } = await run('RF-09', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/the refund goes to the sender, without a tag/);
    expect(shop.signedByMerchant).toEqual([]);
  });

  // The cases that refund to an address typed in: RF-11, RF-12 and RF-20 to an account of their own, RF-21 to the sender's.
  it.each(['RF-11', 'RF-12', 'RF-20', 'RF-21'])('%s never signs a refund to another account than the one the customer named, although record and request agree', async (id) => {
    const shop = new RefundShop();
    shop.faults.add('refund-to-third');
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/the refund goes to (the address the customer named|the sender's address as typed in), recorded as entered by hand \(r\w+, origin stated\)/);
    expect(shop.signedByMerchant).toEqual([]);
  });

  it('signs a refund to a named address as the request names it, with its tag, to the account the case made for it (RF-11)', async () => {
    const shop = new RefundShop();
    const { result, spent } = await run('RF-11', shop, { budget: 'XRP=1.6' });

    expect(result.outcome).toBe('pass');
    const [named] = [...shop.own.keys()];
    expect(named).not.toBe(shop.customer.classicAddress);
    expect(shop.signedByMerchant).toMatchObject([{ to: named, amount: '0.8', asset: 'XRP' }]);
    const [signed] = shop.signedByMerchant;
    const request = result.evidence.find((e) => e.text.startsWith('payment request: '))?.text ?? '';
    expect(signed.identifier).toMatch(/^\d+$/);
    expect(request).toContain(`&dt=${signed.identifier}&`);
    expect(request).toContain(`&invoiceid=${signed.invoiceId}&`);
    expect(spent).toEqual({ XRP: '1.6' });
  });

  it('leaves out the tag and nothing else where the case pays without it (RF-12)', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-12', shop);

    expect(result.outcome).toBe('pass');
    const [named] = [...shop.own.keys()];
    expect(shop.signedByMerchant).toMatchObject([{ to: named, amount: '0.8', asset: 'XRP' }]);
    const [signed] = shop.signedByMerchant;
    expect(signed.identifier).toBeUndefined();
    const request = result.evidence.find((e) => e.text.startsWith('payment request: '))?.text ?? '';
    expect(request).toMatch(/&dt=\d+&/);
    expect(request).toContain(`&invoiceid=${signed.invoiceId}&`);
    expect(result.evidence.some((e) => /dt \d+ is left out on purpose/.test(e.text))).toBe(true);
  });

  it('pays the sender\'s own address with the source tag in RF-21, the tag the refusal named', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-21', shop);

    expect(result.outcome).toBe('pass');
    const asked = /the refusal names the source tag (\d+)/.exec(result.evidence.map((e) => e.text).join('\n'))?.[1];
    expect(asked).toMatch(/^\d+$/);
    expect(shop.signedByMerchant).toMatchObject([{ to: shop.customer.classicAddress, identifier: asked, amount: '0.8', asset: 'XRP' }]);
  });

  it('signs on Xahau what the request names: XAH, and the request names Xahau\'s test network', async () => {
    const shop = new RefundShop('XAHAU');
    const { result, spent } = await run('RF-09', shop, { budget: 'XAH=1.6' });

    expect(result.outcome).toBe('pass');
    expect(shop.signedByMerchant).toMatchObject([{ to: shop.customer.classicAddress, amount: '0.8', asset: 'XAH' }]);
    expect(shop.signedByMerchant[0].identifier).toBeUndefined();
    expect(spent).toEqual({ XAH: '1.6' });
  });

  it('signs nothing to the customer either in the one case that pays by hand, beyond that payment', async () => {
    const shop = new RefundShop();
    shop.faults.add('refund-to-third');
    await run('RF-16', shop);

    expect(shop.signedByMerchant.map((signed) => signed.to)).toEqual([shop.customer.classicAddress]);
  });

  it('pays another account only where the case names it', async () => {
    const shop = new RefundShop();
    shop.faults.add('refund-to-third');
    const driver = shop.driver();
    const ledger = shop.ledger();
    const ctx = new CaseContext(driver, ledger, shop.customer.seed!, 50, () => {}, shop.shopConfig, shop.merchant.seed!);
    const order = await driver.placeOrder('XRP');
    const page = await driver.paymentPage(order);
    const paid = await ledger.pay({ seed: shop.customer.seed!, to: page.destinationAccount, identifier: page.paymentIdentifier, amount: page.amountDisplayed, asset: 'XRP' });
    await driver.status(order);
    const { refund } = await driver.createRefund!(order, { sourceHash: paid.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });

    expect(() => requestOf(ctx, refund!)).toThrow(/the request pays the account this case expects, the customer of this run/);
    expect(() => requestOf(ctx, refund!, shop.customer.classicAddress)).toThrow(/the request pays the account this case expects/);
    expect(requestOf(ctx, refund!, shop.third)).toMatchObject({ to: shop.third, amount: '0.8', asset: 'XRP' });
  });

  it('refunds nothing in a case it cannot play to the end: a partial status without the rest to pay', async () => {
    const shop = new RefundShop();
    shop.faults.add('partial-without-shortfall');
    const { result, spent } = await run('RF-17', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/the partial status names what is still to pay/);
    expect(shop.created).toBe(0);
    expect(shop.signedByMerchant).toEqual([]);
    // The customer's half is all that was paid.
    expect(spent).toEqual({ XRP: '0.4' });
  });

  it('does not ask for a refund\'s status in the case that is about what the shop does by itself', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-15', shop);

    expect(result.outcome).toBe('pass');
    expect(shop.statusRequests).toBe(0);
  });
});

/**
 * A case is worth what it catches. Each line is a shop that gets one rule wrong, the case
 * that is about that rule, and what the case says.
 */
describe('a shop that breaks a rule fails the case for it', () => {
  const broken: [Fault, string, RegExp][] = [
    ['no-booking', 'RF-01', /the execution is booked/],
    ['books-again', 'RF-01', /a second look finds it booked and books nothing again/],
    ['tag-zero', 'RF-01', /the request names the refund's destination and tag/],
    ['partial-shows-full', 'RF-02', /after the first part the order shows as partially refunded/],
    ['no-cap', 'RF-02', /a third refund of the smallest unit is refused with amount_exceeds_refundable/],
    ['no-cap', 'RF-03', /more than the excess is refused with amount_exceeds_surplus/],
    ['surplus-changes-state', 'RF-03', /the order is still paid/],
    ['wrong-asset-as-order-refund', 'RF-04', /an order refund of that payment is refused with purpose_not_allowed/],
    ['surplus-changes-state', 'RF-04', /the order's state does not change/],
    ['quotes-native', 'RF-05', /the order is quoted in RLUSD \(XRP\)/],
    ['sender-misread', 'RF-05', /the shop names the case's own customer as the sender/],
    ['trustline-stays', 'RF-05', /the customer's RLUSD trust line is gone from the ledger \(lines: RLUSD\)/],
    ['trustline-not-checked', 'RF-05', /a refund to the customer is refused with trustline_missing \(allowed\)/],
    ['trustline-without-asset', 'RF-05', /the refusal names the currency and the issuer of RLUSD \(\{\}\)/],
    ['preview-creates', 'RF-05', /nothing is created \(1 refund\(s\) of the payment\)/],
    ['sender-misread', 'RF-06', /the shop names the case's own customer as the sender/],
    ['flag-refused', 'RF-06', /RequireDest is set on the customer's account \(tecNO_PERMISSION\)/],
    ['require-dest-not-checked', 'RF-06', /a refund to the sender without a tag is refused with sender_may_be_shared, reason requires_tag \(confirmation_required\)/],
    ['wrong-shared-reason', 'RF-06', /a refund to the sender without a tag is refused with sender_may_be_shared, reason requires_tag \(reason source_unreadable\)/],
    ['confirmation-overrides-sender', 'RF-06', /the confirmation does not help: the same refund with it is refused with sender_may_be_shared, reason requires_tag \(allowed\)/],
    ['any-amount-executes', 'RF-07', /the finding amount_mismatch/],
    ['no-duplicate-lock', 'RF-08', /is refused with duplicate_open_refund \(it was created\)/],
    ['attach-wrong-hash', 'RF-07', /executed by the transaction the merchant named/],
    ['attach-says-reference', 'RF-07', /matched by attached, with the deviation amount/],
    ['xahau-request-on-xrpl', 'RF-09', /the request ends in network=XAHAUTESTNET \(https:\/\/xrplf\.org\/\/send\?.*&network=TESTNET\)/],
    ['source-tag-not-checked', 'RF-10', /a refund to the sender with the confirmation is refused with sender_may_be_shared, reason source_tag \(allowed\)/],
    ['wrong-shared-reason', 'RF-10', /a refund to the sender with the confirmation is refused with sender_may_be_shared, reason source_tag \(reason source_unreadable\)/],
    ['source-tag-hidden', 'RF-10', /is shown as a question to ask the customer \(the notice names none, the preview none\)/],
    ['source-tag-filled-in', 'RF-10', /the tag is filled in nowhere: the refund would carry none \(\d+\)/],
    ['cancelled-executes', 'RF-13', /the finding after_cancel/],
    ['attach-wrong-hash', 'RF-13', /executed by the transaction the merchant named/],
    ['attach-says-reference', 'RF-13', /matched by attached, with the deviation after_cancel/],
    ['no-duplicate-finding', 'RF-14', /the execution and the finding duplicate/],
    ['scheduler-ignores-refunds', 'RF-15', /the scheduler found the payment without anybody asking/],
    ['no-paid-before', 'RF-16', /the preview shows the earlier payment \(paid_before\)/],
    ['attach-wrong-hash', 'RF-16', /executed by the earlier transaction, matched by attached/],
    ['attach-says-reference', 'RF-16', /executed by the earlier transaction, matched by attached/],
    ['paid-after-refund', 'RF-17', /the order is not marked paid by itself/],
    ['no-hold', 'RF-17', /the status answers refund \(executed\), not settled \(partial\)/],
    ['hold-as-waiting', 'RF-17', /the status answers refund \(executed\), not settled \(waiting\)/],
    ['hold-swapped', 'RF-17', /the status answers refund \(executed\), not settled \(refund open\)/],
    ['refund-without-sum', 'RF-17', /the status names what arrived as amount_paid \(nothing\)/],
    ['hold-without-redirect', 'RF-17', /a page that is still open is sent away/],
    ['schema-1-with-refund-key', 'RF-17', /status payload: refund is not a key of schema 1/],
    ['schema-2-without-refund', 'RF-17', /status payload: refund is not present \(schema 2\)/],
    ['refresh-settles', 'RF-17', /the order is still not marked paid once the shop has listed the late payment/],
    ['no-payment-after-refund', 'RF-17', /the scheduler records the late payment on the refund as the finding payment_after_refund/],
    ['scheduler-ignores-refunds', 'RF-17', /the scheduler records the late payment on the refund as the finding payment_after_refund/],
    ['after-includes-before', 'RF-17', /and no other payment: not the one that was refunded \(2 finding/],
    ['payment-after-refund-twice', 'RF-17', /a second run of the scheduler records it no second time \(2 finding/],
    ['scheduler-settles', 'RF-17', /the scheduler does not mark the order paid either/],
    ['task-does-not-sync', 'RF-17', /the scheduler records the late payment on the refund as the finding payment_after_refund/],
    ['refresh-drops-hold', 'RF-17', /after the refresh the status still answers refund \(executed\) \(settled\)/],
    ['sum-gone-after-refresh', 'RF-17', /with the late payment stored the status still names what arrived as amount_paid \(nothing;/],
    ['cancelled-order-not-refundable', 'RF-18', /refundable in full although the order is cancelled/],
    ['close-does-not-cancel', 'RF-18', /the platform shows the order cancelled after the merchant cancelled it \(paid\)/],
    ['no-hold', 'RF-22', /the payment page shows that a refund is being processed/],
    ['hold-as-waiting', 'RF-22', /the status answers refund \(open\) \(waiting\)/],
    ['hold-swapped', 'RF-22', /the status answers refund \(open\) \(refund executed\)/],
    ['refund-without-sum', 'RF-22', /the status names what arrived as amount_paid, not what is left after the refund \(nothing\)/],
    ['hold-without-redirect', 'RF-22', /the status sends a page that is still open away/],
    ['hold-after-cancel', 'RF-22', /the status asks for the rest again and sends nobody away \(refund \+ redirect\)/],
    ['schema-1-refund-state', 'RF-22', /status payload: state is not one of waiting, partial, wrong_asset, settled, expired \(schema 1\)/],
    ['stated-as-sender', 'RF-11', /the refund goes to the address the customer named, recorded as entered by hand \(r\w+, origin sender\)/],
    ['typed-tag-dropped', 'RF-11', /the refund carries the tag as typed, \d+ \(none\)/],
    ['no-creator', 'RF-11', /who entered the address is on the record \(nobody\)/],
    ['tag-asks-confirmation', 'RF-11', /a refund to the named address with a tag and without the confirmation is created \(refused: confirmation_required\)/],
    ['request-without-dt', 'RF-11', /the request names the refund's destination and tag/],
    ['tagless-executes', 'RF-12', /the refund stays awaiting_execution: a payment without its tag executes nothing \(executed\)/],
    ['mismatch-as-amount', 'RF-12', /the payment is the finding tag_mismatch \(amount_mismatch\)/],
    ['books-findings', 'RF-12', /nothing is booked: no booking on the refund, and the order does not show as refunded \(refunded_partially, order refunded_partially\)/],
    ['typed-tag-dropped', 'RF-12', /the refund carries the tag as typed, \d+ \(none\)/],
    ['stated-without-confirmation', 'RF-20', /a refund to the named address without a tag and without the confirmation is refused with confirmation_required \(it was created\)/],
    ['confirmation-not-recorded', 'RF-20', /the merchant's confirmation is on the record \(attestation none\)/],
    ['stated-as-sender', 'RF-20', /recorded as entered by hand \(r\w+, origin sender\)/],
    ['tag-zero', 'RF-20', /the request names the refund's destination and tag/],
    ['typed-sender-escapes', 'RF-21', /a refund to the sender's address typed in, without a tag and with the confirmation, is refused with sender_may_be_shared, reason source_tag \(it was created\)/],
    ['confirmation-overrides-sender', 'RF-21', /is refused with sender_may_be_shared, reason source_tag \(it was created\)/],
    ['wrong-shared-reason', 'RF-21', /is refused with sender_may_be_shared, reason source_tag \(reason source_unreadable\)/],
    ['source-tag-hidden', 'RF-21', /the refusal names the source tag \d+ as the question to ask the customer \(none\)/],
    ['typed-sender-tag-refused', 'RF-21', /the refund to the sender's address with the source tag typed twice is created \(refused: tag_invalid,/],
    ['no-creator', 'RF-21', /who entered the address is on the record \(nobody\)/],
  ];

  it.each(broken)('%s: %s', async (fault, id, says) => {
    const shop = shopFor(id);
    shop.faults.add(fault);
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(says);
  });

  it('has a broken shop for every case with a runner', () => {
    expect([...new Set(broken.map(([, id]) => id))].sort()).toEqual(AUTOMATED);
  });
});

/**
 * RF-17 runs the scheduled task before the merchant's refresh: the task has to read the
 * receiving account itself, and a refresh would have stored the late payment for it.
 */
describe('the refresh in RF-17, after the scheduled task', () => {
  it('lists the late payment the task stored, also when the shop throttled the refresh', async () => {
    const shop = new RefundShop();
    shop.throttledRefreshes = 1;
    const { result } = await run('RF-17', shop);

    expect(result.reason).toBeUndefined();
    expect(shop.refreshes).toBe(1);
  });

  it('comes too late to cover for a task that does not read the receiving account', async () => {
    const shop = new RefundShop();
    shop.faults.add('task-does-not-sync');
    const { result } = await run('RF-17', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/the scheduler records the late payment on the refund as the finding payment_after_refund/);
    expect(shop.refreshes).toBe(0);
  });
});

/** RF-18 where the platform cancels no paid order (Magento): the driver says so, and the case cancels before it pays. */
describe('RF-18 on a platform that cancels no paid order', () => {
  const magentoLike = (): RefundShop => Object.assign(new RefundShop(), { cancelsPaidOrders: false });
  /** The shop's driver without the platform's word on whether the order is cancelled, as Shopware's driver is. */
  const silentOnCancelled = (shop: RefundShop): Driver => {
    const driver = shop.driver() as Driver & { orderState: (order: PlacedOrder) => Promise<Record<string, unknown>> };
    const orderState = driver.orderState;
    return Object.assign(driver, {
      orderState: async (order: PlacedOrder) => {
        const raw = await orderState(order);
        const { is_cancelled: _unsaid, ...state } = raw.state as Record<string, unknown>;
        return { ...raw, state };
      },
    });
  };

  it('cancels the order first, pays it with the request read before, and refunds that payment', async () => {
    const shop = magentoLike();
    const { result } = await run('RF-18', shop);

    expect(result.reason).toBeUndefined();
    expect(result.outcome).toBe('pass');
    expect(result.evidence.some((e) => /cancelled the order before it was paid/.test(e.text))).toBe(true);
    expect(result.evidence.map((e) => e.text).filter((t) => t.startsWith('ok: the platform'))).toEqual([
      'ok: the platform shows the order cancelled after the merchant cancelled it (cancelled)',
      'ok: the platform shows the order cancelled after the refresh fetched the payment (cancelled)',
      'ok: the platform does not show the cancelled order paid after the refresh fetched the payment (cancelled)',
    ]);
    // Nothing waits on a cancelled order: the merchant's refresh fetched the payment.
    expect(shop.refreshes).toBe(1);
    expect(shop.signedByMerchant).toHaveLength(1);
  });

  it('refreshes until the shop lists the payment, when it read the account a moment ago', async () => {
    const shop = magentoLike();
    shop.throttledRefreshes = 2;
    const { result } = await run('RF-18', shop);

    expect(result.outcome).toBe('pass');
    expect(shop.refreshes).toBe(3);
  });

  it('fails where the driver does not say so: the shop refuses to cancel the paid order', async () => {
    const shop = magentoLike();
    const { result } = await run('RF-18', shop, { driver: { ...shop.driver(), cancelsPaidOrders: undefined } });

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/has money on it and cannot be cancelled/);
  });

  it('still fails on a shop that does not refund a payment on a cancelled order', async () => {
    const shop = magentoLike();
    shop.faults.add('cancelled-order-not-refundable');
    const { result } = await run('RF-18', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/refundable in full although the order is cancelled/);
  });

  it('pays first and cancels after on a platform that cancels a paid order, without a refresh', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-18', shop);

    expect(result.outcome).toBe('pass');
    expect(result.evidence.some((e) => e.text === 'merchant cancelled the order')).toBe(true);
    expect(result.evidence.some((e) => e.text === 'ok: the platform shows the order cancelled after the merchant cancelled it (cancelled)')).toBe(true);
    expect(shop.refreshes).toBe(0);
  });

  it.each([
    ['close-does-not-cancel', /the platform shows the order cancelled after the merchant cancelled it \(open\)/, 0],
    ['refresh-settles', /the platform shows the order cancelled after the refresh fetched the payment \(paid\)/, 1],
    ['refresh-pays-cancelled', /the platform does not show the cancelled order paid after the refresh fetched the payment \(cancelled\)/, 1],
  ] as const)('stops before any refund where the order is not shown cancelled and unpaid: %s', async (fault, says, refreshes) => {
    const shop = magentoLike();
    shop.faults.add(fault);
    const { result } = await run('RF-18', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(says);
    expect(shop.refreshes).toBe(refreshes);
    expect(shop.created).toBe(0);
    expect(shop.signedByMerchant).toEqual([]);
  });

  it.each([
    ['cancels no paid order', magentoLike, 2],
    ['cancels a paid order', () => new RefundShop(), 1],
  ] as const)('notes, and does not fail, where the driver does not say whether the order is cancelled (a platform that %s)', async (_platform, make, notes) => {
    const shop = make();
    shop.faults.add('close-does-not-cancel');
    if (!shop.cancelsPaidOrders) shop.faults.add('refresh-pays-cancelled');
    const { result } = await run('RF-18', shop, { driver: silentOnCancelled(shop) });

    expect(result.reason).toBeUndefined();
    expect(result.outcome).toBe('pass');
    expect(result.evidence.filter((e) => /^not checked after .*: the [\w-]+ driver does not say whether the platform shows the order cancelled$/.test(e.text))).toHaveLength(notes);
  });
});

describe('the list of received payments, read as stored', () => {
  it('is not asked for where the list is read as stored: one request, no waiting', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-08', shop);

    expect(result.outcome).toBe('pass');
    expect(shop.refreshes).toBe(0);
  });

  it('a stored list that lacks the payment fails the case at once, not after the case\'s time', async () => {
    const shop = new RefundShop();
    shop.faults.add('lists-nothing');
    const { result } = await run('RF-08', shop, { timeoutMs: 60_000 });

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/the shop lists the payment/);
    expect(shop.lists).toBe(1);
  });
});

describe('the refund cases and the run', () => {
  it('names what each needs of a driver, and a driver without it skips the case', async () => {
    for (const id of AUTOMATED) {
      const spec = findCase(id)!;
      expect(spec.needsDriver, id).toContain('receivedPayments');
      const shop = shopFor(id);
      const bare = { name: 'magento', configure: async () => {} } as never;
      process.env[treasurySeedVariable(shop.chain)] = shop.customer.seed!;
      const report = await runCases({ driver: bare, ledger: shop.ledger(), baseUrl: 'http://shop.invalid', caseIds: [id], timeoutMs: 50, version: 'test', log: () => {} });
      expect(report.results[0].outcome, id).toBe('skip');
      expect(report.results[0].reason, id).toMatch(/the magento driver has no/);
    }
  });

  it('declares the driver methods a case calls, through its helpers too, and no other', async () => {
    // A case that calls a method its catalogue entry does not name would crash on a driver that passed the check;
    // one that names a method it never calls is skipped on a driver that could run it.
    const optional = ['receivedPayments', 'refundPreview', 'createRefund', 'refundStatus', 'cancelRefund', 'attachRefundHash', 'refundNotice'];
    for (const id of AUTOMATED) {
      const shop = shopFor(id);
      const called = new Set<string>();
      const watched = new Proxy(shop.driver(), {
        get(target, property, receiver) {
          const value: unknown = Reflect.get(target, property, receiver);
          if (typeof value !== 'function' || typeof property !== 'string') return value;
          return (...args: unknown[]): unknown => {
            called.add(property);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const { result } = await run(id, shop, { driver: watched });

      expect(result.outcome, id).toBe('pass');
      expect(optional.filter((method) => called.has(method)).sort(), id).toEqual([...(findCase(id)!.needsDriver ?? [])].sort());
    }
  });
});

/**
 * The core refuses a second open refund with the same paying account, destination, tag, asset
 * and amount, whatever the order, and the cases of a run share the paying account and the
 * customer. So no case may leave a refund open behind it.
 */
describe('no refund left open behind a case', () => {
  async function runMany(ids: string[], shop: RefundShop): Promise<CaseResult[]> {
    process.env[treasurySeedVariable(shop.chain)] = shop.customer.seed!;
    const report = await runCases({ driver: shop.driver(), ledger: new GuardedLedger(shop.ledger(), new SpendGuard('50')), baseUrl: 'http://shop.invalid', caseIds: ids, timeoutMs: 50, version: 'test', log: () => {}, keepAccount: true });
    return report.results;
  }
  const withdrawnByRunner = (result: CaseResult) => result.evidence.filter((e) => /still open when the case ended: withdrawn/.test(e.text));

  it('lets RF-13, RF-14 and RF-15 create their refund after RF-08, in one run with the same order total', async () => {
    const shop = new RefundShop();
    const results = await runMany(['RF-08', 'RF-13', 'RF-14', 'RF-15'], shop);

    expect(results.map((r) => [r.id, r.outcome, r.reason])).toEqual([['RF-08', 'pass', undefined], ['RF-13', 'pass', undefined], ['RF-14', 'pass', undefined], ['RF-15', 'pass', undefined]]);
    expect(shop.openRefunds()).toEqual([]);
  });

  it('lets the cases of a destination the customer named run after RF-08 and after each other, and before a refund to the sender', async () => {
    const shop = new RefundShop();
    const ids = ['RF-08', 'RF-11', 'RF-12', 'RF-20', 'RF-21', 'RF-01'];
    const results = await runMany(ids, shop);

    expect(results.map((r) => [r.id, r.outcome, r.reason])).toEqual(ids.map((id) => [id, 'pass', undefined]));
    expect(results.flatMap(withdrawnByRunner)).toEqual([]);
    expect(shop.openRefunds()).toEqual([]);
  });

  it('RF-12 withdraws its refund once the finding shows', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-12', shop);

    expect(result.outcome).toBe('pass');
    expect(result.evidence.filter((e) => /withdrawn by the case \(cancelled\)/.test(e.text))).toHaveLength(1);
    expect(withdrawnByRunner(result)).toEqual([]);
    expect(shop.openRefunds()).toEqual([]);
  });

  it('RF-08 withdraws the refund it opened itself', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-08', shop);

    expect(result.outcome).toBe('pass');
    expect(result.evidence.filter((e) => /withdrawn by the case \(cancelled\)/.test(e.text))).toHaveLength(1);
    expect(withdrawnByRunner(result)).toEqual([]);
    expect(shop.openRefunds()).toEqual([]);
  });

  it('RF-08 withdraws it also when it fails, and the run what a broken shop created besides', async () => {
    const shop = new RefundShop();
    shop.faults.add('no-duplicate-lock');
    const { result } = await run('RF-08', shop);

    expect(result.outcome).toBe('fail');
    expect(result.evidence.filter((e) => /withdrawn by the case \(cancelled\)/.test(e.text))).toHaveLength(1);
    expect(withdrawnByRunner(result)).toHaveLength(1);
    expect(shop.openRefunds()).toEqual([]);
  });

  it.each([
    // The run's second try gets the same answer: not withdrawn, and it says so.
    ['cancel-not-verified', /the shop answers the withdrawal of refund \w+ with cancelled \(not_verified\)/, /still open when the case ended and is not withdrawn \(not_verified\)/],
    // The shop says cancelled without storing it, to the run as well; the case's read-back is what catches it.
    ['cancel-not-stored', /refund \w+ reads back as cancelled \(awaiting_execution\)/, /still open when the case ended: withdrawn \(cancelled\)/],
  ] as const)('RF-08 and RF-12 fail when their withdrawal does not take (%s), and the run says what it got', async (fault, reason, net) => {
    for (const id of ['RF-08', 'RF-12']) {
      const shop = new RefundShop();
      shop.faults.add(fault);
      const { result } = await run(id, shop);

      expect(result.outcome, id).toBe('fail');
      expect(result.reason, id).toMatch(reason);
      expect(shop.openRefunds(), id).toHaveLength(1);
      expect(result.evidence.filter((e) => net.test(e.text)), id).toHaveLength(1);
    }
  });

  it('RF-08 that failed keeps its own failure when the withdrawal fails too, and notes the withdrawal', async () => {
    const shop = new RefundShop();
    shop.faults.add('no-duplicate-lock');
    shop.faults.add('cancel-throws');
    const { result } = await run('RF-08', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/is refused with duplicate_open_refund/);
    expect(result.evidence.filter((e) => /could not withdraw refund \w+ after the case failed: the shop answered 500/.test(e.text))).toHaveLength(1);
  });

  it.each(['RF-01', 'RF-07', 'RF-13'])('%s, stopped right after creating its refund, leaves it withdrawn by the run and says so', async (id) => {
    const shop = new RefundShop();
    shop.faults.add('no-reference');
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('fail');
    expect(withdrawnByRunner(result)).toHaveLength(1);
    expect(shop.openRefunds()).toEqual([]);
    expect(shop.signedByMerchant).toEqual([]);
  });
});

/**
 * RF-05 and RF-06 change the customer's account: a trust line, a flag. They do it on an account
 * of the case's own, never the treasury's, and send what it holds back afterwards.
 */
describe('the customer account of a case\'s own', () => {
  it.each(OWN_CUSTOMER)('%s changes only that account, and sends it back to the treasury', async (id) => {
    const shop = new RefundShop();
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('pass');
    const own = [...shop.own.keys()];
    expect(own).toHaveLength(1);
    expect(shop.accountChanges.map((change) => change.address)).toEqual(own);
    expect(shop.swept).toEqual(own);
  });

  it.each(OWN_CUSTOMER)('%s sends it back also when the case fails', async (id) => {
    const shop = new RefundShop();
    shop.faults.add('sender-misread');
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('fail');
    expect(shop.swept).toEqual([...shop.own.keys()]);
  });

  it('RF-05 has the treasury send exactly what the order asks, and pays all of it: both count against the budget', async () => {
    const shop = new RefundShop();
    const { result, spent } = await run('RF-05', shop, { budget: 'RLUSD=2' });

    expect(result.outcome).toBe('pass');
    expect(spent).toEqual({ RLUSD: '2' });
    const [own] = [...shop.own.values()];
    expect(own.lines.has('RLUSD')).toBe(false);
  });

  it.each(['XRPL', 'XAHAU'] as const)('RF-06 on %s has the treasury send what the order asks, and pays all of it: both count against the budget', async (chain) => {
    const shop = new RefundShop(chain);
    const { result, spent } = await run('RF-06', shop);

    expect(result.reason).toBeUndefined();
    expect(result.outcome).toBe('pass');
    expect(spent).toEqual({ [shop.nativeAsset]: '1.6' });
  });

  it('RF-05 sends no token to an account for an order that is not quoted in it', async () => {
    const shop = new RefundShop();
    shop.faults.add('quotes-native');
    const { spent } = await run('RF-05', shop);

    expect(spent).toEqual({});
  });
});

/**
 * RF-17 reads the status once more after the refresh. Its refund is executed by then, so the
 * case itself only ever takes the second branch; the first is tried here, against the shop in
 * memory with a refund that is still open.
 */
/**
 * RF-11, RF-12 and RF-20 refund to an address the customer named. It is an account of the case's
 * own, made before the order, never changed and sent back to the treasury afterwards; never the
 * treasury, which pays the orders. RF-21 names the sender's own address and makes none.
 */
describe('the address a customer names', () => {
  it.each(NAMED)('%s refunds to an account of the case\'s own, changes nothing on it, and sends it back to the treasury', async (id) => {
    const shop = new RefundShop();
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('pass');
    const own = [...shop.own.keys()];
    expect(own).toHaveLength(1);
    expect(own).not.toContain(shop.customer.classicAddress);
    expect(shop.accountChanges).toEqual([]);
    expect(shop.signedByMerchant.map((signed) => signed.to)).toEqual(own);
    expect(shop.swept).toEqual(own);
  });

  it.each(NAMED)('%s sends it back also when the case fails, and leaves no refund open', async (id) => {
    const shop = new RefundShop();
    shop.faults.add('no-creator');
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('fail');
    expect(shop.swept).toEqual([...shop.own.keys()]);
    expect(shop.openRefunds()).toEqual([]);
  });

  it.each(['RF-11', 'RF-12', 'RF-20', 'RF-21'])('%s waits for the shop to look at the ledger: a throttled answer shows the payment not yet', async (id) => {
    const shop = new RefundShop();
    shop.throttledStatuses = 2;
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('pass');
    expect(shop.throttledStatuses).toBe(0);
    expect(shop.statusRequests).toBeGreaterThanOrEqual(3);
  });

  it('RF-21 makes no account: the address it names is the sender\'s own', async () => {
    const shop = new RefundShop();
    const { result } = await run('RF-21', shop);

    expect(result.outcome).toBe('pass');
    expect(shop.own.size).toBe(0);
    expect(shop.swept).toEqual([]);
  });
});

describe('what the status names as amount_paid once a payment after a refund is stored', () => {
  async function paidAgainWhileOpen(shop: RefundShop) {
    const driver = shop.driver();
    const ledger = shop.ledger();
    const ctx = new CaseContext(driver, ledger, shop.customer.seed!, 50, () => {}, shop.shopConfig, shop.merchant.seed!);
    const order = await driver.placeOrder('XRP');
    const page = await driver.paymentPage(order);
    const pay = (amount: string) => ledger.pay({ seed: shop.customer.seed!, to: page.destinationAccount, identifier: page.paymentIdentifier, amount, asset: 'XRP' });
    const first = await pay('0.4');
    await driver.status(order);
    await driver.createRefund!(order, { sourceHash: first.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    await pay('0.4');
    await driver.receivedPayments!(order, { refresh: true });
    return { ctx, status: await ctx.status(order) };
  }

  it('is all that arrived while the refund is open', async () => {
    const { ctx, status } = await paidAgainWhileOpen(new RefundShop());

    expect(status).toMatchObject({ state: 'refund', refund: 'open', amount_paid: 0.8 });
    expect(() => expectArrived(ctx, status, '0.4', '0.8')).not.toThrow();
  });

  it('is not what is left after an open refund', async () => {
    const shop = new RefundShop();
    shop.faults.add('net-amount-paid');
    const { ctx, status } = await paidAgainWhileOpen(shop);

    expect(status).toMatchObject({ state: 'refund', refund: 'open', amount_paid: 0.4 });
    expect(() => expectArrived(ctx, status, '0.4', '0.8')).toThrow(/while the refund is open the status names all that arrived as amount_paid, the late payment included \(0.4 of 0.8\)/);
  });

  it('may stay what arrived before once the refund is executed: the payment\'s record is closed', async () => {
    const { ctx, status } = await paidAgainWhileOpen(new RefundShop());
    const executed = { ...status, refund: 'executed' as const };

    expect(() => expectArrived(ctx, { ...executed, amount_paid: 0.4 }, '0.4', '0.8')).not.toThrow();
    expect(() => expectArrived(ctx, { ...executed, amount_paid: 0.8 }, '0.4', '0.8')).not.toThrow();
    expect(() => expectArrived(ctx, { ...executed, amount_paid: null }, '0.4', '0.8')).toThrow(/still names what arrived as amount_paid \(nothing;/);
  });
});

/**
 * The shop in memory is what the cases are tried against, so it must not be kinder than a
 * shop: it knows a payment only after a look at the ledger, and it has two keys.
 */
describe('the shop in memory', () => {
  it('lists a payment only once a look at the ledger has found it', async () => {
    const shop = new RefundShop();
    const driver = shop.driver();
    const ledger = shop.ledger();
    const order = await driver.placeOrder('XRP');
    const page = await driver.paymentPage(order);
    const pay = (amount: string) => ledger.pay({ seed: shop.customer.seed!, to: page.destinationAccount, identifier: page.paymentIdentifier, amount, asset: 'XRP' });

    await pay('0.4');
    expect(await driver.receivedPayments!(order)).toEqual([]);
    await driver.status(order);
    expect(await driver.receivedPayments!(order)).toHaveLength(1);

    // An order a refund holds: a status request answers from what is stored.
    const [first] = await driver.receivedPayments!(order);
    await driver.createRefund!(order, { sourceHash: first.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    const late = await pay('0.4');
    await driver.status(order);
    expect((await driver.receivedPayments!(order)).map((p) => p.hash)).toEqual([first.hash]);

    shop.throttledRefreshes = 1;
    expect((await driver.receivedPayments!(order, { refresh: true })).map((p) => p.hash)).toEqual([first.hash]);
    expect((await driver.receivedPayments!(order, { refresh: true })).map((p) => p.hash)).toEqual([late.hash, first.hash]);
    expect((await driver.receivedPayments!(order)).map((p) => p.hash)).toEqual([late.hash, first.hash]);
  });

  it('answers the core\'s status: a held order is refund, and its scheduler records a payment after the refund once', async () => {
    const shop = new RefundShop();
    const driver = shop.driver();
    const ledger = shop.ledger();
    const order = await driver.placeOrder('XRP');
    const page = await driver.paymentPage(order);
    const pay = (amount: string) => ledger.pay({ seed: shop.customer.seed!, to: page.destinationAccount, identifier: page.paymentIdentifier, amount, asset: 'XRP' });

    const first = await pay('0.4');
    expect(await driver.status(order)).toEqual({ schema_version: 2, state: 'partial', base_asset: 'XRP', amount_requested: 0.8, amount_paid: 0.4, shortfall: 0.4, seconds_left: null, refund: null });
    const { refund } = await driver.createRefund!(order, { sourceHash: first.hash, purpose: 'order_refund', everything: true, ownWalletConfirmed: true });
    const late = await pay('0.4');
    // No refresh: the scheduler reads the receiving account itself before it looks.
    await driver.safetyNet();
    await driver.safetyNet();

    const listed = (await driver.receivedPayments!(order)).find((p) => p.hash === first.hash);
    expect(listed?.refunds.find((r) => r.id === refund!.id)?.findings).toEqual([{ code: 'payment_after_refund', hash: late.hash }]);
    const held = await driver.status(order);
    expect(held).toEqual({ schema_version: 2, state: 'refund', base_asset: 'XRP', amount_requested: 0.8, amount_paid: 0.8, shortfall: null, seconds_left: null, refund: 'open', redirect: 'http://shop.invalid/pay' });
    expect(Object.keys(held)).toEqual([...SCHEMAS[2].keys, 'redirect']);
    expect(await readPlatformState(driver, order)).toMatchObject({ name: 'paid_partially', paid: false });
  });

  it('is a ledger for a case\'s own account too: a line is deleted at zero only, a flag refuses what it should, and nothing else is changed', async () => {
    const shop = new RefundShop();
    const ledger = shop.ledger();
    await ledger.createFresh({ trustlines: true });
    const own = await ledger.createFresh({ trustlines: true });
    const bare = await ledger.createFresh({ trustlines: false });

    expect((await ledger.pay({ seed: shop.customer.seed!, to: bare.address, amount: '1', asset: 'RLUSD' })).result).toBe('tecPATH_DRY');
    expect((await ledger.pay({ seed: shop.customer.seed!, to: own.address, amount: '1', asset: 'RLUSD' })).validated).toBe(true);
    expect((await ledger.pay({ seed: own.seed, to: shop.merchant.classicAddress, amount: '2', asset: 'RLUSD' })).result).toBe('tecPATH_PARTIAL');
    await ledger.removeTrustline!(own.seed, 'RLUSD');
    expect((await ledger.balances(own.address)).trustlines).toEqual(['RLUSD']);
    await ledger.pay({ seed: own.seed, to: shop.merchant.classicAddress, identifier: '7', amount: '1', asset: 'RLUSD' });
    await ledger.removeTrustline!(own.seed, 'RLUSD');
    expect((await ledger.balances(own.address)).trustlines).toEqual([]);

    await ledger.requireDestinationTag!(bare.seed);
    expect((await ledger.pay({ seed: shop.customer.seed!, to: bare.address, amount: '1', asset: 'XRP' })).result).toBe('tecDST_TAG_NEEDED');
    await expect(ledger.requireDestinationTag!(shop.customer.seed!)).rejects.toThrow(/no case's own account/);
    await expect(ledger.removeTrustline!(shop.merchant.seed!, 'RLUSD')).rejects.toThrow(/no case's own account/);
    expect(shop.accountChanges.map((change) => change.address)).toEqual([own.address, own.address, bare.address]);
  });

  it('holds the core\'s lock across orders: one open refund per destination, tag, asset and amount, in the preview too', async () => {
    const shop = new RefundShop();
    const driver = shop.driver();
    const ledger = shop.ledger();
    const paidOrder = async () => {
      const order = await driver.placeOrder('XRP');
      const page = await driver.paymentPage(order);
      const paid = await ledger.pay({ seed: shop.customer.seed!, to: page.destinationAccount, identifier: page.paymentIdentifier, amount: '0.8', asset: 'XRP' });
      await driver.status(order);
      return { order, hash: paid.hash };
    };
    const one = await paidOrder();
    const two = await paidOrder();
    const half = (hash: string, amount = '0.4'): RefundAsk => ({ sourceHash: hash, purpose: 'order_refund', amount, ownWalletConfirmed: true });

    const first = (await driver.createRefund!(one.order, half(one.hash))).refund!;
    const preview = await driver.refundPreview!(two.order, half(two.hash));
    expect(preview.notices).toContainEqual({ code: 'duplicate_open_refund', blocks: true, context: { refund: first.id } });
    expect((await driver.createRefund!(two.order, half(two.hash))).refused?.map((n) => n.code)).toEqual(['duplicate_open_refund']);
    const other = (await driver.createRefund!(two.order, half(two.hash, '0.3'))).refund!;
    expect(other.amount).toBe('0.3');

    await driver.cancelRefund!(first.id);
    expect((await driver.createRefund!(two.order, half(two.hash))).refund?.amount).toBe('0.4');
  });

  /** An order the customer paid in full with a source tag, and an account of a case's own to name as another address. */
  async function paidWithSourceTag(shop: RefundShop) {
    const driver = shop.driver();
    const ledger = shop.ledger();
    await ledger.createFresh(); // the run's receiving account
    const named = (await ledger.createFresh()).address;
    const order = await driver.placeOrder('XRP');
    const page = await driver.paymentPage(order);
    const paid = await ledger.pay({ seed: shop.customer.seed!, to: page.destinationAccount, identifier: page.paymentIdentifier, amount: '0.8', asset: 'XRP', sourceTag: '4711' });
    await driver.status(order);
    return { driver, ledger, named, order, ask: { sourceHash: paid.hash, purpose: 'order_refund', amount: '0.4' } as RefundAsk };
  }

  it('reads a destination as the core does: an address typed in, its tag typed twice, the sender\'s rule for its own address typed in', async () => {
    const shop = new RefundShop();
    const { driver, named, order, ask } = await paidWithSourceTag(shop);
    const refused = async (more: Partial<RefundAsk>) => (await driver.createRefund!(order, { ...ask, ...more })).refused?.filter((n) => n.blocks).map((n) => [n.code, n.context.reason]);

    expect(await refused({ destination: named, destinationTag: '7', destinationTagRepeat: '8' })).toContainEqual(['tag_invalid', 'repetition_differs']);
    expect(await refused({ destination: named, destinationTag: '7', destinationTagRepeat: '' })).toContainEqual(['tag_invalid', 'repetition_differs']);
    expect(await refused({ destination: named, destinationTag: '7a', destinationTagRepeat: '7a' })).toContainEqual(['tag_invalid', 'not_a_tag']);
    expect(await refused({ destination: named, destinationTag: '4294967296', destinationTagRepeat: '4294967296' })).toContainEqual(['tag_invalid', 'not_a_tag']);
    // The sender's address taken from the payment is never combined with a typed tag.
    expect(await refused({ destinationTag: '4711', destinationTagRepeat: '4711' })).toContainEqual(['tag_invalid', 'tag_without_destination']);
    // An address the ledger does not know gets nothing below the reserve.
    expect(await refused({ destination: Wallet.generate().classicAddress, ownWalletConfirmed: true })).toEqual([['destination_not_activated', undefined]]);
    expect(await refused({ destination: named })).toEqual([['confirmation_required', undefined]]);
    expect(await refused({ destination: shop.customer.classicAddress, ownWalletConfirmed: true })).toEqual([['sender_may_be_shared', 'source_tag']]);

    // The same tag typed twice, once with a leading zero: no confirmation asked for, and none on the record.
    const tagged = (await driver.createRefund!(order, { ...ask, destination: named, destinationTag: '07', destinationTagRepeat: '7' })).refund!;
    expect(tagged).toMatchObject({ destination: named, destinationTag: '7', destinationOrigin: 'stated', attestation: null, createdBy: 'admin' });
    expect(tagged.paymentUri).toContain(`to=${named}&dt=7&`);
    // The sender's own address typed in, with the source tag as its tag.
    const own = (await driver.createRefund!(order, { ...ask, destination: shop.customer.classicAddress, destinationTag: '4711', destinationTagRepeat: '4711' })).refund!;
    expect(own).toMatchObject({ destination: shop.customer.classicAddress, destinationTag: '4711', destinationOrigin: 'stated', attestation: null });
    // The address typed in without a tag, with the confirmation: the confirmation on the record, no dt in the request.
    const shop2 = new RefundShop();
    const plain = await paidWithSourceTag(shop2);
    const toNamed = (await plain.driver.createRefund!(plain.order, { ...plain.ask, destination: plain.named, ownWalletConfirmed: true })).refund!;
    expect(toNamed).toMatchObject({ destinationTag: null, destinationOrigin: 'stated', attestation: 'own_wallet' });
    expect(toNamed.paymentUri).not.toContain('dt=');
  });

  it('holds a payment that names a refund against its destination, then its tag, then its amount, as the core\'s matcher does', async () => {
    const shop = new RefundShop();
    const { driver, ledger, named, order, ask } = await paidWithSourceTag(shop);
    const refund = (await driver.createRefund!(order, { ...ask, destination: named, destinationTag: '7', destinationTagRepeat: '7' })).refund!;
    const pay = (changed: Partial<PaymentRequest>) => ledger.pay({ seed: shop.merchant.seed!, to: named, identifier: '7', amount: '0.4', asset: 'XRP', invoiceId: refund.reference, ...changed });

    const untagged = await pay({ identifier: undefined, amount: '0.3' });
    const otherTag = await pay({ identifier: '8' });
    const less = await pay({ amount: '0.3' });
    const elsewhere = await pay({ to: shop.third });
    const open = (await driver.refundStatus!(refund.id)).refund;
    expect(open.status).toBe('awaiting_execution');
    expect(open.findings).toEqual([
      { code: 'tag_mismatch', hash: untagged.hash }, { code: 'tag_mismatch', hash: otherTag.hash },
      { code: 'amount_mismatch', hash: less.hash }, { code: 'destination_mismatch', hash: elsewhere.hash },
    ]);

    const exact = await pay({});
    expect((await driver.refundStatus!(refund.id)).refund).toMatchObject({ status: 'executed', execution: { hash: exact.hash, matchedBy: 'reference' } });
  });

  it('knows the merchant\'s key and the customer\'s, and pays with no other', async () => {
    const shop = new RefundShop();
    const ledger = shop.ledger();

    expect(ledger.addressOf(shop.merchant.seed!)).toBe(shop.merchant.classicAddress);
    expect(ledger.addressOf(shop.customer.seed!)).toBe(shop.customer.classicAddress);
    expect(() => ledger.addressOf('sNeitherOfThem')).toThrow(/neither the merchant's nor the customer's/);
    await expect(ledger.pay({ seed: 'sNeitherOfThem', to: shop.customer.classicAddress, amount: '1', asset: 'XRP' })).rejects.toThrow(/neither the merchant's nor the customer's/);
    expect(shop.signedByMerchant).toEqual([]);
  });
});
