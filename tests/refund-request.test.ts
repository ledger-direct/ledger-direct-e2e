import { describe, expect, it } from 'vitest';
import { Wallet } from 'xrpl';
import { TESTNET_ISSUED } from '../src/chains/xrpl/assets.js';
import { parseRefundRequest, RefundRequestError } from '../src/runner/refund-request.js';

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
      [`${base}&amount=1&currency=${TESTNET_ISSUED.RLUSD.currency}&issuer=${TESTNET_ISSUED.RLUSD.issuer}&invoiceid=${REFERENCE}&network=XAHAUTESTNET`, /pays test money only|no issued asset/],
    ];
    for (const [uri, says] of refused) {
      expect(() => parseRefundRequest(uri, 'XRPL'), uri).toThrow(says);
      expect(() => parseRefundRequest(uri, 'XRPL'), uri).toThrow(RefundRequestError);
    }
  });

  it('has no form on a chain without refunds', () => {
    expect(() => parseRefundRequest(`${base}&amount=1&invoiceid=${REFERENCE}&network=TESTNET`, 'STELLAR')).toThrow(/STELLAR has no refund requests/);
  });
});
