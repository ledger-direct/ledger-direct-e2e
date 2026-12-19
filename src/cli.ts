#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { Command } from 'commander';
import { Wallet } from 'xrpl';
import { CASES, findCase } from './cases/catalogue.js';
import type { ChainId } from './chains/chain.js';
import { CHAINS, isAccountOf, isChain, ledgerFor, treasurySeedVariable } from './chains/index.js';
import { TESTNET_ISSUED, assetFromCurrency, isAsset } from './chains/xrpl/assets.js';
import { withClient } from './chains/xrpl/client.js';
import { bookOffers, buy } from './chains/xrpl/dex.js';
import { ensureTreasury, isAccountNotFound, type Stablecoin } from './chains/xrpl/ensure.js';
import { XAHAU } from './chains/xrpl/profile.js';
import { checkIssuers, judgeIssuers, warn } from './chains/xrpl/reset.js';
import { balances as xrplBalances, faucet, requireTrustlines, setTrustlines, walletFromSeed } from './chains/xrpl/wallets.js';
import { optionalAddress, redact, requireSeed } from './config.js';
import { createDriver, isTarget, TARGETS } from './drivers/factory.js';
import { isTryChain, TRY_PRESETS, tryShopAccount, type TryChain, type TrySelection } from './drivers/try.js';
import type { Target } from './drivers/factory.js';
import { DEFAULT_QUOTE_EXPIRY_SECONDS, defaultShopAccount, shopAccountVariables } from './runner/defaults.js';
import { mergeIntoBody, readPrBody, writePrBody } from './report/pr.js';
import { markdown, writeReport } from './report/report.js';
import { ledgerForRun, resolveCaseIds, runCases } from './runner/run.js';
import { HARNESS_VERSION } from './version.js';
import { DEFAULT_WALLET_FILE } from './sep7/accounts.js';
import { sep7CodesCommand, sep7Summary } from './sep7/command.js';
import { RECORD_ASSETS, RECORD_BUYERS, RECORD_COLOR_SCHEMES, RECORD_DEFAULTS, defaultOutDir, parseAsset, parseBuyer, parseColorScheme, parseSize, parseStart, recordChain, assertTryChain } from './record/options.js';

const program = new Command();
program
  .name('ld-e2e')
  .description('LedgerDirect end-to-end harness — testnet wallets, payments, and the PS-01…PS-15 catalogue, on XRPL, Stellar, Xahau and Interledger')
  .option('--json', 'machine-readable output')
  .option('--chain <chain>', `chain to operate on: ${CHAINS.join(' | ')}`, 'XRPL')
  .version(HARNESS_VERSION);

function out(data: unknown, human: () => string): void {
  const json = program.opts().json as boolean | undefined;
  process.stdout.write((json ? JSON.stringify(data, null, 2) : human()) + '\n');
}

function chain(): ChainId {
  const value = String(program.opts().chain);
  if (!isChain(value)) throw new Error(`unknown chain ${value}; known: ${CHAINS.join(', ')}`);
  return value.toUpperCase() as ChainId;
}

const wallet = program.command('wallet').description('testnet wallets: treasury, fresh receiving accounts, top-ups');

wallet
  .command('status [address]')
  .description('native and token balances; defaults to the treasury of the chain')
  .action(async (address?: string) => {
    const ledger = ledgerFor(chain());
    try {
      const target = address ?? optionalAddress(treasurySeedVariable(ledger.chain).replace('_SEED', '_ADDRESS')) ?? ledger.addressOf(requireSeed(treasurySeedVariable(ledger.chain)));
      const b = await ledger.balances(target);
      out(b, () => [
        `chain     ${ledger.chain}`,
        `account   ${b.address}`,
        `${ledger.nativeAsset.padEnd(9)} ${b.native}`,
        ...ledger.assets().filter((a) => !a.native).map((a) => `${a.code.padEnd(9)} ${b.tokens[a.code] ?? (b.trustlines.includes(a.code) ? '0' : '— (no trust line)')}`),
      ].join('\n'));
    } finally {
      await ledger.close();
    }
  });

wallet
  .command('fresh')
  .description('a brand-new faucet account, e.g. the receiving account for one run — prints the seed once, store it in the environment')
  .option('--trustlines', 'set trust lines to the issued assets', false)
  .action(async (opts: { trustlines: boolean }) => {
    const ledger = ledgerFor(chain());
    try {
      const created = await ledger.createFresh({ trustlines: opts.trustlines });
      out(created, () => [
        `chain      ${ledger.chain}`,
        `address    ${created.address}`,
        `seed       ${created.seed}   (shown once — put it in the environment, never in a repo)`,
        ...Object.entries(created.trustlines).map(([a, r]) => `trustline  ${a} ${r}`),
      ].join('\n'));
    } finally {
      await ledger.close();
    }
  });

wallet
  .command('fund <address>')
  .description('ask the faucet (XRPL) or Friendbot (Stellar) to top up an account')
  .action(async (address: string) => {
    const ledger = ledgerFor(chain());
    try {
      const r = await ledger.fund(address);
      out(r, () => `faucet sent ${r.amount} ${ledger.nativeAsset} to ${r.address}`);
    } finally {
      await ledger.close();
    }
  });

wallet
  .command('top-up')
  .description('XRPL: buy stablecoins for the treasury on the testnet DEX (immediate-or-cancel)')
  .option('--rlusd <value>', 'RLUSD to buy')
  .option('--usdc <value>', 'USDC to buy')
  .option('--max-xrp <value>', 'XRP to spend per purchase at most', '50')
  .option('--seed-env <variable>', 'environment variable holding the seed', 'LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED')
  .action(async (opts: { rlusd?: string; usdc?: string; maxXrp: string; seedEnv: string }) => {
    if (chain() !== 'XRPL') throw new Error('top-up via DEX exists for XRPL only; on Stellar issue a test asset or use a faucet');
    const w = walletFromSeed(requireSeed(opts.seedEnv));
    const results = await withClient(async (c) => {
      const r: Record<string, unknown> = {};
      // A real limit first: a line a filled offer creates has limit 0, and a run's sweep
      // could then not pay the coin back to the treasury. TrustSet is idempotent.
      const coins = [...(opts.rlusd ? ['RLUSD' as const] : []), ...(opts.usdc ? ['USDC' as const] : [])];
      if (coins.length > 0) requireTrustlines(await setTrustlines(c, w, coins));
      if (opts.rlusd) r.RLUSD = await buy(c, w, 'RLUSD', opts.rlusd, opts.maxXrp);
      if (opts.usdc) r.USDC = await buy(c, w, 'USDC', opts.usdc, opts.maxXrp);
      r.balances = await xrplBalances(c, w.classicAddress);
      return r;
    });
    out(results, () => redact(JSON.stringify(results, null, 2)));
  });

wallet
  .command('ensure')
  .description('XRPL, Xahau: bring the treasury up to the minimums a run needs (the native asset from the faucet, on XRPL the stablecoins from the DEX), or fail naming the shortfall')
  .option('--xrp <value>', 'XRP at least (XAH on Xahau)', '50')
  .option('--rlusd <value>', 'RLUSD at least', '10')
  .option('--usdc <value>', 'USDC at least', '10')
  .option('--max-xrp <value>', 'XRP to spend per stablecoin purchase at most', '50')
  .option('--seed-env <variable>', 'environment variable holding the seed', 'LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED')
  .action(async (opts: { xrp: string; rlusd: string; usdc: string; maxXrp: string; seedEnv: string }) => {
    if (chain() === 'STELLAR') throw new Error('ensure exists for XRPL and Xahau; on Stellar, Friendbot funds the treasury (wallet fund)');
    if (chain() === 'XAHAU') return ensureXahau(opts);
    const w = walletFromSeed(requireSeed(opts.seedEnv));
    const minimums = { xrp: Number(opts.xrp), tokens: { RLUSD: Number(opts.rlusd), USDC: Number(opts.usdc) } };
    for (const [name, value] of [['--xrp', minimums.xrp], ['--rlusd', minimums.tokens.RLUSD], ['--usdc', minimums.tokens.USDC]] as const) {
      if (!Number.isFinite(value) || value < 0) throw new Error(`${name}: "${value}" is not a non-negative number`);
    }
    const result = await withClient(async (c) => {
      // Shortly after a testnet reset a stablecoin whose issuer is not back yet can be neither
      // trusted nor bought: the treasury does without it and says so. Later it is an error.
      const coins = Object.keys(minimums.tokens) as Stablecoin[];
      const { withdrawn, stillMissing } = judgeIssuers(await checkIssuers(c, coins.map((code) => ({ code, issuer: TESTNET_ISSUED[code].issuer }))));
      if (stillMissing.length > 0) throw new Error(stillMissing.map((a) => a.reason).join('; '));
      for (const asset of withdrawn) {
        warn(asset.reason);
        delete minimums.tokens[asset.code as Stablecoin];
      }
      return ensureTreasury(minimums, {
        read: async () => {
          try {
            const b = await xrplBalances(c, w.classicAddress);
            return { xrp: Number(b.xrp), tokens: { RLUSD: Number(b.tokens.RLUSD ?? 0), USDC: Number(b.tokens.USDC ?? 0) } };
          } catch (error) {
            // A reset testnet no longer knows the treasury; the faucet creates it again.
            if (isAccountNotFound(error)) return { xrp: 0, tokens: { RLUSD: 0, USDC: 0 } };
            throw error;
          }
        },
        fund: async () => void (await faucet(w.classicAddress)),
        lineLimits: async () => {
          try {
            const lines = await c.request({ command: 'account_lines', account: w.classicAddress, ledger_index: 'validated' });
            const limits: Partial<Record<Stablecoin, string>> = {};
            for (const line of lines.result.lines) {
              const asset = assetFromCurrency(line.currency);
              if ((asset === 'RLUSD' || asset === 'USDC') && TESTNET_ISSUED[asset].issuer === line.account) limits[asset] = line.limit;
            }
            return limits;
          } catch (error) {
            if (isAccountNotFound(error)) return {};
            throw error;
          }
        },
        setLine: async (coin: Stablecoin) => requireTrustlines(await setTrustlines(c, w, [coin])),
        buy: async (coin: Stablecoin, amount: string) => (await buy(c, w, coin, amount, opts.maxXrp)).result,
        pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        log: (line) => process.stderr.write(line + '\n'),
      });
    });
    out(result, () => {
      const fmt = (t: typeof result.after) => `XRP ${t.xrp}, RLUSD ${t.tokens.RLUSD ?? 0}, USDC ${t.tokens.USDC ?? 0}`;
      return result.actions.length === 0 ? `treasury above its minimums: ${fmt(result.after)}` : `treasury topped up (${result.actions.join('; ')}): ${fmt(result.before)} → ${fmt(result.after)}`;
    });
  });

/**
 * Xahau's treasury holds XAH alone, and the faucet is its only source (1 000 XAH a request, one a
 * minute per address): the same loop as on XRPL, with nothing to buy and no lines to repair.
 */
async function ensureXahau(opts: { xrp: string; seedEnv: string }): Promise<void> {
  const seedEnv = opts.seedEnv === 'LEDGERDIRECT_TESTNET_XRPL_TREASURY_SEED' ? treasurySeedVariable('XAHAU') : opts.seedEnv;
  const w = walletFromSeed(requireSeed(seedEnv));
  const minimums = { xrp: Number(opts.xrp), tokens: {} };
  if (!Number.isFinite(minimums.xrp) || minimums.xrp < 0) throw new Error(`--xrp: "${opts.xrp}" is not a non-negative number`);
  const result = await withClient((c) =>
    ensureTreasury(minimums, {
      read: async () => {
        try {
          return { xrp: Number((await xrplBalances(c, w.classicAddress, XAHAU)).xrp), tokens: {} };
        } catch (error) {
          if (isAccountNotFound(error)) return { xrp: 0, tokens: {} };
          throw error;
        }
      },
      fund: async () => void (await faucet(w.classicAddress, XAHAU.faucet)),
      lineLimits: async () => ({}),
      setLine: async () => undefined,
      buy: async () => 'nothing to buy on Xahau',
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => process.stderr.write(line + '\n'),
    }), XAHAU.ws);
  out(result, () => (result.actions.length === 0 ? `treasury above its minimum: XAH ${result.after.xrp}` : `treasury topped up (${result.actions.join('; ')}): XAH ${result.before.xrp} → XAH ${result.after.xrp}`));
}

wallet
  .command('book <asset>')
  .description('XRPL: the best DEX offers selling RLUSD or USDC for XRP')
  .action(async (asset: string) => {
    if (!isAsset(asset) || asset === 'XRP') throw new Error('asset must be RLUSD or USDC');
    const offers = await withClient((c) => bookOffers(c, asset));
    out(offers, () => (offers.length === 0 ? 'no offers' : offers.map((o) => `${o.gives}  for  ${o.wants}`).join('\n')));
  });

program
  .command('pay')
  .description('send one payment the way a customer wallet would: exact displayed amount, payment identifier, chosen asset')
  .requiredOption('--to <address>', 'receiving account shown on the payment page')
  .requiredOption('--amount <decimal>', 'the amount exactly as the page displays it')
  .option('--id <identifier>', 'destination tag (XRPL, Xahau) or memo id (Stellar) shown on the payment page; none on Interledger, where --to is the incoming payment')
  .option('--tag <number>', 'alias of --id')
  .option('--asset <code>', 'asset to send; the native one by default (send another one than quoted to produce PS-04)')
  .option('--partial', 'XRPL: tfPartialPayment', false)
  .option('--seed-env <variable>', 'environment variable holding the payer seed (defaults to the chain treasury)')
  .action(async (opts: { to: string; amount: string; id?: string; tag?: string; asset?: string; partial: boolean; seedEnv?: string }) => {
    const ledger = ledgerFor(chain());
    try {
      const result = await ledger.pay({
        seed: requireSeed(opts.seedEnv ?? treasurySeedVariable(ledger.chain)),
        to: opts.to,
        identifier: opts.id ?? opts.tag,
        amount: opts.amount,
        asset: opts.asset ?? ledger.nativeAsset,
        partial: opts.partial,
      });
      out(result, () => [
        `result     ${result.result}${result.validated ? ' (validated)' : ''}`,
        `hash       ${result.hash}`,
        `delivered  ${result.delivered ?? '—'}`,
        `from       ${result.from}`,
        `explorer   ${result.explorer}`,
      ].join('\n'));
    } finally {
      await ledger.close();
    }
  });

const cases = program.command('cases').description('the case catalogue: payment status (PS) and refunds (RF)');
cases
  .command('list')
  .action(() => out(CASES, () => CASES.map((c) => `${c.id}  ${c.title}${c.nightlyOnly ? '  (nightly only)' : ''}${c.targets ? `  (${c.targets.join(', ')} only)` : ''}${c.chains ? `  (${c.chains.join(', ')} only)` : ''}`).join('\n')));
cases
  .command('show <id>')
  .action((id: string) => {
    const c = findCase(id);
    if (!c) throw new Error(`no such case ${id}`);
    out(c, () => [`${c.id} — ${c.title}`, `asset: ${c.asset}`, c.summary, ...c.expects.map((e) => `  - ${e}`)].join('\n'));
  });

/**
 * The try shop's own receiving account, read from its container log before the run, so the run can
 * put it back afterwards. Without it a try run would restore the dev shop's account from testnet.env.
 */
async function tryAccountOrFail(target: string, selection: TrySelection): Promise<string> {
  const on = assertTry(target);
  const account = await tryShopAccount(target as Target, selection, on);
  if (!account) {
    const where = selection.container ?? (selection.composeDir ? `the stack in ${selection.composeDir}` : TRY_PRESETS[target as Target].container);
    const xahau = on === 'XAHAU' ? ' A try shop logs its Xahau account once the Xahau testnet answered on a start: restart the stack when it did not.' : '';
    throw new Error(`--try: no ${on} receiving account in the log of ${where}. Is the try stack running? Start it with \`docker compose up -d --wait\` in dev/try.${xahau}`);
  }
  return account;
}

/** Every --try invocation: a known target on a chain the try stacks take, checked before any driver is built. */
function assertTry(target: string): TryChain {
  if (!isTarget(target)) throw new Error(`no driver for ${target} — targets: ${TARGETS.join(', ')}`);
  const on = chain();
  if (!isTryChain(on)) throw new Error('--try: the try stacks run on the XRP Ledger and Xahau testnets only');
  return on;
}

program
  .command('run')
  .description('run catalogue cases against a plugin and write the report')
  .requiredOption('--target <plugin>', TARGETS.join(' | '))
  .option('--try', "the plugin's try stack (dev/try, docker compose up) instead of the dev shop: its port, compose project and demo logins; afterwards the shop goes back to its own account", false)
  .option('--base-url <url>', 'how the shop is reached from here (default per target: LD_E2E_<TARGET>_BASE_URL or the dev-stack port)')
  .option('--compose-dir <dir>', "PrestaShop, WooCommerce, Magento: the shop's compose folder (LD_E2E_<TARGET>_COMPOSE_DIR)")
  .option('--compose-files <files>', 'WooCommerce: comma-separated compose files to pass with -f (LD_E2E_WOOCOMMERCE_COMPOSE_FILES)')
  .option('--access-key <key>', 'Shopware: sales channel access key (LD_E2E_SHOPWARE_ACCESS_KEY)')
  .option('--container <name>', 'Shopware: docker container for the scheduled task (LD_E2E_SHOPWARE_CONTAINER)')
  .option('--cases <ids>', 'comma-separated case IDs, or a set of the payment cases: "automated" (every runner but the nightly-only cases), "testnet" (every runner but the long waits: automated plus PS-04), "nightly" (every runner); "refund" (the refund cases, under LD_E2E_REFUND_RUN_BUDGET where set); or "all" (the catalogue)', 'automated')
  .option('--receiving-account <address>', 'reuse an account instead of creating a fresh one (debugging); on Interledger the shop\'s wallet address, when LD_E2E_<TARGET>_INTERLEDGER_SHOP_ACCOUNT does not name it')
  .option('--keep-account', "leave the run's receiving account configured; by default the shop goes back to its own (LD_E2E_<TARGET>_SHOP_ACCOUNT or the wallet file's LEDGERDIRECT_TESTNET_<TARGET>_SHOP_ADDRESS)", false)
  .option('--timeout <seconds>', 'per-case wait for a state', '240')
  .option('--report <file>', 'JSON report path', 'out/report.json')
  .action(async (opts: { target: string; try: boolean; baseUrl?: string; composeDir?: string; composeFiles?: string; accessKey?: string; container?: string; cases: string; receivingAccount?: string; keepAccount: boolean; timeout: string; report: string }) => {
    if (opts.try) assertTry(opts.target);
    const { driver, baseUrl } = createDriver(opts.target, {
      try: opts.try,
      baseUrl: opts.baseUrl,
      composeDir: opts.composeDir,
      composeFiles: opts.composeFiles?.split(',').map((f) => f.trim()).filter(Boolean),
      accessKey: opts.accessKey,
      container: opts.container,
    });
    const caseIds = resolveCaseIds(opts.cases);
    const report = await runCases({
      driver,
      // A run with refund cases is charged to the refund budget, where one is set (ledgerForRun()).
      ledger: ledgerForRun(chain(), caseIds),
      baseUrl,
      caseIds,
      receivingAccount: opts.receivingAccount,
      keepAccount: opts.keepAccount,
      restoreAccount: opts.try && !opts.keepAccount ? await tryAccountOrFail(opts.target, { composeDir: opts.composeDir, composeFiles: opts.composeFiles?.split(',').map((f) => f.trim()).filter(Boolean), container: opts.container }) : undefined,
      timeoutMs: Number.parseInt(opts.timeout, 10) * 1000,
      version: program.version() ?? '0.0.0',
      log: (line) => process.stderr.write(redact(line) + '\n'),
    });
    await writeReport(report, opts.report);
    const failed = report.results.filter((r) => r.outcome === 'fail').length;
    const spent = Object.entries(report.spending?.spent ?? {}).map(([code, amount]) => `${amount} ${code}`).join(', ') || 'nothing';
    out(report, () => markdown(report) + `\nspent: ${spent}\nreport: ${opts.report}`);
    if (failed > 0) process.exitCode = 1;
  });

program
  .command('record')
  .description('film a real testnet purchase in a headless browser: the payment page (or the whole purchase), the payment, the confirmation — MP4, stills and recording.json')
  .requiredOption('--target <plugin>', TARGETS.join(' | '))
  .option('--try', "the plugin's try stack (dev/try, docker compose up) instead of the dev shop", false)
  .option('--asset <code>', RECORD_ASSETS.join(' | '), RECORD_DEFAULTS.asset)
  .option('--start <where>', 'payment: from the payment page on; shop: the whole purchase from the home page (needs the plugin\'s dev/try/browser/walk.mjs)', RECORD_DEFAULTS.start)
  .option('--as <buyer>', `who buys: ${RECORD_BUYERS.join(' | ')} (customer: an account made for the recording is logged in off camera, so the checkout shows no address form; needs the plugin\'s walk)`, 'guest')
  .option('--product <number>', 'the product number of the article the walk buys in the browser (default: the walk\'s own article)')
  .option('--size <WxH>', 'video size, e.g. 1280x720 or 1080x1080', RECORD_DEFAULTS.size)
  .option('--color-scheme <scheme>', `prefers-color-scheme the pages see: ${RECORD_COLOR_SCHEMES.join(' | ')} (never the system's)`, RECORD_DEFAULTS.colorScheme)
  .option('--out <dir>', 'output folder (default out/recordings/<target>-<asset>-<start>-<size>-<scheme>-<timestamp>)')
  .option('--base-url <url>', 'how the shop is reached from here (LD_E2E_<TARGET>_BASE_URL)')
  .option('--compose-dir <dir>', "the shop's compose folder; with --start shop also where browser/walk.mjs is (default: the running shop container's)")
  .option('--compose-files <files>', 'WooCommerce: comma-separated compose files (LD_E2E_WOOCOMMERCE_COMPOSE_FILES)')
  .option('--access-key <key>', 'Shopware: sales channel access key (LD_E2E_SHOPWARE_ACCESS_KEY)')
  .option('--container <name>', 'Shopware: docker container (LD_E2E_SHOPWARE_CONTAINER)')
  .action(async (opts: { target: string; try: boolean; asset: string; start: string; as: string; product?: string; size: string; colorScheme: string; out?: string; baseUrl?: string; composeDir?: string; composeFiles?: string; accessKey?: string; container?: string }) => {
    if (!isTarget(opts.target)) throw new Error(`no driver for ${opts.target} — targets: ${TARGETS.join(', ')}`);
    const asset = parseAsset(opts.asset);
    const buyer = parseBuyer(opts.as);
    const payOn = recordChain(asset, chain());
    assertTryChain(opts.try, payOn);
    const start = parseStart(opts.start);
    const size = parseSize(opts.size);
    const colorScheme = parseColorScheme(opts.colorScheme);
    const { driver, baseUrl } = createDriver(opts.target, {
      try: opts.try,
      baseUrl: opts.baseUrl,
      composeDir: opts.composeDir,
      composeFiles: opts.composeFiles?.split(',').map((f) => f.trim()).filter(Boolean),
      accessKey: opts.accessKey,
      container: opts.container,
    });
    const { recordPurchase } = await import('./record/record.js');
    const result = await recordPurchase({
      target: opts.target,
      driver,
      baseUrl,
      try: opts.try,
      chain: payOn,
      asset,
      start,
      ...(buyer === 'customer' ? { buyer } : {}),
      ...(opts.product ? { product: opts.product } : {}),
      colorScheme,
      size,
      outDir: opts.out ?? defaultOutDir(opts.target, asset, start, size, new Date(), undefined, colorScheme),
      harnessVersion: program.version() ?? '0.0.0',
      composeDir: opts.composeDir,
      container: opts.container ?? (opts.try ? TRY_PRESETS[opts.target].container : process.env.LD_E2E_SHOPWARE_CONTAINER),
      log: (line) => process.stderr.write(line + '\n'),
    });
    const payment = result.manifest.payment as { transactionHash?: string; explorer?: string } | null;
    out(result, () => [`recording  ${result.outDir}`, `hash       ${payment?.transactionHash ?? '—'}`, `explorer   ${payment?.explorer ?? '—'}`].join('\n'));
  });

const shop = program.command('shop').description("the dev shop's LedgerDirect configuration");
shop
  .command('reset')
  .description("put the shop back on its own receiving account (testnet, every asset on, 300 s quote) after a run or a manual test left something else there")
  .requiredOption('--target <plugin>', TARGETS.join(' | '))
  .option('--account <address>', 'the account to set; default LD_E2E_<TARGET>[_<CHAIN>]_SHOP_ACCOUNT, else LEDGERDIRECT_TESTNET_<TARGET>[_<CHAIN>]_SHOP_ADDRESS (no chain infix for XRPL)')
  .option('--quote-expiry <seconds>', 'quote validity to set', String(DEFAULT_QUOTE_EXPIRY_SECONDS))
  .option('--try', "the plugin's try stack: put it back on the account it set up on its last start", false)
  .option('--base-url <url>', 'how the shop is reached from here (LD_E2E_<TARGET>_BASE_URL)')
  .option('--compose-dir <dir>', "PrestaShop, WooCommerce, Magento: the shop's compose folder (LD_E2E_<TARGET>_COMPOSE_DIR)")
  .option('--compose-files <files>', 'WooCommerce: comma-separated compose files (LD_E2E_WOOCOMMERCE_COMPOSE_FILES)')
  .option('--access-key <key>', 'Shopware: sales channel access key (LD_E2E_SHOPWARE_ACCESS_KEY)')
  .option('--container <name>', 'Shopware: docker container (LD_E2E_SHOPWARE_CONTAINER)')
  .action(async (opts: { target: string; try: boolean; account?: string; quoteExpiry: string; baseUrl?: string; composeDir?: string; composeFiles?: string; accessKey?: string; container?: string }) => {
    if (!isTarget(opts.target)) throw new Error(`no driver for ${opts.target} — targets: ${TARGETS.join(', ')}`);
    if (opts.try) assertTry(opts.target);
    const account = opts.account ?? (opts.try ? await tryAccountOrFail(opts.target, { composeDir: opts.composeDir, composeFiles: opts.composeFiles?.split(',').map((f) => f.trim()).filter(Boolean), container: opts.container }) : defaultShopAccount(opts.target, chain()));
    const [harnessVariable, walletVariable] = shopAccountVariables(opts.target, chain());
    if (!account) {
      throw new Error(`no ${chain()} shop account known for ${opts.target}: pass --account, or set ${harnessVariable} or ${walletVariable}`);
    }
    if (!isAccountOf(chain(), account)) {
      throw new Error(`${account} is not a ${chain()} account${opts.account ? '' : ` (from ${harnessVariable} / ${walletVariable})`}; nothing written`);
    }
    const { driver } = createDriver(opts.target, {
      try: opts.try,
      baseUrl: opts.baseUrl,
      composeDir: opts.composeDir,
      composeFiles: opts.composeFiles?.split(',').map((f) => f.trim()).filter(Boolean),
      accessKey: opts.accessKey,
      container: opts.container,
    });
    const ledger = ledgerFor(chain());
    const config = { chain: ledger.chain, destinationAccount: account, network: 'testnet' as const, assets: ledger.assets().map((a) => a.code), quoteExpirySeconds: Number.parseInt(opts.quoteExpiry, 10) };
    await driver.configure(config);
    out({ target: opts.target, ...config }, () => `${opts.target}: receiving account ${account}, ${config.assets.join('/')} on, quote ${config.quoteExpirySeconds} s`);
  });

const sep7 = program.command('sep7').description('SEP-7 test codes for wallets on the Stellar testnet (stellar/freighter-mobile#709)');
sep7
  .command('codes')
  .description('set up the three SEP-7 accounts, check their state on Horizon and write the codes as PNGs, Markdown and JSON')
  .option('--out <dir>', 'output folder', 'out/sep7')
  .option('--wallet-file <path>', 'where a missing account seed is appended (never printed)', DEFAULT_WALLET_FILE)
  .option('--no-png', 'skip the PNGs (they need Chrome through puppeteer-core)')
  .option('--counter-check', 'pay T0, T0b, T3b, T5, T6 and T7 once from the treasury and check what arrived', false)
  .action(async (opts: { out: string; walletFile: string; png: boolean; counterCheck: boolean }) => {
    if (chain() !== 'STELLAR') throw new Error('sep7 codes are Stellar requests: run it with --chain STELLAR');
    const result = await sep7CodesCommand({ outDir: opts.out, walletFile: opts.walletFile, png: opts.png, counterCheck: opts.counterCheck });
    out(result.report, () => sep7Summary(result, opts.walletFile));
  });

const reportCmd = program.command('report').description('turn a report into evidence where it belongs');
reportCmd
  .command('markdown')
  .option('--from <file>', 'JSON report', 'out/report.json')
  .action(async (opts: { from: string }) => {
    const report = JSON.parse(await readFile(opts.from, 'utf8'));
    process.stdout.write(markdown(report));
  });
reportCmd
  .command('pr')
  .description('tick the cases in a pull request\'s "Manual end-to-end tests" section, with hashes')
  .requiredOption('--repo <owner/name>')
  .requiredOption('--pr <number>')
  .option('--from <file>', 'JSON report', 'out/report.json')
  .option('--dry-run', 'print the new body instead of writing it', false)
  .action(async (opts: { repo: string; pr: string; from: string; dryRun: boolean }) => {
    const report = JSON.parse(await readFile(opts.from, 'utf8'));
    const body = await readPrBody(opts.repo, Number.parseInt(opts.pr, 10));
    const merged = mergeIntoBody(body, report);
    if (opts.dryRun) {
      process.stdout.write(merged.body + '\n');
      process.stderr.write(`would replace ${merged.replaced.join(', ') || 'nothing'}; would add ${merged.missing.join(', ') || 'nothing'}\n`);
      return;
    }
    await writePrBody(opts.repo, Number.parseInt(opts.pr, 10), merged.body);
    out({ replaced: merged.replaced, added: merged.missing }, () => `updated ${opts.repo}#${opts.pr}: replaced ${merged.replaced.join(', ') || 'nothing'}, added ${merged.missing.join(', ') || 'nothing'}`);
  });

program
  .command('mcp')
  .description('serve the same functions as MCP tools over stdio (see scripts/ld-e2e-mcp for the wallet environment)')
  .action(async () => {
    const { serveStdio } = await import('./mcp.js');
    await serveStdio();
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(redact(message) + '\n');
  process.exit(1);
});
