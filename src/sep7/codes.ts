import { PUBLIC_PASSPHRASE, TESTNET_PASSPHRASE, TESTNET_REGISTRY } from '../chains/stellar/assets.js';
import { sep7PayUri, type Sep7Pay } from '../chains/stellar/sep7.js';

/**
 * The SEP-7 test codes for stellar/freighter-mobile#709: one `web+stellar:pay` request per
 * case a wallet has to handle (the error cases from the issue plus references), each on an
 * account of our own whose state on the testnet makes the case real.
 *
 * Pure: the accounts come in, the codes go out, so the catalogue is tested without Horizon.
 */

/** The three accounts the codes point at, by public address only. */
export interface Sep7Accounts {
  /** Destination of most codes; trust lines to USDC, EURC and LDTEST; must not exist on mainnet. */
  merchant: string;
  /** Destination of T3/T3b; carries the SEP-29 data entry `config.memo_required` = 1. */
  memoRequired: string;
  /** Issuer of LDTEST, the token no wallet knows (T1b). */
  testIssuer: string;
}

export const TEST_ASSET_CODE = 'LDTEST';

/** What has to hold on the networks for a code to show its case. */
export type Sep7Requirement =
  | { kind: 'account'; address: string }
  | { kind: 'trustline'; address: string; code: string; issuer: string }
  | { kind: 'memo-required'; address: string }
  | { kind: 'asset-exists'; code: string; issuer: string }
  | { kind: 'absent-on-mainnet'; address: string };

export interface Sep7Code {
  id: string;
  title: string;
  /** What the code contains, in words. */
  content: string;
  /** What a wallet should do with it. */
  expected: string;
  request: Sep7Pay;
  uri: string;
  requires: Sep7Requirement[];
  /** Paid once by the treasury as a counter-check (never for an error case). */
  counterCheck?: { amount: string };
  /** Printed on the PNG in red. */
  warning?: string;
}

export function sep7Codes(accounts: Sep7Accounts): Sep7Code[] {
  const { merchant, memoRequired, testIssuer } = accounts;
  const usdc = TESTNET_REGISTRY.USDC;
  const eurc = TESTNET_REGISTRY.EURC;
  const testnet = { networkPassphrase: TESTNET_PASSPHRASE };
  const exists = (address: string): Sep7Requirement => ({ kind: 'account', address });
  const trusts = (address: string, asset: { code: string; issuer: string }): Sep7Requirement => ({ kind: 'trustline', address, ...asset });

  const codes: Array<Omit<Sep7Code, 'uri'>> = [
    {
      id: 'T0',
      title: 'Reference: a LedgerDirect payment page today',
      content: 'XLM to the merchant, memo with MEMO_ID',
      expected: 'Send screen prefilled; memo and memo type locked',
      request: { destination: merchant, amount: '1', memo: '10001', memoType: 'MEMO_ID', ...testnet },
      requires: [exists(merchant)],
      counterCheck: { amount: '1' },
    },
    {
      id: 'T0b',
      title: 'Reference with a stablecoin',
      content: 'as T0, plus asset_code=USDC and the testnet issuer from the core registry',
      expected: 'as T0',
      request: { destination: merchant, amount: '0.1', assetCode: usdc.code, assetIssuer: usdc.issuer, memo: '10002', memoType: 'MEMO_ID', ...testnet },
      requires: [exists(merchant), { kind: 'asset-exists', ...usdc }, trusts(merchant, usdc)],
      counterCheck: { amount: '0.1' },
    },
    {
      id: 'T1',
      title: 'Token the payer does not hold (real asset)',
      content: 'EURC with the testnet issuer from the core registry; the merchant has the trust line',
      expected: 'Error: the payer does not hold this token',
      request: { destination: merchant, amount: '0.1', assetCode: eurc.code, assetIssuer: eurc.issuer, memo: '10003', memoType: 'MEMO_ID', ...testnet },
      requires: [exists(merchant), { kind: 'asset-exists', ...eurc }, trusts(merchant, eurc)],
    },
    {
      id: 'T1b',
      title: 'Token the payer does not hold (unknown asset)',
      content: `${TEST_ASSET_CODE} from an issuer of our own; the merchant has the trust line`,
      expected: 'Error: unknown token',
      request: { destination: merchant, amount: '1', assetCode: TEST_ASSET_CODE, assetIssuer: testIssuer, memo: '10004', memoType: 'MEMO_ID', ...testnet },
      requires: [exists(merchant), exists(testIssuer), trusts(merchant, { code: TEST_ASSET_CODE, issuer: testIssuer })],
    },
    {
      id: 'T2',
      title: 'Amount the payer does not have',
      content: 'amount=50000 XLM (Friendbot funds 10 000)',
      expected: 'Error: insufficient balance',
      request: { destination: merchant, amount: '50000', memo: '10005', memoType: 'MEMO_ID', ...testnet },
      requires: [exists(merchant)],
    },
    {
      id: 'T3',
      title: 'Destination requires a memo, the code has none',
      content: 'destination carries config.memo_required = 1 (SEP-29); no memo in the code',
      expected: 'Error: the destination requires a memo',
      request: { destination: memoRequired, amount: '1', ...testnet },
      requires: [exists(memoRequired), { kind: 'memo-required', address: memoRequired }],
    },
    {
      id: 'T3b',
      title: 'Destination requires a memo, the code has one',
      content: 'as T3, with memo and memo_type=MEMO_ID',
      expected: 'Sends normally',
      request: { destination: memoRequired, amount: '1', memo: '10007', memoType: 'MEMO_ID', ...testnet },
      requires: [exists(memoRequired), { kind: 'memo-required', address: memoRequired }],
      counterCheck: { amount: '1' },
    },
    {
      id: 'T4',
      title: 'Code for another network than the one selected',
      content: 'network_passphrase of the public network, otherwise as T0; the destination does not exist on mainnet',
      expected: 'Error: the code is for another network',
      request: { destination: merchant, amount: '0.1', memo: '10008', memoType: 'MEMO_ID', networkPassphrase: PUBLIC_PASSPHRASE },
      requires: [exists(merchant), { kind: 'absent-on-mainnet', address: merchant }],
      warning: 'Testnet only, do not pay on mainnet',
    },
    {
      id: 'T5',
      title: 'Amount missing',
      content: 'as T0 without amount',
      expected: 'No error; the amount field stays editable',
      request: { destination: merchant, memo: '10009', memoType: 'MEMO_ID', ...testnet },
      requires: [exists(merchant)],
      counterCheck: { amount: '0.5' },
    },
    {
      id: 'T6',
      title: 'Memo of type text',
      content: 'as T0 with memo=FL-204, memo_type=MEMO_TEXT',
      expected: 'Memo sent as text, locked',
      request: { destination: merchant, amount: '1', memo: 'FL-204', memoType: 'MEMO_TEXT', ...testnet },
      requires: [exists(merchant)],
      counterCheck: { amount: '1' },
    },
    {
      id: 'T7',
      title: 'Context for the review screen (msg)',
      content: 'as T0 with msg=Order 10023 · Example Shop',
      expected: 'The message is shown on the review screen; otherwise as T0',
      request: { destination: merchant, amount: '1', memo: '10023', memoType: 'MEMO_ID', msg: 'Order 10023 · Example Shop', ...testnet },
      requires: [exists(merchant)],
      counterCheck: { amount: '1' },
    },
  ];
  return codes.map((code) => ({ ...code, uri: sep7PayUri(code.request) }));
}
