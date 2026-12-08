import { describe, expect, it } from 'vitest';
import type { Ledger } from '../src/chains/chain.js';
import type { Driver } from '../src/drivers/driver.js';
import { runCases } from '../src/runner/run.js';

/**
 * A platform-scoped case against another platform: recorded as skipped, and
 * the shop is left alone — no seed read, no receiving account created, no
 * configure(). With one applicable case in the selection the normal setup runs.
 */
describe("a selection that is not this platform's", () => {
  const touched: string[] = [];
  const ledger = {
    chain: 'XRPL',
    nativeAsset: 'XRP',
    assets: () => [{ code: 'XRP', native: true }],
    createFresh: async () => { touched.push('createFresh'); return { address: 'rFresh' }; },
    close: async () => {},
  } as unknown as Ledger;
  const driver = {
    name: 'prestashop',
    configure: async () => { touched.push('configure'); },
  } as unknown as Driver;

  it('records the case as skipped without touching the shop', async () => {
    const report = await runCases({ driver, ledger, baseUrl: 'http://shop.test', caseIds: ['PS-12'], timeoutMs: 1000, version: 'test', log: () => {} });

    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ id: 'PS-12', outcome: 'skip', target: 'prestashop' });
    expect(report.results[0].reason).toMatch(/shopware only/);
    expect(touched).toEqual([]);
    expect(report.receivingAccount).toBe('');
  });
});

/**
 * A case for another chain (RF-09 on Xahau) is skipped the same way: decided without the
 * network, the shop untouched.
 */
describe('a selection that is not this chain\'s', () => {
  const touched: string[] = [];
  const ledger = {
    chain: 'XRPL',
    nativeAsset: 'XRP',
    assets: () => [{ code: 'XRP', native: true }],
    withdrawMissingIssuers: async () => { touched.push('withdrawMissingIssuers'); return []; },
    createFresh: async () => { touched.push('createFresh'); return { address: 'rFresh' }; },
    close: async () => {},
  } as unknown as Ledger;
  const methods = ['receivedPayments', 'refundPreview', 'createRefund', 'refundStatus', 'cancelRefund', 'attachRefundHash', 'refundNotice'];
  const driver = {
    name: 'shopware',
    configure: async () => { touched.push('configure'); },
    ...Object.fromEntries(methods.map((m) => [m, async () => { touched.push(m); }])),
  } as unknown as Driver;

  it('records the case as skipped without touching the shop or the ledger', async () => {
    const report = await runCases({ driver, ledger, baseUrl: 'http://shop.test', caseIds: ['RF-09'], timeoutMs: 1000, version: 'test', log: () => {} });

    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ id: 'RF-09', outcome: 'skip' });
    expect(report.results[0].reason).toBe('not a case for XRPL (XAHAU only)');
    expect(touched).toEqual([]);
  });
});

/**
 * PS-13…15 read the checkout and the configuration, and PS-14/15 need the ledger to put the
 * account in its state. A driver or a ledger without that records the case as skipped, again
 * without touching the shop: the plugin does not check the receiving account yet.
 */
describe('the receiving-account cases on a driver or ledger that cannot do them', () => {
  const touched: string[] = [];
  const ledger = {
    chain: 'STELLAR',
    nativeAsset: 'XLM',
    assets: () => [{ code: 'XLM', native: true }, { code: 'USDC', native: false }],
    createFresh: async () => { touched.push('createFresh'); return { address: 'GFresh' }; },
    unfundedAddress: () => 'GNOBODY',
    close: async () => {},
  } as unknown as Ledger;

  it('skips all three for a driver that cannot read the checkout and the configuration', async () => {
    const driver = { name: 'prestashop', configure: async () => { touched.push('configure'); } } as unknown as Driver;
    const report = await runCases({ driver, ledger, baseUrl: 'http://shop.test', caseIds: ['PS-13', 'PS-14', 'PS-15'], timeoutMs: 1000, version: 'test', log: () => {} });

    expect(report.results.map((r) => [r.id, r.outcome])).toEqual([['PS-13', 'skip'], ['PS-14', 'skip'], ['PS-15', 'skip']]);
    expect(report.results[0].reason).toMatch(/prestashop driver cannot read offeredAssets, accountFindings/);
    expect(touched).toEqual([]);
  });

  it('skips deposit authorization on a chain without it', async () => {
    const driver = { name: 'shopware', offeredAssets: async () => [], accountFindings: async () => [], configure: async () => { touched.push('configure'); } } as unknown as Driver;
    const report = await runCases({ driver, ledger, baseUrl: 'http://shop.test', caseIds: ['PS-15'], timeoutMs: 1000, version: 'test', log: () => {} });

    expect(report.results[0]).toMatchObject({ id: 'PS-15', outcome: 'skip' });
    expect(report.results[0].reason).toMatch(/STELLAR has no requireDepositAuth/);
    expect(touched).toEqual([]);
  });
});
