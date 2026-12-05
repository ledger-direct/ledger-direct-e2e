import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Wallet } from 'xrpl';
import type { Ledger, PaymentRequest, PaymentResult } from '../src/chains/chain.js';
import { GuardedLedger, parseBudget, SpendGuard, SpendLimitError } from '../src/chains/spend.js';
import type { Driver, ShopConfig } from '../src/drivers/driver.js';
import { RUNNERS } from '../src/runner/cases.js';
import { CaseContext } from '../src/runner/context.js';
import { runCases } from '../src/runner/run.js';
import { isolateEnv } from './env.js';

// Fresh random wallets only — never anything derived from a real seed.
const runWallet = Wallet.generate();
const treasury = Wallet.generate();
const REFERENCE = 'cd'.repeat(32);

isolateEnv(['LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED', 'LD_E2E_SHOPWARE_SHOP_ACCOUNT', 'LEDGERDIRECT_TESTNET_SHOPWARE_SHOP_ADDRESS']);

const shop: ShopConfig = { chain: 'XRPL', destinationAccount: runWallet.classicAddress, network: 'testnet', assets: ['XRP'], quoteExpirySeconds: 300 };

/** A ledger that signs nothing and records what it was asked to sign. */
function recordingLedger(signed: PaymentRequest[]): Ledger {
  return {
    chain: 'XRPL',
    nativeAsset: 'XRP',
    assets: () => [{ code: 'XRP', native: true }],
    createFresh: async () => ({ address: runWallet.classicAddress, seed: runWallet.seed!, trustlines: {} }),
    addressOf: (seed: string) => (seed === runWallet.seed ? runWallet.classicAddress : treasury.classicAddress),
    pay: async (request: PaymentRequest): Promise<PaymentResult> => {
      signed.push(request);
      return { hash: `HASH${signed.length}`, result: 'tesSUCCESS', validated: true, delivered: request.amount, explorer: `https://explorer.invalid/HASH${signed.length}`, from: 'r' };
    },
    close: async () => {},
  } as unknown as Ledger;
}

/**
 * LedgerDirect never sends: a refund is paid by the merchant, from the shop's receiving
 * account. A run that made that account holds its key and can play the merchant.
 */
describe('the merchant role of a case', () => {
  it('pays from the receiving account exactly what it was handed: address, tag, amount, asset, invoice id', async () => {
    const signed: PaymentRequest[] = [];
    const ctx = new CaseContext({} as Driver, recordingLedger(signed), treasury.seed!, 1000, () => {}, shop, runWallet.seed!);

    expect(ctx.playsMerchant).toBe(true);
    await ctx.payAsMerchant({ to: treasury.classicAddress, identifier: '7', amount: '0.25', asset: 'XRP', invoiceId: REFERENCE });
    await ctx.payAsMerchant({ to: treasury.classicAddress, amount: '0.25', asset: 'XRP' });

    expect(signed[0]).toEqual({ seed: runWallet.seed, to: treasury.classicAddress, identifier: '7', amount: '0.25', asset: 'XRP', invoiceId: REFERENCE });
    // No tag in the request, none in the payment: tag 0 is a tag.
    expect(signed[1].identifier).toBeUndefined();
    expect(signed[1].invoiceId).toBeUndefined();
  });

  it('leaves the transaction in the evidence and the key out of it', async () => {
    const logged: string[] = [];
    const ctx = new CaseContext({} as Driver, recordingLedger([]), treasury.seed!, 1000, (line) => logged.push(line), shop, runWallet.seed!);

    await ctx.payAsMerchant({ to: treasury.classicAddress, amount: '0.25', asset: 'XRP', invoiceId: REFERENCE });

    expect(ctx.evidence).toEqual([{ kind: 'tx', text: 'merchant sent 0.25 XRP, no tag → tesSUCCESS', hash: 'HASH1', explorer: 'https://explorer.invalid/HASH1' }]);
    const said = JSON.stringify(ctx.evidence) + logged.join('\n');
    expect(said).not.toContain(runWallet.seed);
    expect(said).not.toContain(treasury.seed);
  });

  it('names the customer by address: where a refund to the sender goes', () => {
    const ctx = new CaseContext({} as Driver, recordingLedger([]), treasury.seed!, 1000, () => {}, shop, runWallet.seed!);
    expect(ctx.customerAccount).toBe(treasury.classicAddress);
  });

  it('cannot be played without the key of the receiving account', async () => {
    const signed: PaymentRequest[] = [];
    const ctx = new CaseContext({} as Driver, recordingLedger(signed), treasury.seed!, 1000, () => {}, shop);

    expect(ctx.playsMerchant).toBe(false);
    await expect(ctx.payAsMerchant({ to: treasury.classicAddress, amount: '0.25', asset: 'XRP' })).rejects.toThrow(/does not hold the key/);
    expect(signed).toEqual([]);
  });

  it('stops on a payment the ledger did not take, like a customer\'s', async () => {
    const ledger = { ...recordingLedger([]), pay: async (): Promise<PaymentResult> => ({ hash: 'H', result: 'tecDST_TAG_NEEDED', validated: false, delivered: null, explorer: 'e', from: 'r' }) } as unknown as Ledger;
    const ctx = new CaseContext({} as Driver, ledger, treasury.seed!, 1000, () => {}, shop, runWallet.seed!);

    await expect(ctx.payAsMerchant({ to: treasury.classicAddress, amount: '0.25', asset: 'XRP' })).rejects.toThrow(/payment failed: tecDST_TAG_NEEDED/);
  });

  it('counts a refund against the run\'s budget like the payment before it', async () => {
    const signed: PaymentRequest[] = [];
    const guard = new SpendGuard('50', parseBudget('XRP=1'));
    const ctx = new CaseContext({} as Driver, new GuardedLedger(recordingLedger(signed), guard), treasury.seed!, 1000, () => {}, shop, runWallet.seed!);
    const page = { state: 'waiting', amountDisplayed: '0.6', asset: 'XRP', destinationAccount: runWallet.classicAddress, paymentIdentifier: '7', statusUrl: '' } as const;

    await ctx.pay(page, '0.6');
    await expect(ctx.payAsMerchant({ to: treasury.classicAddress, amount: '0.6', asset: 'XRP' })).rejects.toThrow(SpendLimitError);
    await ctx.payAsMerchant({ to: treasury.classicAddress, amount: '0.4', asset: 'XRP' });

    expect(signed.map((p) => p.amount)).toEqual(['0.6', '0.4']);
    expect(guard.summary().spent).toEqual({ XRP: '1' });
  });

  it('sends a customer\'s payment with a source tag when the case asks for one', async () => {
    const signed: PaymentRequest[] = [];
    const ctx = new CaseContext({} as Driver, recordingLedger(signed), treasury.seed!, 1000, () => {}, shop);
    const page = { state: 'waiting', amountDisplayed: '0.6', asset: 'XRP', destinationAccount: runWallet.classicAddress, paymentIdentifier: '7', statusUrl: '' } as const;

    await ctx.pay(page, '0.6', 'XRP', { sourceTag: '4711' });
    await ctx.pay(page, '0.6');

    expect(signed[0]).toMatchObject({ seed: treasury.seed, identifier: '7', sourceTag: '4711' });
    expect(signed[1].sourceTag).toBeUndefined();
  });
});

/**
 * Which cases get the merchant role: those that need it, when the run made the receiving
 * account. A run on an account somebody named holds no key for it.
 */
describe('a run and the merchant role', () => {
  let configured: string[];
  let seen: { playsMerchant: boolean } | undefined;
  const saved = RUNNERS['RF-01'];

  const driver = {
    name: 'shopware',
    configure: async (config: ShopConfig) => { configured.push(config.destinationAccount); },
    receivedPayments: async () => [],
    createRefund: async () => ({ refused: [] }),
    refundStatus: async () => { throw new Error('not asked'); },
  } as unknown as Driver;

  beforeEach(() => {
    configured = [];
    seen = undefined;
    process.env.LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED = treasury.seed!;
    RUNNERS['RF-01'] = async (ctx) => { seen = { playsMerchant: ctx.playsMerchant }; };
  });

  afterEach(() => {
    if (saved) RUNNERS['RF-01'] = saved;
    else delete RUNNERS['RF-01'];
  });

  it('hands a refund case the key of the account the run made', async () => {
    const report = await runCases({ driver, ledger: recordingLedger([]), baseUrl: 'http://shop.invalid', caseIds: ['RF-01'], timeoutMs: 1000, version: 'test', log: () => {}, keepAccount: true });

    expect(report.results.map((r) => [r.id, r.outcome])).toEqual([['RF-01', 'pass']]);
    expect(seen).toEqual({ playsMerchant: true });
    expect(configured).toEqual([runWallet.classicAddress]);
  });

  it('skips a case that needs the merchant on a named account, and leaves the shop as it is', async () => {
    const named = Wallet.generate().classicAddress;
    const report = await runCases({ driver, ledger: recordingLedger([]), baseUrl: 'http://shop.invalid', caseIds: ['RF-01'], receivingAccount: named, timeoutMs: 1000, version: 'test', log: () => {} });

    expect(report.results.map((r) => [r.id, r.outcome])).toEqual([['RF-01', 'skip']]);
    expect(report.results[0].reason).toMatch(/needs the key of the shop's receiving account.*run without --receiving-account/);
    expect(seen).toBeUndefined();
    expect(configured).toEqual([]);
  });

  it('skips it on a chain where the harness makes no accounts', async () => {
    const ledger = { ...recordingLedger([]), makesAccounts: false } as unknown as Ledger;
    const report = await runCases({ driver, ledger, baseUrl: 'http://shop.invalid', caseIds: ['RF-01'], timeoutMs: 1000, version: 'test', log: () => {} });

    expect(report.results[0]).toMatchObject({ id: 'RF-01', outcome: 'skip' });
    expect(report.results[0].reason).toMatch(/has no throwaway accounts/);
    expect(configured).toEqual([]);
  });

  it('skips a refund case for a plugin whose driver has no refund methods, and says which', async () => {
    const bare = { name: 'magento', configure: async () => { configured.push('configure'); } } as unknown as Driver;
    const report = await runCases({ driver: bare, ledger: recordingLedger([]), baseUrl: 'http://shop.invalid', caseIds: ['RF-01'], timeoutMs: 1000, version: 'test', log: () => {} });

    expect(report.results[0]).toMatchObject({ id: 'RF-01', outcome: 'skip' });
    expect(report.results[0].reason).toBe('the magento driver has no receivedPayments, createRefund, refundStatus yet (refunds are not automated for this plugin)');
    expect(configured).toEqual([]);
  });
});
