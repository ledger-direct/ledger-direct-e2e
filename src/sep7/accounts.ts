import { appendFile, chmod, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import { PUBLIC_HORIZON, TESTNET_FRIENDBOT, TESTNET_HORIZON, TESTNET_REGISTRY } from '../chains/stellar/assets.js';
import { httpFetch } from '../http.js';
import { TEST_ASSET_CODE, type Sep7Accounts, type Sep7Code, type Sep7Requirement } from './codes.js';

/**
 * The three accounts behind the SEP-7 test codes, kept apart from every shop account so a
 * try stack never sees a payment it did not ask for.
 *
 * Seeds live in the wallet file only. A missing one is generated here and appended to that
 * file together with its address; nothing of it is printed. On every run the state is put
 * back the same way: after a reset of the Stellar testnet Friendbot opens the same address
 * again, and trust lines and the data entry follow. No seed is ever replaced.
 */
export const SEP7_ROLES: Readonly<Record<keyof Sep7Accounts, string>> = {
  merchant: 'LEDGERDIRECT_TESTNET_STELLAR_SEP7_MERCHANT',
  memoRequired: 'LEDGERDIRECT_TESTNET_STELLAR_SEP7_MEMOREQ',
  testIssuer: 'LEDGERDIRECT_TESTNET_STELLAR_SEP7_ISSUER',
};

export const DEFAULT_WALLET_FILE = join(homedir(), '.config', 'ledger-direct', 'testnet.env');

/** SEP-29: the data entry that tells a wallet the destination needs a memo. */
export const MEMO_REQUIRED_KEY = 'config.memo_required';

type Keys = Record<keyof Sep7Accounts, Keypair>;

/**
 * The keys of the three accounts from the environment; missing ones are created and appended
 * to `walletFile` (mode 0600), and put into this process's environment. Returns which roles
 * were created, so the caller can say that the file has to be loaded again.
 */
export async function loadOrCreateKeys(walletFile: string, env: NodeJS.ProcessEnv = process.env): Promise<{ keys: Keys; created: string[] }> {
  const keys = {} as Keys;
  const created: string[] = [];
  const lines: string[] = [];
  for (const [role, prefix] of Object.entries(SEP7_ROLES) as Array<[keyof Sep7Accounts, string]>) {
    const seed = env[`${prefix}_SEED`]?.trim();
    if (seed) {
      const kp = Keypair.fromSecret(seed);
      const address = env[`${prefix}_ADDRESS`]?.trim();
      if (address && address !== kp.publicKey()) throw new Error(`${prefix}_ADDRESS does not belong to ${prefix}_SEED`);
      keys[role] = kp;
      continue;
    }
    if (env[`${prefix}_ADDRESS`]?.trim()) {
      throw new Error(`${prefix}_ADDRESS is set but ${prefix}_SEED is not: load the wallet file, a new seed would replace that account`);
    }
    const kp = Keypair.random();
    keys[role] = kp;
    created.push(prefix);
    lines.push(`${prefix}_SEED=${kp.secret()}`, `${prefix}_ADDRESS=${kp.publicKey()}`);
    env[`${prefix}_SEED`] = kp.secret();
    env[`${prefix}_ADDRESS`] = kp.publicKey();
  }
  if (lines.length > 0) {
    let prefix = '';
    try {
      await stat(walletFile);
      await chmod(walletFile, 0o600);
      const current = await readFile(walletFile, 'utf8');
      if (current.length > 0 && !current.endsWith('\n')) prefix = '\n';
    } catch {
      // A new file: appendFile creates it with the mode below.
    }
    const header = `# SEP-7 test codes (ld-e2e sep7 codes), ${new Date().toISOString().slice(0, 10)}`;
    await appendFile(walletFile, `${prefix}\n${header}\n${lines.join('\n')}\n`, { mode: 0o600 });
  }
  return { keys, created };
}

export function accountsOf(keys: Keys): Sep7Accounts {
  return { merchant: keys.merchant.publicKey(), memoRequired: keys.memoRequired.publicKey(), testIssuer: keys.testIssuer.publicKey() };
}

interface HorizonAccount {
  balances: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
  data?: Record<string, string>;
}

/** GET on a Horizon; 404 is an answer, not an error. */
export type HorizonGet = (base: string, path: string) => Promise<{ status: number; body: unknown }>;

export const horizonGet: HorizonGet = async (base, path) => {
  const response = await httpFetch(base + path);
  const body = response.status === 404 ? null : await response.json();
  if (!response.ok && response.status !== 404) throw new Error(`Horizon ${base}${path} answered ${response.status}`);
  return { status: response.status, body };
};

async function testnetAccount(get: HorizonGet, address: string): Promise<HorizonAccount | null> {
  const r = await get(TESTNET_HORIZON, `/accounts/${address}`);
  return r.status === 404 ? null : (r.body as HorizonAccount);
}

function hasTrustline(account: HorizonAccount, code: string, issuer: string): boolean {
  return account.balances.some((b) => b.asset_code === code && b.asset_issuer === issuer);
}

function memoRequired(account: HorizonAccount): boolean {
  const value = account.data?.[MEMO_REQUIRED_KEY];
  return value !== undefined && Buffer.from(value, 'base64').toString('utf8') === '1';
}

/** Steps taken to bring the accounts into shape, for the report. */
export interface EnsureStep {
  account: string;
  action: string;
  hash?: string;
}

/**
 * Opens what is missing and adds what the codes need: the merchant's trust lines (USDC,
 * EURC, LDTEST), the memo-required entry, and — for the T0b counter-check — the treasury's
 * trust line to USDC. Idempotent.
 */
export async function ensureAccounts(keys: Keys, treasury: Keypair | undefined, get: HorizonGet = horizonGet): Promise<EnsureStep[]> {
  const server = new Horizon.Server(TESTNET_HORIZON);
  const steps: EnsureStep[] = [];

  for (const kp of [keys.testIssuer, keys.merchant, keys.memoRequired]) {
    if (!(await testnetAccount(get, kp.publicKey()))) {
      const response = await httpFetch(`${TESTNET_FRIENDBOT}?addr=${encodeURIComponent(kp.publicKey())}`, {}, 60_000);
      if (!response.ok) throw new Error(`Friendbot answered ${response.status} for ${kp.publicKey()}`);
      steps.push({ account: kp.publicKey(), action: 'opened by Friendbot' });
    }
  }

  const submit = async (kp: Keypair, operations: xdr.Operation[], action: string) => {
    if (operations.length === 0) return;
    const source = await server.loadAccount(kp.publicKey());
    const builder = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).setTimeout(60);
    for (const op of operations) builder.addOperation(op);
    const tx = builder.build();
    tx.sign(kp);
    try {
      const r = await server.submitTransaction(tx);
      steps.push({ account: kp.publicKey(), action, hash: r.hash });
    } catch (error) {
      // Not fatal: the checks that follow withhold exactly the codes that needed this step.
      steps.push({ account: kp.publicKey(), action: `${action} FAILED: ${submitError(error)}` });
    }
  };

  // One trust line per transaction, and only to an issuer that exists: after a reset of the
  // testnet Circle's issuers may be missing for a while, and that must cost T0b/T1, not the run.
  const merchant = (await testnetAccount(get, keys.merchant.publicKey()))!;
  const wanted = [TESTNET_REGISTRY.USDC, TESTNET_REGISTRY.EURC, { code: TEST_ASSET_CODE, issuer: keys.testIssuer.publicKey() }];
  for (const asset of wanted.filter((a) => !hasTrustline(merchant, a.code, a.issuer))) {
    if (!(await testnetAccount(get, asset.issuer))) {
      steps.push({ account: keys.merchant.publicKey(), action: `trust line ${asset.code} skipped: issuer ${asset.issuer} not found on testnet` });
      continue;
    }
    await submit(keys.merchant, [Operation.changeTrust({ asset: new Asset(asset.code, asset.issuer) })], `trust line ${asset.code}`);
  }

  const memoReq = (await testnetAccount(get, keys.memoRequired.publicKey()))!;
  if (!memoRequired(memoReq)) {
    await submit(keys.memoRequired, [Operation.manageData({ name: MEMO_REQUIRED_KEY, value: '1' })], `data entry ${MEMO_REQUIRED_KEY} = 1`);
  }

  if (treasury) {
    const account = await testnetAccount(get, treasury.publicKey());
    if (account && (await testnetAccount(get, TESTNET_REGISTRY.USDC.issuer)) && !hasTrustline(account, TESTNET_REGISTRY.USDC.code, TESTNET_REGISTRY.USDC.issuer)) {
      await submit(treasury, [Operation.changeTrust({ asset: new Asset(TESTNET_REGISTRY.USDC.code, TESTNET_REGISTRY.USDC.issuer) })], 'treasury trust line USDC (T0b counter-check)');
    }
  }
  return steps;
}

export interface RequirementResult {
  requirement: Sep7Requirement;
  ok: boolean;
  detail: string;
}

/** Checks every requirement of every code against Horizon; each account is read once. */
export async function checkRequirements(codes: Sep7Code[], get: HorizonGet = horizonGet): Promise<Map<string, RequirementResult[]>> {
  const accounts = new Map<string, Promise<HorizonAccount | null>>();
  const account = (address: string) => {
    if (!accounts.has(address)) accounts.set(address, testnetAccount(get, address));
    return accounts.get(address)!;
  };
  const assets = new Map<string, Promise<boolean>>();
  const assetExists = (code: string, issuer: string) => {
    const key = `${code}:${issuer}`;
    if (!assets.has(key)) {
      assets.set(key, get(TESTNET_HORIZON, `/assets?asset_code=${encodeURIComponent(code)}&asset_issuer=${encodeURIComponent(issuer)}`)
        .then((r) => ((r.body as { _embedded?: { records?: unknown[] } } | null)?._embedded?.records?.length ?? 0) > 0));
    }
    return assets.get(key)!;
  };
  const mainnet = new Map<string, Promise<number>>();
  const mainnetStatus = (address: string) => {
    if (!mainnet.has(address)) mainnet.set(address, get(PUBLIC_HORIZON, `/accounts/${address}`).then((r) => r.status));
    return mainnet.get(address)!;
  };

  const out = new Map<string, RequirementResult[]>();
  for (const code of codes) {
    const results: RequirementResult[] = [];
    for (const req of code.requires) {
      switch (req.kind) {
        case 'account': {
          const ok = (await account(req.address)) !== null;
          results.push({ requirement: req, ok, detail: ok ? `${short(req.address)} exists on testnet` : `${short(req.address)} not found on testnet` });
          break;
        }
        case 'trustline': {
          const a = await account(req.address);
          const ok = a !== null && hasTrustline(a, req.code, req.issuer);
          results.push({ requirement: req, ok, detail: `${short(req.address)} ${ok ? 'trusts' : 'does not trust'} ${req.code} (${short(req.issuer)})` });
          break;
        }
        case 'memo-required': {
          const a = await account(req.address);
          const ok = a !== null && memoRequired(a);
          results.push({ requirement: req, ok, detail: `${short(req.address)} ${MEMO_REQUIRED_KEY} ${ok ? '= 1' : 'missing'}` });
          break;
        }
        case 'asset-exists': {
          const ok = await assetExists(req.code, req.issuer);
          results.push({ requirement: req, ok, detail: `${req.code} ${ok ? 'exists' : 'not found'} on testnet under ${short(req.issuer)}` });
          break;
        }
        case 'absent-on-mainnet': {
          const status = await mainnetStatus(req.address);
          results.push({ requirement: req, ok: status === 404, detail: `mainnet Horizon answered ${status} for ${short(req.address)}` });
          break;
        }
      }
    }
    out.set(code.id, results);
  }
  return out;
}

/** Horizon's result codes when it has them (op_no_issuer, …), else the message. */
function submitError(error: unknown): string {
  const codes = (error as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response?.data?.extras?.result_codes;
  return codes ? JSON.stringify(codes) : error instanceof Error ? error.message : String(error);
}

function short(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}
