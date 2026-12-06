import type { ChainId } from '../chains/chain.js';
import type { IssuedAsset } from '../chains/xrpl/assets.js';
import { XAHAU, XRPL, type XrplProfile } from '../chains/xrpl/profile.js';
import type { MerchantPayment } from './context.js';

/**
 * A refund's payment request, read as the merchant's wallet reads it: the URI the shop hands
 * out with the refund (`paymentUri`), in the form the core builds
 * (`PaymentUri::forRefund()`): `https://xrplf.org//send?to=…[&dt=…]&amount=…
 * [&currency=…&issuer=…]&invoiceid=…&network=…`.
 *
 * The harness pays what this says and computes nothing: the address, the tag when there is
 * one and no tag when there is none, the amount as written, the asset, the invoice id.
 *
 * Refused is everything a wallet could not pay as meant, and everything that is not test
 * money: another host, a parameter the harness does not know (it would pay without it and
 * prove nothing), a parameter given twice, a network that is not this chain's testnet, an
 * asset the chain's testnet setup does not have.
 */
export class RefundRequestError extends Error {
  constructor(message: string) {
    super(`refund request: ${message}`);
    this.name = 'RefundRequestError';
  }
}

const HOST = 'https://xrplf.org';
const PATH = '//send';
const PARAMETERS = ['to', 'dt', 'amount', 'currency', 'issuer', 'invoiceid', 'network'] as const;

/** Xaman's network keys of the test networks, by chain. A mainnet key is never accepted. */
const TESTNET_KEYS: Partial<Record<ChainId, string>> = { XRPL: 'TESTNET', XAHAU: 'XAHAUTESTNET' };

const PROFILES: Partial<Record<ChainId, XrplProfile>> = { XRPL, XAHAU };

export function parseRefundRequest(uri: string, chain: ChainId): MerchantPayment {
  const profile = PROFILES[chain];
  const testnet = TESTNET_KEYS[chain];
  if (!profile || !testnet) throw new RefundRequestError(`${chain} has no refund requests`);

  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new RefundRequestError('not a URL');
  }
  if (url.origin !== HOST || url.pathname !== PATH) throw new RefundRequestError(`not a request of the form ${HOST}${PATH}?…`);

  const read: Partial<Record<(typeof PARAMETERS)[number], string>> = {};
  for (const [name, value] of url.searchParams) {
    if (!(PARAMETERS as readonly string[]).includes(name)) throw new RefundRequestError(`unknown parameter "${name}"`);
    const known = name as (typeof PARAMETERS)[number];
    if (known in read) throw new RefundRequestError(`"${name}" is given twice`);
    read[known] = value;
  }

  if (read.network !== testnet) throw new RefundRequestError(`network "${read.network ?? ''}" is not ${chain}'s test network (${testnet}); the harness pays test money only`);
  if (!read.to || !/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(read.to)) throw new RefundRequestError('"to" is no account');
  if (read.amount === undefined || !/^\d+(\.\d+)?$/.test(read.amount)) throw new RefundRequestError('"amount" is no decimal');
  if (read.dt !== undefined && !/^\d{1,10}$/.test(read.dt)) throw new RefundRequestError('"dt" is no tag');
  // Every refund has a reference, and its request names it: without it the shop could not tell which refund a payment was for.
  if (read.invoiceid === undefined || !/^[0-9A-F]{64}$/.test(read.invoiceid)) throw new RefundRequestError('"invoiceid" is not 64 upper-case hex digits');

  return {
    to: read.to,
    ...(read.dt === undefined ? {} : { identifier: read.dt }),
    amount: read.amount,
    asset: assetOf(read.currency, read.issuer, profile),
    invoiceId: read.invoiceid,
  };
}

/** The native asset for a request without `currency` and `issuer`, else the issued asset that has both. */
function assetOf(currency: string | undefined, issuer: string | undefined, profile: XrplProfile): string {
  if (currency === undefined && issuer === undefined) return profile.nativeAsset;
  if (currency === undefined || issuer === undefined) throw new RefundRequestError('"currency" and "issuer" come together');
  const found = Object.entries(profile.issued).find(([, issued]: [string, IssuedAsset]) => issued.currency === currency.toUpperCase() && issued.issuer === issuer);
  if (!found) throw new RefundRequestError(`no issued asset of ${profile.chain}'s testnet has currency ${currency} and issuer ${issuer}`);
  return found[0];
}
