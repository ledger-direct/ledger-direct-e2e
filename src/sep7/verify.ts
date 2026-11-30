import { Asset, BASE_FEE, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { NATIVE, TESTNET_EXPLORER_TX, TESTNET_HORIZON, TESTNET_PASSPHRASE } from '../chains/stellar/assets.js';
import { parseStellarIncoming } from '../chains/stellar/incoming.js';
import { parseSep7Pay } from '../chains/stellar/sep7.js';
import { spendGuard } from '../chains/spend.js';
import type { Sep7Code } from './codes.js';

/**
 * The counter-check: the treasury pays a code the way a wallet would — it reads the URI
 * back, sends exactly what it says (the fixed counter-check amount where the code leaves the
 * amount open, T5) — and Horizon then shows whether memo, memo type, asset and amount
 * arrived as the code asked. Only codes with a `counterCheck` are paid; an error case
 * (T3 without memo among them) never is, and nothing but the testnet passphrase is accepted.
 * Every payment is charged to the process's spend guard like any other in the harness.
 */
export interface CounterCheck {
  id: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
  hash?: string;
  explorer?: string;
}

export async function counterCheck(code: Sep7Code, treasury: Keypair): Promise<CounterCheck> {
  if (!code.counterCheck) return { id: code.id, status: 'skipped', detail: 'not paid: no counter-check for this case' };
  const request = parseSep7Pay(code.uri);
  if (request.networkPassphrase !== TESTNET_PASSPHRASE) {
    return { id: code.id, status: 'skipped', detail: 'not paid: the code is not for the testnet' };
  }
  const server = new Horizon.Server(TESTNET_HORIZON);
  const asset = request.assetCode ? new Asset(request.assetCode, request.assetIssuer!) : Asset.native();
  const assetName = request.assetCode ?? NATIVE;
  const amount = request.amount ?? code.counterCheck.amount;

  const source = await server.loadAccount(treasury.publicKey());
  if (!asset.isNative()) {
    const held = source.balances.find((b) => 'asset_code' in b && b.asset_code === request.assetCode && 'asset_issuer' in b && b.asset_issuer === request.assetIssuer);
    if (!held || Number(held.balance) < Number(amount)) {
      return { id: code.id, status: 'skipped', detail: `not paid: the treasury holds ${held ? held.balance : 'no'} ${assetName} (needs ${amount})` };
    }
  }

  spendGuard().charge(assetName, amount);
  const builder = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: request.destination, asset, amount }))
    .setTimeout(60);
  if (request.memo !== undefined) builder.addMemo(request.memoType === 'MEMO_TEXT' ? Memo.text(request.memo) : Memo.id(request.memo));
  const tx = builder.build();
  tx.sign(treasury);
  const hash = Buffer.from(tx.hash()).toString('hex');
  const explorer = TESTNET_EXPLORER_TX + hash;
  try {
    await server.submitTransaction(tx);
  } catch (error) {
    return { id: code.id, status: 'failed', detail: `submission failed: ${error instanceof Error ? error.message : String(error)}`, hash, explorer };
  }

  let page;
  try {
    page = await server.payments().forAccount(request.destination).order('desc').limit(20).join('transactions').call();
  } catch (error) {
    return { id: code.id, status: 'failed', detail: `sent, but reading it back failed: ${error instanceof Error ? error.message : String(error)}`, hash, explorer };
  }
  const arrived = parseStellarIncoming(page.records as unknown[], request.destination, TESTNET_EXPLORER_TX).find((p) => p.hash === hash);
  if (!arrived) return { id: code.id, status: 'failed', detail: 'the payment is not among the destination\'s payments', hash, explorer };

  const problems: string[] = [];
  if (arrived.result !== 'success') problems.push(`result ${arrived.result}`);
  if (arrived.asset !== assetName) problems.push(`asset ${arrived.asset}, expected ${assetName}`);
  if (request.assetIssuer && arrived.issuer !== request.assetIssuer) problems.push(`issuer ${arrived.issuer}, expected ${request.assetIssuer}`);
  if (Number(arrived.amount) !== Number(amount)) problems.push(`amount ${arrived.amount}, expected ${amount}`);
  const kind = request.memoType === 'MEMO_TEXT' ? 'memo_text' : 'memo_id';
  if (request.memo !== undefined && (arrived.identifier !== request.memo || arrived.identifierKind !== kind)) {
    problems.push(`memo ${arrived.identifierKind ?? 'none'} ${arrived.identifier ?? ''}, expected ${kind} ${request.memo}`);
  }
  const what = `${amount} ${assetName}${request.memo !== undefined ? `, ${kind} ${request.memo}` : ''}`;
  return problems.length === 0
    ? { id: code.id, status: 'passed', detail: `arrived as coded: ${what}`, hash, explorer }
    : { id: code.id, status: 'failed', detail: problems.join('; '), hash, explorer };
}

export function treasuryKeys(env: NodeJS.ProcessEnv = process.env): Keypair | undefined {
  const seed = env.LEDGERDIRECT_TESTNET_STELLAR_TREASURY_SEED?.trim();
  return seed ? Keypair.fromSecret(seed) : undefined;
}
