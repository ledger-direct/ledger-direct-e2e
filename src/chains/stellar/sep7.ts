/**
 * SEP-0007 `pay` requests, built the way the core builds them and read back the way a
 * wallet reads them.
 *
 * The builder mirrors `Hardcastle\LedgerDirect\Core\Stellar\PaymentUri::forIntent()`:
 * the same parameter order (destination, amount, asset_code, asset_issuer, memo,
 * memo_type, network_passphrase) and the same encoding, PHP's `http_build_query()` with
 * PHP_QUERY_RFC3986, i.e. `rawurlencode()` on keys and values. Beyond the core it can
 * leave the memo out, send a MEMO_TEXT and carry `msg`, because the test codes need
 * exactly those deviations. `tests/sep7.test.ts` compares its output with the core's.
 */
export const SEP7_PAY = 'web+stellar:pay';

export type Sep7MemoType = 'MEMO_ID' | 'MEMO_TEXT';

export interface Sep7Pay {
  destination: string;
  amount?: string;
  assetCode?: string;
  assetIssuer?: string;
  memo?: string;
  memoType?: Sep7MemoType;
  /** SEP-7 `msg`: shown to the payer, at most 300 characters. */
  msg?: string;
  /** Absent means the public network, as SEP-7 says. */
  networkPassphrase?: string;
}

/** PHP's rawurlencode(): everything but A-Z a-z 0-9 - _ . ~ is percent-encoded. */
export function rawUrlEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function sep7PayUri(request: Sep7Pay): string {
  if ((request.assetCode === undefined) !== (request.assetIssuer === undefined)) {
    throw new Error('SEP-7: asset_code and asset_issuer go together');
  }
  if (request.memoType !== undefined && request.memo === undefined) throw new Error('SEP-7: memo_type without memo');
  if (request.msg !== undefined && request.msg.length > 300) throw new Error('SEP-7: msg is limited to 300 characters');
  const parameters: Array<[string, string | undefined]> = [
    ['destination', request.destination],
    ['amount', request.amount],
    ['asset_code', request.assetCode],
    ['asset_issuer', request.assetIssuer],
    ['memo', request.memo],
    ['memo_type', request.memo === undefined ? undefined : (request.memoType ?? 'MEMO_ID')],
    ['msg', request.msg],
    ['network_passphrase', request.networkPassphrase],
  ];
  const query = parameters
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${rawUrlEncode(key)}=${rawUrlEncode(value)}`)
    .join('&');
  return `${SEP7_PAY}?${query}`;
}

/** Reads a `web+stellar:pay` request back, as a wallet would. */
export function parseSep7Pay(uri: string): Sep7Pay {
  if (!uri.startsWith(`${SEP7_PAY}?`)) throw new Error(`not a ${SEP7_PAY} request`);
  const params = new Map<string, string>();
  for (const pair of uri.slice(SEP7_PAY.length + 1).split('&')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    params.set(decodeURIComponent(pair.slice(0, at)), decodeURIComponent(pair.slice(at + 1)));
  }
  const destination = params.get('destination');
  if (!destination) throw new Error('SEP-7: destination is required');
  const memoType = params.get('memo_type');
  if (memoType !== undefined && memoType !== 'MEMO_ID' && memoType !== 'MEMO_TEXT') {
    throw new Error(`SEP-7: memo_type ${memoType} is not used by these codes`);
  }
  const out: Sep7Pay = { destination };
  const copy = (key: string, field: keyof Sep7Pay) => {
    const value = params.get(key);
    if (value !== undefined) (out as unknown as Record<string, string>)[field] = value;
  };
  copy('amount', 'amount');
  copy('asset_code', 'assetCode');
  copy('asset_issuer', 'assetIssuer');
  copy('memo', 'memo');
  if (params.has('memo')) out.memoType = (memoType ?? 'MEMO_ID') as Sep7MemoType;
  copy('msg', 'msg');
  copy('network_passphrase', 'networkPassphrase');
  return out;
}
