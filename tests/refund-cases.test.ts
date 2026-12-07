import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CASES, findCase } from '../src/cases/catalogue.js';
import { GuardedLedger, parseBudget, SpendGuard } from '../src/chains/spend.js';
import { RUNNERS } from '../src/runner/cases.js';
import { CaseContext } from '../src/runner/context.js';
import { pace, REFUND_RUNNERS, requestOf } from '../src/runner/refund-cases.js';
import { resolveCaseIds, runCases } from '../src/runner/run.js';
import type { CaseResult } from '../src/report/report.js';
import type { Driver } from '../src/drivers/driver.js';
import { readPlatformState } from '../src/drivers/platform.js';
import { SCHEMAS } from '../src/drivers/status.js';
import { isolateEnv } from './env.js';
import { type Fault, RefundShop } from './support/refund-shop.js';

isolateEnv(['LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED', 'LD_E2E_SHOPWARE_SHOP_ACCOUNT', 'LEDGERDIRECT_TESTNET_SHOPWARE_SHOP_ADDRESS']);

const AUTOMATED = ['RF-01', 'RF-02', 'RF-03', 'RF-04', 'RF-07', 'RF-08', 'RF-13', 'RF-14', 'RF-15', 'RF-16', 'RF-17', 'RF-18', 'RF-22'];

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
  process.env.LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED = shop.customer.seed!;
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
    expect(without).toEqual(['RF-05', 'RF-06', 'RF-09', 'RF-10', 'RF-11', 'RF-12', 'RF-19', 'RF-20', 'RF-21']);
  });

  it.each(AUTOMATED)('%s passes against a shop that keeps the rules', async (id) => {
    const { result } = await run(id, new RefundShop());

    expect(result.reason).toBeUndefined();
    expect(result.outcome).toBe('pass');
  });

  it('leave no key in what a case reports', async () => {
    for (const id of AUTOMATED) {
      const shop = new RefundShop();
      const { result } = await run(id, shop);
      const said = JSON.stringify(result);
      expect(said, id).not.toContain(shop.merchant.seed);
      expect(said, id).not.toContain(shop.customer.seed);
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
    ['any-amount-executes', 'RF-07', /the finding amount_mismatch/],
    ['no-duplicate-lock', 'RF-08', /is refused with duplicate_open_refund \(it was created\)/],
    ['attach-wrong-hash', 'RF-07', /executed by the transaction the merchant named/],
    ['attach-says-reference', 'RF-07', /matched by attached, with the deviation amount/],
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
    ['cancelled-order-not-refundable', 'RF-18', /refundable in full although the order is cancelled/],
    ['no-hold', 'RF-22', /the payment page shows that a refund is being processed/],
    ['hold-as-waiting', 'RF-22', /the status answers refund \(open\) \(waiting\)/],
    ['hold-swapped', 'RF-22', /the status answers refund \(open\) \(refund executed\)/],
    ['refund-without-sum', 'RF-22', /the status names what arrived as amount_paid, not what is left after the refund \(nothing\)/],
    ['hold-without-redirect', 'RF-22', /the status sends a page that is still open away/],
    ['hold-after-cancel', 'RF-22', /the status asks for the rest again and sends nobody away \(refund \+ redirect\)/],
    ['schema-1-refund-state', 'RF-22', /status payload: state is not one of waiting, partial, wrong_asset, settled, expired \(schema 1\)/],
  ];

  it.each(broken)('%s: %s', async (fault, id, says) => {
    const shop = new RefundShop();
    shop.faults.add(fault);
    const { result } = await run(id, shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(says);
  });

  it('has a broken shop for every case with a runner', () => {
    expect([...new Set(broken.map(([, id]) => id))].sort()).toEqual(AUTOMATED);
  });
});

describe('a refresh the shop throttled', () => {
  it('is asked again until the late payment is listed', async () => {
    const shop = new RefundShop();
    shop.throttledRefreshes = 2;
    // Time enough for any machine: the case ends with the third answer, not with the clock.
    const { result } = await run('RF-17', shop, { timeoutMs: 60_000 });

    expect(result.reason).toBeUndefined();
    expect(shop.refreshes).toBe(3);
  });

  it('fails the case when the payment never reaches the list', async () => {
    const shop = new RefundShop();
    shop.throttledRefreshes = Number.MAX_SAFE_INTEGER;
    const { result } = await run('RF-17', shop);

    expect(result.outcome).toBe('fail');
    expect(result.reason).toMatch(/the shop lists the payment .* among what the order received/);
  });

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
      const shop = new RefundShop();
      const bare = { name: 'magento', configure: async () => {} } as never;
      process.env.LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED = shop.customer.seed!;
      const report = await runCases({ driver: bare, ledger: shop.ledger(), baseUrl: 'http://shop.invalid', caseIds: [id], timeoutMs: 50, version: 'test', log: () => {} });
      expect(report.results[0].outcome, id).toBe('skip');
    }
  });

  it('declares the driver methods a case calls, through its helpers too, and no other', async () => {
    // A case that calls a method its catalogue entry does not name would crash on a driver that passed the check;
    // one that names a method it never calls is skipped on a driver that could run it.
    const optional = ['receivedPayments', 'refundPreview', 'createRefund', 'refundStatus', 'cancelRefund', 'attachRefundHash', 'refundNotice'];
    for (const id of AUTOMATED) {
      const shop = new RefundShop();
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
