import { describe, expect, it } from 'vitest';
import { AccountSetAsfFlags, TrustSetFlags, Wallet } from 'xrpl';
import { refuseXrplOnlyFields } from '../src/chains/chain.js';
import { requireDestinationTagTransaction, trustlineRemovalTransaction } from '../src/chains/xrpl/account.js';
import { decimalTag, xrplPaymentRequest } from '../src/chains/xrpl/ledger.js';
import { paymentTransaction } from '../src/chains/xrpl/payments.js';
import { XAHAU, XRPL } from '../src/chains/xrpl/profile.js';

// Fresh random addresses only: nothing here is derived from a real seed, and nothing is sent.
const payer = Wallet.generate().classicAddress;
const receiver = Wallet.generate().classicAddress;
const REFERENCE = 'ab'.repeat(32);

/**
 * What a request asks for is what the signed transaction says. The refund cases stand on
 * two fields the payment cases never needed: the source tag of a shared account's payment,
 * and the invoice id a wallet copies from a refund's request.
 */
describe('the payment as it is signed', () => {
  it('carries the tags and the invoice id it was asked for, and nothing it was not', () => {
    const plain = paymentTransaction({ to: receiver, amount: '1.5', asset: 'XRP' }, payer);
    expect(plain).toEqual({ TransactionType: 'Payment', Account: payer, Destination: receiver, Amount: '1500000' });

    const full = paymentTransaction({ to: receiver, amount: '1.5', asset: 'XRP', destinationTag: 7, sourceTag: 4294967295, invoiceId: REFERENCE }, payer);
    expect(full.DestinationTag).toBe(7);
    expect(full.SourceTag).toBe(4294967295);
    expect(full.InvoiceID).toBe(REFERENCE.toUpperCase());
  });

  it('keeps tag 0 apart from no tag', () => {
    expect(paymentTransaction({ to: receiver, amount: '1', asset: 'XRP', destinationTag: 0, sourceTag: 0 }, payer)).toMatchObject({ DestinationTag: 0, SourceTag: 0 });
    const none = paymentTransaction({ to: receiver, amount: '1', asset: 'XRP' }, payer);
    expect('DestinationTag' in none).toBe(false);
    expect('SourceTag' in none).toBe(false);
    expect('InvoiceID' in none).toBe(false);
  });

  it('refuses a tag that is no unsigned 32-bit number', () => {
    for (const bad of [-1, 1.5, 4294967296, Number.NaN]) {
      expect(() => paymentTransaction({ to: receiver, amount: '1', asset: 'XRP', sourceTag: bad }, payer)).toThrow(/source tag/);
      expect(() => paymentTransaction({ to: receiver, amount: '1', asset: 'XRP', destinationTag: bad }, payer)).toThrow(/destination tag/);
    }
  });

  it('refuses an invoice id that is not 64 hex digits', () => {
    for (const bad of ['', 'abc', 'g'.repeat(64), 'ab'.repeat(33)]) {
      expect(() => paymentTransaction({ to: receiver, amount: '1', asset: 'XRP', invoiceId: bad }, payer)).toThrow(/InvoiceID/);
    }
  });

  it('pays a token with its currency and issuer from the profile, and XAH in drops on Xahau', () => {
    const [code, issued] = Object.entries(XRPL.issued)[0];
    expect(paymentTransaction({ to: receiver, amount: '2.50', asset: code }, payer).Amount).toEqual({ ...issued, value: '2.50' });
    expect(paymentTransaction({ to: receiver, amount: '2', asset: 'XAH' }, payer, XAHAU).Amount).toBe('2000000');
    expect(() => paymentTransaction({ to: receiver, amount: '2', asset: 'XRP' }, payer, XAHAU)).toThrow(/unknown asset XRP/);
  });
});

describe('a payment from the chain contract', () => {
  it('reaches the XRPL protocol with every field it was asked with', () => {
    expect(xrplPaymentRequest({ seed: 'unused', to: receiver, identifier: '7', amount: '1.5', asset: 'XRP', partial: true, sourceTag: '4711', invoiceId: REFERENCE })).toEqual({
      seed: 'unused', to: receiver, destinationTag: 7, amount: '1.5', asset: 'XRP', partial: true, sourceTag: 4711, invoiceId: REFERENCE,
    });
  });

  it('has no tag and no invoice id where the request has none', () => {
    const plain = xrplPaymentRequest({ seed: 'unused', to: receiver, amount: '1.5', asset: 'XRP' });
    expect(plain.destinationTag).toBeUndefined();
    expect(plain.sourceTag).toBeUndefined();
    expect(plain.invoiceId).toBeUndefined();
  });

  it('refuses a request whose identifier or source tag is no number, whole', () => {
    expect(() => xrplPaymentRequest({ seed: 'unused', to: receiver, identifier: '12abc', amount: '1', asset: 'XRP' })).toThrow(/payment identifier/);
    expect(() => xrplPaymentRequest({ seed: 'unused', to: receiver, sourceTag: 'x', amount: '1', asset: 'XRP' })).toThrow(/source tag/);
  });
});

describe('a tag from the chain contract', () => {
  it('is read as a decimal number, or refused', () => {
    expect(decimalTag(undefined, 'source tag')).toBeUndefined();
    expect(decimalTag('0', 'source tag')).toBe(0);
    expect(decimalTag('4294967295', 'source tag')).toBe(4294967295);
    // parseInt would make 12 of the first and 1 of the second.
    for (const bad of ['12abc', '1e3', '', ' 7', '-1', '12345678901']) expect(() => decimalTag(bad, 'source tag')).toThrow(/source tag/);
  });
});

describe('a chain without source tags and invoice ids', () => {
  it('refuses a payment that names one instead of sending it without', () => {
    const request = { seed: 'unused', to: 'GDEST', amount: '1', asset: 'XLM' };
    expect(() => refuseXrplOnlyFields('STELLAR', request)).not.toThrow();
    expect(() => refuseXrplOnlyFields('STELLAR', { ...request, sourceTag: '7' })).toThrow(/STELLAR: a payment has no sourceTag/);
    expect(() => refuseXrplOnlyFields('INTERLEDGER', { ...request, invoiceId: REFERENCE })).toThrow(/INTERLEDGER: a payment has no invoiceId/);
  });
});

describe('the account changes of the refund cases', () => {
  it('sets RequireDest and nothing else', () => {
    expect(requireDestinationTagTransaction(payer)).toEqual({ TransactionType: 'AccountSet', Account: payer, SetFlag: AccountSetAsfFlags.asfRequireDest });
  });

  it('gives a trust line up with a limit of zero and the flag it was made with', () => {
    const [code, issued] = Object.entries(XRPL.issued)[0];
    expect(trustlineRemovalTransaction(payer, code, XRPL)).toEqual({
      TransactionType: 'TrustSet',
      Account: payer,
      LimitAmount: { currency: issued.currency, issuer: issued.issuer, value: '0' },
      Flags: TrustSetFlags.tfSetNoRipple,
    });
  });

  it('has no trust line to remove for the native asset or an asset the chain does not know', () => {
    expect(() => trustlineRemovalTransaction(payer, 'XRP', XRPL)).toThrow(/no issued asset/);
    expect(() => trustlineRemovalTransaction(payer, 'RLUSD', XAHAU)).toThrow(/no issued asset/);
  });
});
