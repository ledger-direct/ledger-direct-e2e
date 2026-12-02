import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { PUBLIC_HORIZON, TESTNET_HORIZON, TESTNET_PASSPHRASE, TESTNET_REGISTRY } from '../src/chains/stellar/assets.js';
import { parseSep7Pay, rawUrlEncode, sep7PayUri } from '../src/chains/stellar/sep7.js';
import { checkRequirements, ensureAccounts, loadOrCreateKeys, SEP7_ROLES, type HorizonGet } from '../src/sep7/accounts.js';
import { writeSvgs } from '../src/sep7/render.js';
import { sep7Codes } from '../src/sep7/codes.js';
import { checkRegistry, coreStellarUri, parseRegistryTestnet } from '../src/sep7/core.js';
import { buildReport, reportMarkdown } from '../src/sep7/report.js';

// Public addresses generated for this test only; no account behind them is used anywhere.
const accounts = {
  merchant: 'GCQGQ6TD5Q5VS2CQ3ENGK3VNHPAYKXYUZ74HBGXSXS5IWYPVKMCKWEFC',
  memoRequired: 'GAMNXPDEPH3S4JM3C6GG2QTOJQY3QWOXXCX7UJWGF6S7ZTXCSF2MUP2C',
  testIssuer: 'GD3MDGOT73ODT2GGALOOXNXVY67RR3JQ6GNNNLDDUH3FQP3KWT55GE6S',
};

describe('SEP-7 builder', () => {
  it('encodes like PHP rawurlencode', () => {
    expect(rawUrlEncode('Test SDF Network ; September 2015')).toBe('Test%20SDF%20Network%20%3B%20September%202015');
    expect(rawUrlEncode("a!'()*~._-")).toBe('a%21%27%28%29%2A~._-');
    expect(rawUrlEncode('Order 10023 · Example Shop')).toBe('Order%2010023%20%C2%B7%20Example%20Shop');
  });

  it('keeps the core order of the parameters', () => {
    const uri = sep7PayUri({ destination: accounts.merchant, amount: '1', assetCode: 'USDC', assetIssuer: TESTNET_REGISTRY.USDC.issuer, memo: '7', memoType: 'MEMO_ID', networkPassphrase: TESTNET_PASSPHRASE });
    expect(uri).toBe(`web+stellar:pay?destination=${accounts.merchant}&amount=1&asset_code=USDC&asset_issuer=${TESTNET_REGISTRY.USDC.issuer}&memo=7&memo_type=MEMO_ID&network_passphrase=Test%20SDF%20Network%20%3B%20September%202015`);
  });

  it('reads a request back as it was built', () => {
    for (const code of sep7Codes(accounts)) expect(parseSep7Pay(code.uri)).toEqual(code.request);
  });

  it('refuses half an asset and a memo type without memo', () => {
    expect(() => sep7PayUri({ destination: accounts.merchant, assetCode: 'USDC' })).toThrow(/go together/);
    expect(() => sep7PayUri({ destination: accounts.merchant, memoType: 'MEMO_ID' })).toThrow(/without memo/);
  });
});

describe('SEP-7 test codes', () => {
  const codes = sep7Codes(accounts);
  const byId = Object.fromEntries(codes.map((c) => [c.id, c]));

  it('has every case of the handover plus T7', () => {
    expect(codes.map((c) => c.id)).toEqual(['T0', 'T0b', 'T1', 'T1b', 'T2', 'T3', 'T3b', 'T4', 'T5', 'T6', 'T7']);
  });

  it('puts the testnet passphrase in every code but T4, and the public one in T4', () => {
    for (const code of codes.filter((c) => c.id !== 'T4')) expect(code.request.networkPassphrase).toBe(TESTNET_PASSPHRASE);
    expect(byId.T4!.uri).toContain('network_passphrase=Public%20Global%20Stellar%20Network%20%3B%20September%202015');
    expect(byId.T4!.requires).toContainEqual({ kind: 'absent-on-mainnet', address: accounts.merchant });
    expect(byId.T4!.warning).toBe('Testnet only, do not pay on mainnet');
    expect(byId.T4!.request.amount).toBe('0.1');
  });

  it('leaves the memo out of T3 only, the amount out of T5 only', () => {
    expect(codes.filter((c) => c.request.memo === undefined).map((c) => c.id)).toEqual(['T3']);
    expect(codes.filter((c) => c.request.amount === undefined).map((c) => c.id)).toEqual(['T5']);
    expect(byId.T3!.request.destination).toBe(accounts.memoRequired);
    expect(byId.T3b!.request.destination).toBe(accounts.memoRequired);
  });

  it('takes the stablecoin issuers from the registry copy', () => {
    expect(byId.T0b!.request.assetIssuer).toBe(TESTNET_REGISTRY.USDC.issuer);
    expect(byId.T1!.request.assetIssuer).toBe(TESTNET_REGISTRY.EURC.issuer);
    expect(byId.T1b!.request).toMatchObject({ assetCode: 'LDTEST', assetIssuer: accounts.testIssuer });
  });

  it('pays no error case in the counter-check', () => {
    expect(codes.filter((c) => c.counterCheck).map((c) => c.id)).toEqual(['T0', 'T0b', 'T3b', 'T5', 'T6', 'T7']);
  });

  it('sends T6 as text and T7 with its message', () => {
    expect(byId.T6!.uri).toContain('memo=FL-204&memo_type=MEMO_TEXT');
    expect(byId.T7!.uri).toContain('msg=Order%2010023%20%C2%B7%20Example%20Shop');
  });
});

describe('the core as reference', () => {
  it('reads the testnet issuers from a registry file', () => {
    const php = `private const ISSUERS = [
        self::USDC => [
            'mainnet' => 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
            'testnet' => '${TESTNET_REGISTRY.USDC.issuer}',
        ],
        self::EURC => [
            'testnet' => '${TESTNET_REGISTRY.EURC.issuer}',
        ],
    ];`;
    expect(parseRegistryTestnet(php)).toEqual({ USDC: TESTNET_REGISTRY.USDC.issuer, EURC: TESTNET_REGISTRY.EURC.issuer });
  });

  it('has the issuers of the core checkout, when there is one', async () => {
    const result = await checkRegistry();
    if (result.status === 'not checked') return;
    expect(result.status, result.detail).toBe('matches');
  });

  it('builds T0 and T0b exactly as the core does, when a core checkout and php are there', async () => {
    const codes = Object.fromEntries(sep7Codes(accounts).map((c) => [c.id, c]));
    const t0 = await coreStellarUri({ destination: accounts.merchant, memo: 10001, amount: '1' });
    if (t0 === null) return;
    expect(t0).toBe(codes.T0!.uri);
    const t0b = await coreStellarUri({ destination: accounts.merchant, memo: 10002, amount: '0.1', asset: TESTNET_REGISTRY.USDC });
    expect(t0b).toBe(codes.T0b!.uri);
  });
});

describe('the accounts', () => {
  it('creates missing seeds into the wallet file without printing them, and reuses them next time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ld-sep7-'));
    const file = join(dir, 'testnet.env');
    await writeFile(file, 'EXISTING=1', { mode: 0o644 });
    const env: NodeJS.ProcessEnv = {};
    const first = await loadOrCreateKeys(file, env);
    expect(first.created).toEqual(Object.values(SEP7_ROLES));
    const content = await readFile(file, 'utf8');
    expect(content.startsWith('EXISTING=1\n')).toBe(true);
    for (const prefix of Object.values(SEP7_ROLES)) {
      expect(content).toContain(`${prefix}_SEED=${env[`${prefix}_SEED`]}`);
      expect(content).toContain(`${prefix}_ADDRESS=${env[`${prefix}_ADDRESS`]}`);
    }
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const second = await loadOrCreateKeys(file, env);
    expect(second.created).toEqual([]);
    expect(second.keys.merchant.publicKey()).toBe(first.keys.merchant.publicKey());
    expect(await readFile(file, 'utf8')).toBe(content);
  });

  it('refuses an address without its seed instead of replacing the account', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ld-sep7-'));
    const env: NodeJS.ProcessEnv = { [`${SEP7_ROLES.merchant}_ADDRESS`]: accounts.merchant };
    await expect(loadOrCreateKeys(join(dir, 'testnet.env'), env)).rejects.toThrow(/SEED is not: load the wallet file/);
  });

  it('refuses a seed whose address is another', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ld-sep7-'));
    const env: NodeJS.ProcessEnv = { [`${SEP7_ROLES.merchant}_SEED`]: Keypair.random().secret(), [`${SEP7_ROLES.merchant}_ADDRESS`]: accounts.merchant };
    await expect(loadOrCreateKeys(join(dir, 'testnet.env'), env)).rejects.toThrow(/does not belong/);
  });
});

describe('checking the state on Horizon', () => {
  const merchantAccount = {
    balances: [
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: TESTNET_REGISTRY.USDC.issuer },
      { asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: TESTNET_REGISTRY.EURC.issuer },
      { asset_type: 'credit_alphanum12', asset_code: 'LDTEST', asset_issuer: accounts.testIssuer },
      { asset_type: 'native' },
    ],
  };
  const fake = (mainnetStatus: number, memoRequired = true): HorizonGet => async (base, path) => {
    if (base === PUBLIC_HORIZON) return { status: mainnetStatus, body: mainnetStatus === 404 ? null : {} };
    expect(base).toBe(TESTNET_HORIZON);
    if (path.startsWith('/assets')) return { status: 200, body: { _embedded: { records: [{}] } } };
    if (path === `/accounts/${accounts.merchant}`) return { status: 200, body: merchantAccount };
    if (path === `/accounts/${accounts.memoRequired}`) return { status: 200, body: { balances: [], data: memoRequired ? { 'config.memo_required': Buffer.from('1').toString('base64') } : {} } };
    if (path === `/accounts/${accounts.testIssuer}`) return { status: 200, body: { balances: [] } };
    return { status: 404, body: null };
  };

  it('passes every code when the accounts are in shape and the merchant is unknown on mainnet', async () => {
    const results = await checkRequirements(sep7Codes(accounts), fake(404));
    for (const [id, checks] of results) expect(checks.every((c) => c.ok), id).toBe(true);
  });

  it('fails T4 alone when the merchant exists on mainnet', async () => {
    const results = await checkRequirements(sep7Codes(accounts), fake(200));
    const failed = [...results].filter(([, checks]) => checks.some((c) => !c.ok)).map(([id]) => id);
    expect(failed).toEqual(['T4']);
  });

  it('fails T3 and T3b without the SEP-29 entry', async () => {
    const results = await checkRequirements(sep7Codes(accounts), fake(404, false));
    const failed = [...results].filter(([, checks]) => checks.some((c) => !c.ok)).map(([id]) => id);
    expect(failed).toEqual(['T3', 'T3b']);
  });
});

describe('a testnet reset that took an issuer', () => {
  it('skips the trust line to a missing issuer instead of failing the run', async () => {
    const keys = { merchant: Keypair.random(), memoRequired: Keypair.random(), testIssuer: Keypair.random() };
    const get: HorizonGet = async (_base, path) => {
      if (path === `/accounts/${TESTNET_REGISTRY.EURC.issuer}`) return { status: 404, body: null };
      if (path === `/accounts/${keys.merchant.publicKey()}`) {
        return { status: 200, body: { balances: [
          { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: TESTNET_REGISTRY.USDC.issuer },
          { asset_type: 'credit_alphanum12', asset_code: 'LDTEST', asset_issuer: keys.testIssuer.publicKey() },
        ] } };
      }
      if (path === `/accounts/${keys.memoRequired.publicKey()}`) return { status: 200, body: { balances: [], data: { 'config.memo_required': 'MQ==' } } };
      return { status: 200, body: { balances: [] } };
    };
    const steps = await ensureAccounts(keys, undefined, get);
    expect(steps).toEqual([{ account: keys.merchant.publicKey(), action: `trust line EURC skipped: issuer ${TESTNET_REGISTRY.EURC.issuer} not found on testnet` }]);
  });
});

describe('withheld codes in the output folder', () => {
  it('overwrite the QR code of an earlier run instead of leaving it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ld-sep7-'));
    const [t0, t4] = sep7Codes(accounts).filter((c) => c.id === 'T0' || c.id === 'T4');
    await writeSvgs([t0!, t4!], dir);
    expect(await readFile(join(dir, 'T4.svg'), 'utf8')).toContain('<path');
    await writeSvgs([t0!], dir, [{ id: 'T4', reason: 'mainnet Horizon answered 200' }]);
    const t4svg = await readFile(join(dir, 'T4.svg'), 'utf8');
    expect(t4svg).toContain('T4: withheld');
    expect(t4svg).not.toContain('<path');
  });
});

describe('the report', () => {
  it('names the accounts, every code and what was withheld, without a seed', () => {
    const codes = sep7Codes(accounts);
    const report = buildReport({
      generatedAt: '2026-11-30T12:00:00Z',
      accounts,
      registry: { status: 'matches', detail: 'equal' },
      codes: codes.filter((c) => c.id !== 'T4'),
      checks: new Map(codes.map((c) => [c.id, [{ requirement: c.requires[0]!, ok: true, detail: 'exists' }]])),
      pngs: { T0: 'T0.png' },
      counterChecks: [{ id: 'T0', status: 'passed', detail: 'arrived as coded', hash: 'abc', explorer: 'https://stellar.expert/explorer/testnet/tx/abc' }],
      withheld: [{ id: 'T4', reason: 'mainnet Horizon answered 200' }],
    });
    const md = reportMarkdown(report);
    expect(md).toContain(`https://stellar.expert/explorer/testnet/account/${accounts.merchant}`);
    expect(md).toContain('| T0 | Reference: a LedgerDirect payment page today |');
    expect(md).toContain('passed: arrived as coded ([tx](https://stellar.expert/explorer/testnet/tx/abc))');
    expect(md).toContain('- **T4**: mainnet Horizon answered 200');
    expect(md).not.toMatch(/\bS[A-Z2-7]{55}\b/);
  });

  it('keeps a table row whole when a detail holds a pipe, a backslash or a line break', () => {
    const codes = sep7Codes(accounts).filter((c) => c.id === 'T0');
    const report = buildReport({
      generatedAt: '2026-11-30T12:00:00Z',
      accounts,
      registry: { status: 'matches', detail: 'equal' },
      codes,
      checks: new Map([['T0', [{ requirement: codes[0]!.requires[0]!, ok: false, detail: 'Horizon said a|b, then C:\\tmp\\|\nand more' }]]]),
      pngs: {},
      counterChecks: [],
      withheld: [],
    });
    const row = reportMarkdown(report).split('\n').find((line) => line.startsWith('| T0 |'))!;
    expect(row).toContain('✗ Horizon said a\\|b, then C:\\\\tmp\\\\\\| and more');
    // Seven cells: no pipe of the detail ends one.
    expect(row.split(/(?<!\\)\|/)).toHaveLength(9);
  });
});
