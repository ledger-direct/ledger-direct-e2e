import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CASES, findCase } from '../src/cases/catalogue.js';
import { GuardedLedger, parseBudget, SpendGuard } from '../src/chains/spend.js';
import { RUNNERS } from '../src/runner/cases.js';
import { pace, REFUND_RUNNERS } from '../src/runner/refund-cases.js';
import { resolveCaseIds, runCases } from '../src/runner/run.js';
import type { CaseResult } from '../src/report/report.js';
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
async function run(id: string, shop: RefundShop, options: { budget?: string; timeoutMs?: number } = {}): Promise<{ result: CaseResult; spent: Record<string, string> }> {
  process.env.LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED = shop.customer.seed!;
  const guard = new SpendGuard('50', options.budget ? parseBudget(options.budget) : undefined);
  const report = await runCases({ driver: shop.driver(), ledger: new GuardedLedger(shop.ledger(), guard), baseUrl: 'http://shop.invalid', caseIds: [id], timeoutMs: options.timeoutMs ?? 50, version: 'test', log: () => {}, keepAccount: true });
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
    ['cancelled-executes', 'RF-13', /the finding after_cancel/],
    ['no-duplicate-finding', 'RF-14', /the execution and the finding duplicate/],
    ['scheduler-ignores-refunds', 'RF-15', /the scheduler found the payment without anybody asking/],
    ['no-paid-before', 'RF-16', /the preview shows the earlier payment \(paid_before\)/],
    ['paid-after-refund', 'RF-17', /the order is not marked paid by itself/],
    ['no-hold', 'RF-17', /the status does not say settled and names no sum/],
    ['cancelled-order-not-refundable', 'RF-18', /refundable in full although the order is cancelled/],
    ['no-hold', 'RF-22', /the payment page shows that a refund is being processed/],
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
    const { result } = await run('RF-17', shop);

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

  it('declares every driver method a runner calls', async () => {
    // A runner that calls a method its catalogue entry does not name would crash on a driver that passed the check.
    const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../src/runner/refund-cases.ts', import.meta.url), 'utf8'));
    for (const id of AUTOMATED) {
      const start = source.indexOf(`'${id}': async`);
      const end = source.indexOf("\n  'RF-", start + 1);
      const body = source.slice(start, end === -1 ? undefined : end);
      const needs = new Set<string>(findCase(id)!.needsDriver);
      for (const method of ['refundPreview', 'cancelRefund', 'attachRefundHash', 'refundNotice']) {
        if (body.includes(`.${method}(`)) expect(needs.has(method), `${id} calls ${method}`).toBe(true);
      }
    }
  });
});
