import { describe, expect, it } from 'vitest';
import { classicAddressToXAddress, encode, Wallet } from 'xrpl';
import { TESTNET_ISSUED } from '../src/chains/xrpl/assets.js';
import { issuedAssetNamed, parseRefundRequest, refundAsset, RefundRequestError } from '../src/runner/refund-request.js';

// A fresh random address: nothing here is derived from a real seed.
const customer = Wallet.generate().classicAddress;
const REFERENCE = 'AB'.repeat(32);
const base = `https://xrplf.org//send?to=${customer}`;

/**
 * The harness pays what a refund's request says and computes nothing. So the request is read
 * as strictly as a wallet's parser would read it, and what cannot be paid as meant is refused.
 */
describe('a refund\'s payment request', () => {
  it('is read as it is written: account, amount, reference, and no tag where it has none', () => {
    expect(parseRefundRequest(`${base}&amount=0.81466&invoiceid=${REFERENCE}&network=TESTNET`, 'XRPL')).toEqual({ to: customer, amount: '0.81466', asset: 'XRP', invoiceId: REFERENCE });
  });

  it('carries the tag when the request has one, also tag 0', () => {
    expect(parseRefundRequest(`${base}&dt=4294967295&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, 'XRPL').identifier).toBe('4294967295');
    expect(parseRefundRequest(`${base}&dt=0&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, 'XRPL').identifier).toBe('0');
    expect('identifier' in parseRefundRequest(`${base}&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, 'XRPL')).toBe(false);
  });

  it('names a token by the currency and issuer of the chain\'s testnet setup', () => {
    for (const [code, issued] of Object.entries(TESTNET_ISSUED)) {
      const uri = `${base}&amount=2.50&currency=${issued.currency}&issuer=${issued.issuer}&invoiceid=${REFERENCE}&network=TESTNET`;
      expect(parseRefundRequest(uri, 'XRPL')).toMatchObject({ amount: '2.50', asset: code });
    }
  });

  it('is in XAH on Xahau, under Xahau\'s test network', () => {
    expect(parseRefundRequest(`${base}&amount=20&invoiceid=${REFERENCE}&network=XAHAUTESTNET`, 'XAHAU')).toMatchObject({ asset: 'XAH', amount: '20' });
  });

  it('is refused for a network that is not this chain\'s test network: no test ever pays a mainnet request', () => {
    for (const [network, chain] of [['MAINNET', 'XRPL'], ['XAHAU', 'XAHAU'], ['XAHAUTESTNET', 'XRPL'], ['TESTNET', 'XAHAU'], ['testnet', 'XRPL']] as const) {
      expect(() => parseRefundRequest(`${base}&amount=1&invoiceid=${REFERENCE}&network=${network}`, chain), `${network} on ${chain}`).toThrow(/pays test money only/);
    }
    expect(() => parseRefundRequest(`${base}&amount=1&invoiceid=${REFERENCE}`, 'XRPL')).toThrow(/pays test money only/);
  });

  it('is refused without a reference: the shop could not tell which refund the payment was for', () => {
    expect(() => parseRefundRequest(`${base}&amount=1&network=TESTNET`, 'XRPL')).toThrow(/invoiceid/);
    expect(() => parseRefundRequest(`${base}&amount=1&invoiceid=${REFERENCE.toLowerCase()}&network=TESTNET`, 'XRPL')).toThrow(/invoiceid/);
    expect(() => parseRefundRequest(`${base}&amount=1&invoiceid=ABC&network=TESTNET`, 'XRPL')).toThrow(/invoiceid/);
  });

  it('is refused when a wallet could not pay it as meant', () => {
    const refused: [string, RegExp][] = [
      ['not a url', /not a URL/],
      [`https://example.org//send?to=${customer}&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /not a request of the form/],
      [`https://xrplf.org/send?to=${customer}&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /not a request of the form/],
      [`https://xrplf.org//send?to=not-an-account&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /"to" is no account/],
      [`https://xrplf.org//send?amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /"to" is no account/],
      [`${base}&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is no decimal/],
      [`${base}&amount=1e3&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is no decimal/],
      [`${base}&amount=-1&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is no decimal/],
      [`${base}&dt=seven&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /"dt" is no tag/],
      [`${base}&dt=&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /"dt" is no tag/],
      [`${base}&amount=1&amount=2&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is given twice/],
      [`${base}&amount=1&memo=hello&invoiceid=${REFERENCE}&network=TESTNET`, /unknown parameter "memo"/],
      [`${base}&amount=1&currency=${TESTNET_ISSUED.RLUSD.currency}&invoiceid=${REFERENCE}&network=TESTNET`, /"currency" and "issuer" come together/],
      [`${base}&amount=1&currency=${TESTNET_ISSUED.RLUSD.currency}&issuer=${customer}&invoiceid=${REFERENCE}&network=TESTNET`, /no issued asset of XRPL's testnet/],
      [`${base}&amount=1&currency=${TESTNET_ISSUED.RLUSD.currency}&issuer=${TESTNET_ISSUED.RLUSD.issuer}&invoiceid=${REFERENCE}&network=XAHAUTESTNET`, /pays test money only/],
      [`${base}&dt=4294967296&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /"dt" is no tag/],
      [`${base}&dt=9999999999&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, /"dt" is no tag/],
      [`${base}&amount=0&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is zero/],
      [`${base}&amount=0.000&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is zero/],
      [`${base}&amount=0.0000001&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is finer than the smallest unit of XRP/],
      [`${base}&amount=12.1234567&invoiceid=${REFERENCE}&network=TESTNET`, /"amount" is finer than the smallest unit of XRP/],
    ];
    for (const [uri, says] of refused) {
      expect(() => parseRefundRequest(uri, 'XRPL'), uri).toThrow(says);
      expect(() => parseRefundRequest(uri, 'XRPL'), uri).toThrow(RefundRequestError);
    }
  });

  it('is refused for a token on Xahau, whose test setup has none: the asset is looked at, not only the network', () => {
    const uri = `${base}&amount=1&currency=${TESTNET_ISSUED.RLUSD.currency}&issuer=${TESTNET_ISSUED.RLUSD.issuer}&invoiceid=${REFERENCE}&network=XAHAUTESTNET`;

    expect(() => parseRefundRequest(uri, 'XAHAU')).toThrow(/no issued asset of XAHAU's testnet/);
  });

  it('is refused for an address whose checksum is wrong, and for an X-address', () => {
    // One character changed: the shape is still an address's.
    const mistyped = customer.slice(0, -1) + (customer.endsWith('a') ? 'b' : 'a');
    const xAddress = classicAddressToXAddress(customer, 7, true);

    expect(mistyped).toMatch(/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/);
    for (const to of [mistyped, xAddress]) {
      expect(() => parseRefundRequest(`https://xrplf.org//send?to=${to}&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, 'XRPL'), to).toThrow(/"to" is no account/);
    }
  });

  it('keeps a native amount as written when it is a whole number of drops, and does not hold a token to six places', () => {
    const native = (amount: string): string => parseRefundRequest(`${base}&amount=${amount}&invoiceid=${REFERENCE}&network=TESTNET`, 'XRPL').amount;
    expect(native('0.000001')).toBe('0.000001');
    expect(native('0.5000000')).toBe('0.5000000');
    expect(native('20')).toBe('20');
    // Seventeen significant digits, whole drops: XRP is counted in drops, not held to a token's sixteen digits.
    expect(native('12345678901.123456')).toBe('12345678901.123456');
    expect(parseRefundRequest(`${base}&amount=0.000001&invoiceid=${REFERENCE}&network=XAHAUTESTNET`, 'XAHAU').amount).toBe('0.000001');
    expect(() => parseRefundRequest(`${base}&amount=0.0000001&invoiceid=${REFERENCE}&network=XAHAUTESTNET`, 'XAHAU')).toThrow(/finer than the smallest unit of XAH/);

    const token = `${base}&amount=2.1234567&currency=${TESTNET_ISSUED.RLUSD.currency}&issuer=${TESTNET_ISSUED.RLUSD.issuer}&invoiceid=${REFERENCE}&network=TESTNET`;
    expect(parseRefundRequest(token, 'XRPL')).toMatchObject({ amount: '2.1234567', asset: 'RLUSD' });
  });

  it('refuses a token amount the ledger cannot hold exactly, and agrees with the ledger\'s codec where it ends', () => {
    const { currency, issuer } = TESTNET_ISSUED.RLUSD;
    const read = (amount: string): string => parseRefundRequest(`${base}&amount=${amount}&currency=${currency}&issuer=${issuer}&invoiceid=${REFERENCE}&network=TESTNET`, 'XRPL').amount;
    // What signing does with it: the codec refuses what it would have to round.
    const signable = (amount: string): boolean => {
      try {
        encode({ TransactionType: 'Payment', Account: customer, Destination: customer, Amount: { currency, issuer, value: amount } });
        return true;
      } catch {
        return false;
      }
    };
    const zeros = (n: number): string => '0'.repeat(n);
    const edges: [string, boolean][] = [
      ['1.234567890123456', true], // sixteen significant digits
      ['1.2345678901234567', false], // seventeen
      ['1.12345678901234567', false],
      [`1${zeros(18)}`, true], // many digits, one of them significant
      ['12345678901234560000', true],
      ['12345678901234567000', false],
      [`0.${zeros(80)}1`, true], // the smallest power of ten a token has
      [`0.${zeros(81)}1`, false],
      [`1${zeros(95)}`, true], // the largest
      [`1${zeros(96)}`, false],
    ];
    for (const [amount, fits] of edges) {
      expect(signable(amount), `the codec on ${amount.length > 30 ? `${amount.slice(0, 12)}… (${amount.length} characters)` : amount}`).toBe(fits);
      if (fits) expect(read(amount)).toBe(amount);
      else expect(() => read(amount)).toThrow(/"amount" is no amount of a token/);
    }
  });

  it('has no form on a chain without refunds', () => {
    expect(() => parseRefundRequest(`${base}&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, 'STELLAR')).toThrow(/STELLAR has no refund requests/);
  });
});

/**
 * A refund's record names its asset, and its request has to be in that asset. Both are read
 * with the same table, so they can only agree on an asset the chain's testnet setup has.
 */
describe('the asset a refund\'s record names', () => {
  it('is the chain\'s native asset for a native refund', () => {
    expect(refundAsset({ native: true, currency: 'XRP', issuer: null }, 'XRPL')).toBe('XRP');
    expect(refundAsset({ native: true, currency: 'XAH', issuer: null }, 'XAHAU')).toBe('XAH');
  });

  it('is the token with that currency and issuer for an issued refund', () => {
    for (const [code, issued] of Object.entries(TESTNET_ISSUED)) {
      expect(refundAsset({ native: false, currency: issued.currency, issuer: issued.issuer }, 'XRPL')).toBe(code);
    }
  });

  it('is refused when the record does not hold together', () => {
    const refused: [{ native: boolean; currency: string; issuer: string | null }, 'XRPL' | 'XAHAU' | 'STELLAR', RegExp][] = [
      [{ native: true, currency: 'XAH', issuer: null }, 'XRPL', /a native refund on XRPL is in XRP/],
      [{ native: true, currency: 'XRP', issuer: TESTNET_ISSUED.RLUSD.issuer }, 'XRPL', /has no issuer/],
      [{ native: false, currency: TESTNET_ISSUED.RLUSD.currency, issuer: null }, 'XRPL', /without an issuer/],
      [{ native: false, currency: TESTNET_ISSUED.RLUSD.currency, issuer: customer }, 'XRPL', /no issued asset of XRPL's testnet/],
      [{ native: false, currency: 'XRP', issuer: TESTNET_ISSUED.RLUSD.issuer }, 'XRPL', /no issued asset of XRPL's testnet/],
      [{ native: true, currency: 'XLM', issuer: null }, 'STELLAR', /STELLAR has no refund requests/],
    ];
    for (const [asset, chain, says] of refused) {
      expect(() => refundAsset(asset, chain), JSON.stringify(asset)).toThrow(says);
      expect(() => refundAsset(asset, chain), JSON.stringify(asset)).toThrow(RefundRequestError);
    }
  });
});

/** RF-05: a refusal for a missing trust line names the token by its currency and issuer. */
describe('the asset a notice names', () => {
  it('is the token with that currency and issuer, in the case the node writes the code in', () => {
    const { currency, issuer } = TESTNET_ISSUED.RLUSD;
    expect(issuedAssetNamed({ currency, issuer }, 'XRPL')).toBe('RLUSD');
    expect(issuedAssetNamed({ currency: currency.toLowerCase(), issuer }, 'XRPL')).toBe('RLUSD');
  });

  it('is none for a context without both, for another issuer, for another chain\'s setup', () => {
    const { currency, issuer } = TESTNET_ISSUED.RLUSD;
    expect(issuedAssetNamed({}, 'XRPL')).toBeNull();
    expect(issuedAssetNamed({ currency }, 'XRPL')).toBeNull();
    expect(issuedAssetNamed({ currency, issuer: TESTNET_ISSUED.USDC.issuer }, 'XRPL')).toBeNull();
    expect(issuedAssetNamed({ currency, issuer }, 'XAHAU')).toBeNull();
    expect(issuedAssetNamed({ currency, issuer }, 'STELLAR')).toBeNull();
  });
});
