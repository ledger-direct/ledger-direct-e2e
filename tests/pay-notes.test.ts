import { describe, expect, it } from 'vitest';
import type { Ledger, PaymentResult } from '../src/chains/chain.js';
import type { Driver } from '../src/drivers/driver.js';
import { CaseContext } from '../src/runner/context.js';

const shop = { chain: 'XAHAU', destinationAccount: 'rShop', network: 'testnet' as const, assets: ['XAH'], quoteExpirySeconds: 300 };
const page = { state: 'waiting' as const, amountDisplayed: '1', asset: 'XAH', destinationAccount: 'rShop', paymentIdentifier: '42', statusUrl: 'http://shop.test/poll' };

describe('CaseContext.pay', () => {
  it('logs what the submission had to do before the payment line', async () => {
    const note = 'sequence 10 answered tefPAST_SEQ, but the transaction that used it is ours (H1); not resubmitted';
    const ledger = {
      pay: async (): Promise<PaymentResult> => ({ hash: 'H1', result: 'tesSUCCESS', validated: true, delivered: '1 XAH', explorer: 'e', from: 'rPayer', notes: [note] }),
    } as unknown as Ledger;
    const lines: string[] = [];
    const ctx = new CaseContext({} as Driver, ledger, 'sPayer', 50, (line) => lines.push(line), shop);

    await ctx.pay(page as never, '1');

    expect(lines).toEqual([note, 'paid 1 XAH: tesSUCCESS H1']);
  });

  it("logs them on the merchant's payments and on those of the case's own customer", async () => {
    const note = 'sequence 7 was taken by another transaction (tefPAST_SEQ); resubmitting with a fresh one (attempt 2 of 3)';
    const ledger = {
      pay: async (): Promise<PaymentResult> => ({ hash: 'H2', result: 'tesSUCCESS', validated: true, delivered: '1 XAH', explorer: 'e', from: 'rPayer', notes: [note] }),
      // Placeholders, not keys: this fake ledger signs nothing.
      createFresh: async () => ({ address: 'rOwnCustomer', seed: 'placeholder' }),
      returnToTreasury: async () => [],
    } as unknown as Ledger;
    const lines: string[] = [];
    const ctx = new CaseContext({} as Driver, ledger, 'placeholder', 50, (line) => lines.push(line), shop, 'placeholder');

    await ctx.payAsMerchant({ to: 'rCustomer', amount: '1', asset: 'XAH' } as never);
    await ctx.withOwnCustomer({}, async (customer) => {
      await customer.fund('1', 'XAH');
      await customer.pay(page as never, '1');
    }).catch(() => undefined);

    expect(lines.filter((line) => line === note)).toHaveLength(3);
  });
});
