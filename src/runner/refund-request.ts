import { isValidClassicAddress } from 'xrpl';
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
 * asset the chain's testnet setup does not have, an address whose checksum is wrong, a tag
 * beyond 32 bits, an amount of nothing, a native amount finer than the ledger's smallest
 * unit. Nothing is rounded or cut to fit: the request is paid as written or not at all.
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

/** The largest tag: an unsigned 32-bit number. */
const MAX_TAG = 4294967295;

/** A decimal with a digit that is not zero beyond the sixth place: finer than a drop. */
const FINER_THAN_A_DROP = /\.\d{6}\d*[1-9]/;

/**
 * A token amount on the ledger: a mantissa of sixteen digits at most, times a power of ten from
 * -96 to 80 (the binary codec's `assertIouIsValid`, rippled's `STAmount`).
 */
const TOKEN_DIGITS = 16;
const TOKEN_MIN_EXPONENT = -96;
const TOKEN_MAX_EXPONENT = 80;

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
  // A classic address with its checksum: one mistyped character is no account, and an X-address would hide a tag.
  if (!read.to || !isValidClassicAddress(read.to)) throw new RefundRequestError('"to" is no account');
  if (read.amount === undefined || !/^\d+(\.\d+)?$/.test(read.amount)) throw new RefundRequestError('"amount" is no decimal');
  if (!/[1-9]/.test(read.amount)) throw new RefundRequestError('"amount" is zero');
  if (read.dt !== undefined && (!/^\d{1,10}$/.test(read.dt) || Number(read.dt) > MAX_TAG)) throw new RefundRequestError('"dt" is no tag');
  // Every refund has a reference, and its request names it: without it the shop could not tell which refund a payment was for.
  if (read.invoiceid === undefined || !/^[0-9A-F]{64}$/.test(read.invoiceid)) throw new RefundRequestError('"invoiceid" is not 64 upper-case hex digits');

  const asset = assetOf(read.currency, read.issuer, profile);
  // The native asset has six places. The amount stays as written; what the ledger cannot hold is refused, not rounded.
  if (asset === profile.nativeAsset && FINER_THAN_A_DROP.test(read.amount)) throw new RefundRequestError(`"amount" is finer than the smallest unit of ${profile.nativeAsset}`);
  // A token holds sixteen significant digits. More would be rounded on the way to the ledger, so they are refused too.
  if (asset !== profile.nativeAsset && !isATokenAmount(read.amount)) throw new RefundRequestError(`"amount" is no amount of a token: more than ${TOKEN_DIGITS} significant digits, or out of the ledger's range`);

  return {
    to: read.to,
    ...(read.dt === undefined ? {} : { identifier: read.dt }),
    amount: read.amount,
    asset,
    invoiceId: read.invoiceid,
  };
}

/** Whether a plain decimal above zero is a token amount the ledger holds exactly. */
function isATokenAmount(amount: string): boolean {
  const [whole, fraction = ''] = amount.split('.');
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  if (digits.replace(/0+$/, '').length > TOKEN_DIGITS) return false;
  // The power of ten of the leading digit; the ledger stores it less fifteen, with a sixteen-digit mantissa.
  const exponent = digits.length - fraction.length - 1 - (TOKEN_DIGITS - 1);
  return exponent >= TOKEN_MIN_EXPONENT && exponent <= TOKEN_MAX_EXPONENT;
}

/**
 * The asset a refund's record names, as this chain's asset code: what the refund's request
 * has to be in. Read with the same table as the request's `currency` and `issuer`, so the
 * two can only agree on an asset the chain's testnet setup has.
 */
export function refundAsset(asset: { native: boolean; currency: string; issuer: string | null }, chain: ChainId): string {
  const profile = PROFILES[chain];
  if (!profile) throw new RefundRequestError(`${chain} has no refund requests`);
  if (asset.native) {
    if (asset.currency !== profile.nativeAsset || asset.issuer !== null) throw new RefundRequestError(`a native refund on ${chain} is in ${profile.nativeAsset} and has no issuer; the refund names ${asset.currency}${asset.issuer === null ? '' : ` of ${asset.issuer}`}`);
    return profile.nativeAsset;
  }
  if (asset.issuer === null) throw new RefundRequestError(`the refund names the issued asset ${asset.currency} without an issuer`);
  return assetOf(asset.currency, asset.issuer, profile);
}

/**
 * The issued asset a notice names with `currency` and `issuer` in its context (`trustline_missing`), as
 * this chain's asset code; null when the context names no such pair or one the chain's testnet setup
 * does not have.
 */
export function issuedAssetNamed(context: Record<string, unknown>, chain: ChainId): string | null {
  const profile = PROFILES[chain];
  const { currency, issuer } = context;
  if (!profile || typeof currency !== 'string' || typeof issuer !== 'string') return null;
  try {
    return assetOf(currency, issuer, profile);
  } catch (error) {
    if (error instanceof RefundRequestError) return null;
    throw error;
  }
}

/** The native asset for a request without `currency` and `issuer`, else the issued asset that has both. */
function assetOf(currency: string | undefined, issuer: string | undefined, profile: XrplProfile): string {
  if (currency === undefined && issuer === undefined) return profile.nativeAsset;
  if (currency === undefined || issuer === undefined) throw new RefundRequestError('"currency" and "issuer" come together');
  const found = Object.entries(profile.issued).find(([, issued]: [string, IssuedAsset]) => issued.currency === currency.toUpperCase() && issued.issuer === issuer);
  if (!found) throw new RefundRequestError(`no issued asset of ${profile.chain}'s testnet has currency ${currency} and issuer ${issuer}`);
  return found[0];
}
