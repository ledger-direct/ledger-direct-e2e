import { describe, expect, it } from 'vitest';
import { appliesOn, appliesTo, CASE_ID_PATTERN, CASES, findCase, groupOf } from '../src/cases/catalogue.js';
import { RUNNERS } from '../src/runner/cases.js';
import { resolveCaseIds } from '../src/runner/run.js';

describe('the catalogue', () => {
  it('is platform-neutral except where a case names its platforms', () => {
    const scoped = CASES.filter((c) => c.targets !== undefined).map((c) => c.id);
    expect(scoped).toEqual(['PS-12']);
  });

  it('applies a scoped case to its platforms only', () => {
    const ps12 = findCase('PS-12')!;
    expect(appliesTo(ps12, 'shopware')).toBe(true);
    for (const other of ['prestashop', 'woocommerce', 'magento']) expect(appliesTo(ps12, other)).toBe(false);
  });

  it('is chain-neutral except where a case names its chains: RF-09 is RF-01 on Xahau', () => {
    expect(CASES.filter((c) => c.chains !== undefined).map((c) => [c.id, c.chains])).toEqual([['RF-09', ['XAHAU']]]);
    const rf09 = findCase('RF-09')!;
    expect(appliesOn(rf09, 'XAHAU')).toBe(true);
    for (const other of ['XRPL', 'STELLAR', 'INTERLEDGER']) expect(appliesOn(rf09, other)).toBe(false);
    for (const chain of ['XRPL', 'STELLAR', 'XAHAU', 'INTERLEDGER']) expect(appliesOn(findCase('RF-01')!, chain)).toBe(true);
  });

  it('applies an unscoped case everywhere', () => {
    const ps05 = findCase('PS-05')!;
    for (const platform of ['prestashop', 'shopware', 'woocommerce', 'magento']) expect(appliesTo(ps05, platform)).toBe(true);
  });
});

describe('the groups of the catalogue', () => {
  it('tells a case\'s group from its id', () => {
    expect(groupOf('PS-05')).toBe('PS');
    expect(groupOf('rf-13')).toBe('RF');
    expect(groupOf('XX-01')).toBeUndefined();
    expect(CASES.filter((c) => groupOf(c.id) === undefined)).toEqual([]);
  });

  it('has one pattern for a case id of any group', () => {
    const id = new RegExp(`^${CASE_ID_PATTERN}$`);
    for (const c of CASES) expect(c.id).toMatch(id);
    for (const not of ['PS-5', 'RF-123', 'XX-01', 'PS05']) expect(not).not.toMatch(id);
  });

  it('marks the refund cases that play the merchant, and no payment case', () => {
    expect(CASES.filter((c) => c.needsMerchant && groupOf(c.id) !== 'RF')).toEqual([]);
    // Those that only preview, or create without paying, need no key: the customer's side and the shop's are enough.
    expect(CASES.filter((c) => groupOf(c.id) === 'RF' && !c.needsMerchant).map((c) => c.id)).toEqual(['RF-05', 'RF-06', 'RF-08', 'RF-10', 'RF-19', 'RF-22']);
    for (const c of CASES.filter((c) => groupOf(c.id) === 'RF')) expect(c.needsDriver?.length, c.id).toBeGreaterThan(0);
  });
});

describe('the named case sets', () => {
  it('keeps the nightly-only cases out of automated and in nightly', () => {
    const nightlyOnly = CASES.filter((c) => c.nightlyOnly).map((c) => c.id);
    expect(nightlyOnly).toEqual(['PS-04', 'PS-10']);
    const automated = resolveCaseIds('automated');
    for (const id of nightlyOnly) expect(automated).not.toContain(id);
    expect(automated).toContain('PS-12');
    expect(resolveCaseIds('nightly')).toEqual(Object.keys(RUNNERS).filter((id) => id.startsWith('PS-')));
    expect(resolveCaseIds('all')).toEqual(CASES.map((c) => c.id));
  });

  /**
   * The plugins' pipelines run `automated`, `testnet` and `nightly` under a budget sized for
   * one payment per case, on whatever account. A refund case pays twice and needs the key of
   * the receiving account: it runs when somebody asks for it, never by being a runner.
   */
  it('keeps the refund cases out of the payment sets, in a set of their own', () => {
    const saved = RUNNERS['RF-01'];
    RUNNERS['RF-01'] = async () => {};
    try {
      for (const set of ['automated', 'testnet', 'nightly']) {
        expect(resolveCaseIds(set).filter((id) => !id.startsWith('PS-'))).toEqual([]);
        expect(resolveCaseIds(set).length).toBeGreaterThan(0);
      }
      const refund = resolveCaseIds('refund');
      expect(refund).toContain('RF-01');
      expect(refund.filter((id) => !id.startsWith('RF-'))).toEqual([]);
      expect(refund).toEqual(Object.keys(RUNNERS).filter((id) => id.startsWith('RF-')));
    } finally {
      if (saved) RUNNERS['RF-01'] = saved;
      else delete RUNNERS['RF-01'];
    }
  });

  it('reads a list of ids case-insensitively', () => {
    expect(resolveCaseIds('ps-05, PS-12')).toEqual(['PS-05', 'PS-12']);
  });
});

