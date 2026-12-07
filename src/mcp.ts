import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { CASES, findCase } from './cases/catalogue.js';
import { CHAINS, isChain, ledgerFor, treasurySeedVariable } from './chains/index.js';
import { INTERLEDGER_ASSETS } from './chains/interledger/assets.js';
import { type ChainId, describeUnvalidated, type Ledger } from './chains/chain.js';
import { spendGuard } from './chains/spend.js';
import { redact, requireSeed } from './config.js';
import { createDriver, TARGETS } from './drivers/factory.js';
import { TRY_PRESETS } from './drivers/try.js';
import { defaultOutDir, parseSize, RECORD_ASSETS, RECORD_COLOR_SCHEMES, RECORD_DEFAULTS, RECORD_STARTS, recordChain, assertTryChain } from './record/options.js';
import { HARNESS_VERSION } from './version.js';
import { hasPlatformState } from './drivers/platform.js';
import { mergeIntoBody, readPrBody, writePrBody } from './report/pr.js';
import { markdown, writeReport } from './report/report.js';
import { resolveCaseIds, runCases } from './runner/run.js';
import { approvedOrRefuse, ShopSession } from './session.js';

/**
 * The MCP server: the same functions as the CLI, as tools for a coding
 * session or an agent. Three groups — shopping and paying, wallets, the
 * case catalogue — over one kernel.
 *
 * Rules that hold for every tool:
 * - Testnet only. There is no mainnet URL in this program; a mainnet mode
 *   is a separate decision, to follow once the canary token exists.
 * - No seed ever leaves the process. A fresh account's seed stays in
 *   memory; tools return addresses, hashes and states.
 * - A payment above LD_E2E_MAX_PAYMENT (in the asset's units), or beyond
 *   LD_E2E_RUN_BUDGET for this server start, is refused, not questioned: the
 *   agent reads the amount off the page, the spend guard (chains/spend.ts)
 *   caps what the server will sign — the same guard as for the CLI.
 * - Every payment answers with the hash and an explorer link, so the agent
 *   can show evidence instead of claiming success.
 */
/** Every asset an order may be quoted in, on any chain: the ledgers' own, and what an Interledger wallet may hold. */
export const ORDER_ASSETS = [...new Set(['XRP', 'RLUSD', 'USDC', 'XAH', 'XLM', 'EURC', ...INTERLEDGER_ASSETS])] as [string, ...string[]];

export function createServer(options: { session?: ShopSession } = {}): McpServer {
  const server = new McpServer({ name: 'ledger-direct-e2e', version: HARNESS_VERSION });
  // Orders, drivers and paying what a page shows live in the session — the same kernel the lab uses.
  const session = options.session ?? new ShopSession();
  const freshSeeds = new Map<string, string>();
  const jobs = new Map<string, { status: 'running' | 'done' | 'failed'; startedAt: string; log: string[]; result?: unknown; error?: string }>();
  const maxPayment = spendGuard().describeCap();

  const targetSchema = z.enum(TARGETS).describe('the shop under test');
  const chainEnum = z.enum(CHAINS);
  const chainSchema = chainEnum.default('XRPL').describe('the chain; XRPL by default');
  const orderAsset = z.enum(ORDER_ASSETS);

  function text(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
    return { content: [{ type: 'text', text: redact(typeof data === 'string' ? data : JSON.stringify(data, null, 2)) }] };
  }

  async function withLedger<T>(chain: ChainId, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
    const ledger = ledgerFor(chain);
    try {
      return await fn(ledger);
    } finally {
      await ledger.close();
    }
  }

  const knownOrder = (orderId: string) => {
    try {
      return session.get(orderId);
    } catch {
      throw new Error(`order ${orderId} was not placed in this session; place it with shop_place_order first`);
    }
  };

  // --- shopping and paying ------------------------------------------------

  server.registerTool('shop_search_products', {
    title: 'Search products',
    description: 'Products matching a free-text query in the shop, as a customer would search. Returns id, number, name and gross price; pick one for shop_place_order.',
    inputSchema: { target: targetSchema, query: z.string().min(1) },
  }, async ({ target, query }) => text(await session.findProducts(target, query)));

  server.registerTool('shop_place_order', {
    title: 'Place an order',
    description: 'Places an order for a product paid with a LedgerDirect asset and reads the payment page: what to send, where, with which identifier. Nothing is paid yet.',
    inputSchema: {
      target: targetSchema,
      asset: orderAsset.describe('the asset the order is quoted in; XAH places the order on Xahau, XLM and EURC on Stellar, EUR, USD and DSUSD on Interledger'),
      chain: chainEnum.optional().describe('the chain to place the order on, for an asset on several chains such as USDC; the shop\'s configured chain, else the chain that has the asset, when absent'),
      productId: z.string().optional().describe('from shop_search_products; the shop\'s cheap test article when absent'),
      quantity: z.number().int().min(1).max(100).default(1),
    },
  }, async ({ target, asset, chain, productId, quantity }) => {
    const { entry, page } = await session.placeOrder(target, asset, { productId, quantity, chain });
    return text({ orderId: entry.key, reference: entry.order.reference, paymentPage: page });
  });

  server.registerTool('shop_pay_order', {
    title: 'Pay an order',
    description: `Reads the amount, account and identifier off the order's payment page and pays exactly that from the chain treasury (testnet). Refuses amounts above ${maxPayment} and payments beyond LD_E2E_RUN_BUDGET. Returns the transaction hash and explorer link.`,
    inputSchema: {
      orderId: z.string(),
      asset: orderAsset.optional().describe('send another asset than quoted to provoke the wrong-asset case'),
      // No default: a default here would override the chain the order was placed on.
      chain: chainEnum.optional().describe('the chain to pay on; the chain the order was placed on when absent'),
    },
  }, async ({ orderId, asset, chain }) => {
    knownOrder(orderId);
    const { paid, to, identifier, asset: _sent, ...result } = await session.payOrder(orderId, { asset, chain });
    if (!result.validated) throw new Error(result.unconfirmed ? `${describeUnvalidated(result)} (${result.explorer}); shop_wait_for and shop_order_evidence say what arrived.` : `payment failed on the ledger: ${result.result} (tx ${result.hash}, ${result.explorer}). Check the treasury balance with wallet_status.`);
    return text({ paid, to, identifier, ...result });
  });

  server.registerTool('shop_order_status', {
    title: 'Order status',
    description: 'The payment-status payload of the shop for an order placed in this session: state, amounts, seconds left, redirect once closed.',
    inputSchema: { orderId: z.string() },
  }, async ({ orderId }) => {
    knownOrder(orderId);
    return text(await session.status(orderId));
  });

  server.registerTool('shop_wait_for', {
    title: 'Wait for a state',
    description: 'Polls the status endpoint every 8 s until the order reaches the state (or a redirect appears). Bounded to 50 s so it fits a client timeout; call again if it reports no state yet.',
    inputSchema: {
      orderId: z.string(),
      state: z.enum(['waiting', 'partial', 'wrong_asset', 'settled', 'expired', 'redirect']),
      timeoutSeconds: z.number().int().min(8).max(50).default(50),
    },
  }, async ({ orderId, state, timeoutSeconds }) => {
    knownOrder(orderId);
    const deadline = Date.now() + timeoutSeconds * 1000;
    const seen: string[] = [];
    while (Date.now() < deadline) {
      const status = await session.status(orderId);
      if (seen[seen.length - 1] !== status.state) seen.push(status.state);
      if (status.state === state || (state === 'redirect' && status.redirect !== undefined) || status.redirect !== undefined) {
        return text({ reached: status.state, redirect: status.redirect ?? null, seen, status });
      }
      await new Promise((resolve) => setTimeout(resolve, 8000));
    }
    return text({ reached: null, seen, note: `timed out after ${timeoutSeconds} s` });
  });

  server.registerTool('shop_order_evidence', {
    title: 'Order evidence',
    description: 'What the platform recorded for an order: state name, payment records, stored payment intent (hash, amount paid).',
    inputSchema: { orderId: z.string() },
  }, async ({ orderId }) => {
    const { target } = knownOrder(orderId);
    if (!hasPlatformState(session.driver(target))) return text({ note: `${target} exposes no platform state` });
    return text((await session.platformState(orderId))?.raw);
  });

  // --- wallets ------------------------------------------------------------

  server.registerTool('wallet_status', {
    title: 'Wallet status',
    description: 'Native and token balances of the chain treasury, or of any address, and what this server has paid since it started (against LD_E2E_RUN_BUDGET).',
    inputSchema: { chain: chainSchema, address: z.string().optional() },
  }, async ({ chain, address }) => withLedger(chain, async (ledger) => {
    const target = address ?? ledger.addressOf(requireSeed(treasurySeedVariable(ledger.chain)));
    return text({ ...(await ledger.balances(target)), spending: spendGuard().summary() });
  }));

  server.registerTool('wallet_fresh', {
    title: 'Fresh account',
    description: 'A new funded testnet account, e.g. a receiving account for a shop. Returns the address only; the seed stays inside the server.',
    inputSchema: { chain: chainSchema, trustlines: z.boolean().default(true) },
  }, async ({ chain, trustlines }) => withLedger(chain, async (ledger) => {
    const created = await ledger.createFresh({ trustlines });
    freshSeeds.set(created.address, created.seed);
    return text({ chain, address: created.address, trustlines: created.trustlines });
  }));

  server.registerTool('wallet_fund', {
    title: 'Faucet top-up',
    description: 'Asks the chain faucet (XRPL faucet, Stellar Friendbot, Xahau faucet, where a repeated request waits minutes) to fund an account.',
    inputSchema: { chain: chainSchema, address: z.string() },
  }, async ({ chain, address }) => withLedger(chain, async (ledger) => text(await ledger.fund(address))));

  server.registerTool('wallet_authorize', {
    title: 'Ask the paying wallet\'s owner',
    description: 'Interledger: asks the owner of the paying wallet, once per server start, to let the agent pay up to a limit (LD_E2E_INTERLEDGER_GRANT_LIMIT), and says whether they have approved and where they decide. Nothing is paid before they approve; afterwards every order is paid without them. Other chains need nothing: the treasury pays.',
    inputSchema: { chain: chainSchema },
  }, async ({ chain }) => withLedger(chain, async (ledger) => {
    if (!ledger.authorization) return text({ chain, approved: true, note: 'nothing to approve on this chain' });
    return text({ chain, ...(await ledger.authorization(requireSeed(treasurySeedVariable(ledger.chain)))) });
  }));

  server.registerTool('pay', {
    title: 'Send a payment',
    description: `One payment from the chain treasury: exact amount, receiving account, identifier (destination tag or memo id), asset. For the catalogue's deliberate wrong payments; shop_pay_order is the safe path. Refuses amounts above ${maxPayment} and payments beyond LD_E2E_RUN_BUDGET.`,
    inputSchema: {
      chain: chainSchema,
      to: z.string(),
      amount: z.string().describe('decimal string, exactly as displayed'),
      identifier: z.string().optional(),
      asset: z.string().optional().describe('the chain\'s native asset when absent'),
    },
  }, async ({ chain, to, amount, identifier, asset }) => {
    return withLedger(chain, async (ledger) => {
      const seed = requireSeed(treasurySeedVariable(ledger.chain));
      await approvedOrRefuse(ledger, seed);
      const result = await ledger.pay({ seed, to, identifier, amount, asset: asset ?? ledger.nativeAsset });
      if (!result.validated) throw new Error(result.unconfirmed ? `${describeUnvalidated(result)} (${result.explorer})` : `payment failed on the ledger: ${result.result} (tx ${result.hash}, ${result.explorer})`);
      return text(result);
    });
  });

  // --- the catalogue --------------------------------------------------------

  server.registerTool('list_cases', {
    title: 'List cases',
    description: 'The case catalogue, payment status (PS) and refunds (RF), with what each case proves.',
    inputSchema: {},
  }, async () => text(CASES));

  server.registerTool('run_cases', {
    title: 'Run cases',
    description: 'Starts catalogue cases against a shop on the testnet (fresh receiving account, JSON report) as a background job and returns its id at once — a run takes minutes. Poll it with job_status. Every run is charged to this server\'s one budget (LD_E2E_RUN_BUDGET, since the server started), refund cases included: LD_E2E_REFUND_RUN_BUDGET is for `ld-e2e run`.',
    inputSchema: {
      target: targetSchema,
      cases: z.string().default('automated').describe('comma-separated IDs, or a set of the payment cases: "automated" (every runner but the nightly-only cases), "testnet" (every runner but the long waits: automated plus PS-04), "nightly" (every runner); "refund" (the refund cases); or "all" (the catalogue)'),
      chain: chainSchema,
      report: z.string().default('out/report.json'),
    },
  }, async ({ target, cases, chain, report }) => {
    const ids = resolveCaseIds(cases);
    for (const id of ids) if (!findCase(id)) throw new Error(`no such case ${id}`);
    const jobId = `run-${Date.now().toString(36)}`;
    const job: { status: 'running' | 'done' | 'failed'; startedAt: string; log: string[]; result?: unknown; error?: string } = { status: 'running', startedAt: new Date().toISOString(), log: [] };
    jobs.set(jobId, job);
    void runCases({
      driver: session.driver(target),
      // ledgerFor(), not ledgerForRun(): this server has one guard from its start, for every tool and every run.
      ledger: ledgerFor(chain),
      baseUrl: session.shop(target).baseUrl,
      caseIds: ids,
      timeoutMs: 240_000,
      version: HARNESS_VERSION,
      log: (line) => job.log.push(redact(line)),
    }).then(async (result) => {
      await writeReport(result, report);
      job.result = { report, checklist: markdown(result), spending: result.spending };
      job.status = 'done';
    }).catch((error: unknown) => {
      job.error = redact(error instanceof Error ? error.message : String(error));
      job.status = 'failed';
    });
    return text({ jobId, cases: ids, note: 'running in the background; poll job_status' });
  });

  server.registerTool('shop_record_purchase', {
    title: 'Record a purchase',
    description: 'Films a real testnet purchase in a headless browser (MP4, stills, recording.json with the transaction hash and when each moment happens) as a background job, like run_cases — a recording takes one to three minutes. Poll it with job_status. Needs Chrome (CHROME) and ffmpeg on this machine; with start "shop" also the plugin\'s dev/try/browser/walk.mjs.',
    inputSchema: {
      target: targetSchema,
      try: z.boolean().default(false).describe("the plugin's try stack (dev/try) instead of the dev shop"),
      asset: z.enum(RECORD_ASSETS).default(RECORD_DEFAULTS.asset),
      start: z.enum(RECORD_STARTS).default(RECORD_DEFAULTS.start).describe('payment: from the payment page on; shop: the whole purchase from the home page'),
      size: z.string().default(RECORD_DEFAULTS.size).describe('WIDTHxHEIGHT, e.g. 1280x720 or 1080x1080'),
      colorScheme: z.enum(RECORD_COLOR_SCHEMES).default(RECORD_DEFAULTS.colorScheme).describe('prefers-color-scheme the pages see; never the system\'s'),
      chain: chainSchema,
      out: z.string().optional().describe('output folder; default out/recordings/<target>-<asset>-<start>-<size>-<scheme>-<timestamp>'),
      composeDir: z.string().optional().describe("the shop's compose folder (the plugin's dev/try for a try stack); default: the running container's"),
    },
  }, async ({ target, try: useTry, asset, start, size, colorScheme, chain, out, composeDir }) => {
    const payOn = recordChain(asset, chain);
    assertTryChain(useTry, payOn);
    const videoSize = parseSize(size);
    const { driver, baseUrl } = createDriver(target, { try: useTry, composeDir });
    const outDir = out ?? defaultOutDir(target, asset, start, videoSize, new Date(), undefined, colorScheme);
    const jobId = `record-${Date.now().toString(36)}`;
    const job: { status: 'running' | 'done' | 'failed'; startedAt: string; log: string[]; result?: unknown; error?: string } = { status: 'running', startedAt: new Date().toISOString(), log: [] };
    jobs.set(jobId, job);
    void import('./record/record.js').then(({ recordPurchase }) => recordPurchase({
      target, driver, baseUrl, try: useTry, chain: payOn, asset, start, colorScheme, size: videoSize, outDir,
      harnessVersion: HARNESS_VERSION,
      composeDir,
      container: useTry ? TRY_PRESETS[target].container : process.env.LD_E2E_SHOPWARE_CONTAINER,
      log: (line) => job.log.push(redact(line)),
    })).then((result) => {
      job.result = { outDir: result.outDir, manifest: result.manifest };
      job.status = 'done';
    }).catch((error: unknown) => {
      job.error = redact(error instanceof Error ? error.message : String(error));
      job.status = 'failed';
    });
    return text({ jobId, outDir, note: 'recording in the background; poll job_status' });
  });

  server.registerTool('job_status', {
    title: 'Job status',
    description: 'Progress of a background run: status, the log so far, and the checklist once done.',
    inputSchema: { jobId: z.string() },
  }, async ({ jobId }) => {
    const job = jobs.get(jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    return text(job);
  });

  server.registerTool('report_pr', {
    title: 'Write results into a pull request',
    description: 'Ticks the cases in the PR\'s "Manual end-to-end tests" section from a JSON report, with hashes; runs as the gh user.',
    inputSchema: { repo: z.string(), pr: z.number().int(), report: z.string().default('out/report.json'), dryRun: z.boolean().default(false) },
  }, async ({ repo, pr, report, dryRun }) => {
    const data = JSON.parse(await readFile(report, 'utf8'));
    const merged = mergeIntoBody(await readPrBody(repo, pr), data);
    if (!dryRun) await writePrBody(repo, pr, merged.body);
    return text({ dryRun, replaced: merged.replaced, added: merged.missing, body: dryRun ? merged.body : undefined });
  });

  void isChain;
  return server;
}

export async function serveStdio(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
