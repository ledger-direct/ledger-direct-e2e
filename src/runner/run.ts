import { appliesOn, appliesTo, CASES, findCase, groupOf } from '../cases/catalogue.js';
import type { Ledger, WithdrawnAsset } from '../chains/chain.js';
import { warn } from '../chains/xrpl/reset.js';
import { isAccountOf, ledgerFor, treasurySeedVariable } from '../chains/index.js';
import { spendGuard, useRefundBudget } from '../chains/spend.js';
import { requireSeed } from '../config.js';
import type { Driver, ShopConfig } from '../drivers/driver.js';
import type { CaseResult, Report } from '../report/report.js';
import { RUNNERS } from './cases.js';
import { CaseContext, CaseSkipped, RunAborted } from './context.js';
import { DEFAULT_QUOTE_EXPIRY_SECONDS, defaultShopAccount, shopAccountVariables } from './defaults.js';

export interface RunOptions {
  driver: Driver;
  ledger: Ledger;
  baseUrl: string;
  caseIds: string[];
  /** Reuse this receiving account instead of creating a fresh one (manual debugging only). */
  receivingAccount?: string;
  /**
   * Leave the run's throwaway account configured in the shop afterwards. By default the
   * shop is put back on its own account (defaultShopAccount) when one is known, so a dev
   * shop is ready for a manual test the moment the run ends.
   */
  keepAccount?: boolean;
  /** The account to put back after the run instead of the dev shop's own (a try shop's, read from its log). */
  restoreAccount?: string;
  timeoutMs: number;
  version: string;
  log: (line: string) => void;
}

/**
 * The ledger for a run that is a process of its own (`ld-e2e run`): made under the refund
 * budget when the selection has a refund case, under the run's budget otherwise.
 *
 * Choosing the budget and making the ledger are one step on purpose. The guard is fixed
 * with the first ledger a process makes, and every ledger keeps the guard it was made with:
 * a budget chosen afterwards would leave earlier ledgers on the other one. So a process
 * that already has a guard is refused a refund budget (useRefundBudget()), whether or not
 * anything was booked.
 *
 * Not for a process that outlives a run. The MCP server has one guard from its start, for
 * every tool and every run: its `run_cases` makes its ledger with ledgerFor() and stays
 * under the server's budget, refund cases included.
 */
export function ledgerForRun(chain: string, caseIds: readonly string[]): Ledger {
  if (caseIds.some((id) => groupOf(id) === 'RF')) useRefundBudget();
  return ledgerFor(chain);
}

export async function runCases(options: RunOptions): Promise<Report> {
  const ledger = options.ledger;
  const startedAt = new Date().toISOString();

  /** Issued assets this run does without, shortly after a testnet reset; set by the preflight below. */
  let withdrawn: WithdrawnAsset[] = [];

  /**
   * The skip result for a case that is not this platform's or this chain's, null for one that is
   * (or an unknown id). Without `issued` the issued assets are not looked at: that needs the
   * network (withdrawMissingIssuers), everything else does not.
   */
  const notApplicable = (id: string, { issued: checkIssued = true }: { issued?: boolean } = {}): CaseResult | null => {
    const spec = findCase(id);
    if (!spec) return null;
    const skip = (reason: string): CaseResult => ({ id, title: spec.title, target: options.driver.name, outcome: 'skip', reason, startedAt: new Date().toISOString(), durationMs: 0, states: [], evidence: [] });
    if (!appliesTo(spec, options.driver.name)) return skip(`not a case for ${options.driver.name} (${spec.targets?.join(', ') ?? ''} only)`);
    if (!appliesOn(spec, ledger.chain)) return skip(`not a case for ${ledger.chain} (${spec.chains?.join(', ') ?? ''} only)`);
    const issued = ledger.assets().filter((a) => !a.native).length;
    if (checkIssued && spec.needsIssuedAssets !== undefined && issued < spec.needsIssuedAssets) {
      const why = withdrawn.length > 0 ? ` (withdrawn after a testnet reset: ${withdrawn.map((a) => a.code).join(', ')})` : '';
      return skip(`needs ${spec.needsIssuedAssets} issued assets on ${ledger.chain}, which has ${issued}${why}`);
    }
    // Known before any account is made: who names the receiving account does not hand over its key.
    if (spec.needsMerchant && (options.receivingAccount !== undefined || ledger.makesAccounts === false)) {
      return skip(`needs the key of the shop's receiving account, which pays the refund: run without --receiving-account${ledger.makesAccounts === false ? ` (${ledger.chain} has no throwaway accounts)` : ''}`);
    }
    const driverMissing = (spec.needsDriver ?? []).filter((m) => typeof options.driver[m] !== 'function');
    if (driverMissing.length > 0) {
      return skip(groupOf(id) === 'RF'
        ? `the ${options.driver.name} driver has no ${driverMissing.join(', ')} yet (refunds are not automated for this plugin)`
        : `the ${options.driver.name} driver cannot read ${driverMissing.join(', ')} yet (the plugin does not check the receiving account)`);
    }
    const ledgerMissing = (spec.needsLedger ?? []).filter((m) => typeof ledger[m] !== 'function');
    if (ledgerMissing.length > 0) return skip(`${ledger.chain} has no ${ledgerMissing.join(', ')}`);
    return null;
  };

  /**
   * Nothing of the selection is to run: no seed, no account, no configure — the shop is left
   * exactly as it is, and the report says why each case did not run. Null when something runs;
   * an empty selection still goes through the setup below (a run that only puts the shop back).
   */
  const allSkipped = (results: (CaseResult | null)[]): Report | null => {
    if (results.length === 0 || results.some((r) => r === null)) return null;
    for (const r of results as CaseResult[]) options.log(`${r.id} ${r.title}: skipped, ${r.reason}`);
    return { ...(withdrawn.length > 0 ? { withdrawn } : {}), tool: 'ld-e2e', version: options.version, target: options.driver.name, chain: ledger.chain, baseUrl: options.baseUrl, receivingAccount: options.receivingAccount ?? '', network: 'testnet', startedAt, results: results as CaseResult[], spending: spendGuard().summary() };
  };

  // Not this platform's, not this chain's: decided without the network, as before the reset check.
  const offPlatform = allSkipped(options.caseIds.map((id) => notApplicable(id, { issued: false })));
  if (offPlatform) return offPlatform;

  let payerSeed = '';

  // The run's own throwaway account, once created: swept back to the treasury at the end.
  let runSeed: string | undefined;
  let swept = false;
  /**
   * Everything the throwaway account holds goes back to the treasury: the faucet's
   * 100 XRP and every payment the shop received. Not when the account stays configured
   * in the shop (--keep-account), and never at the cost of the run: a failed sweep is
   * logged, the report stands.
   */
  const sweepBack = async (report?: Report): Promise<void> => {
    swept = true;
    if (!runSeed || options.keepAccount || !ledger.sweep) return;
    try {
      const back = await ledger.sweep(runSeed, ledger.addressOf(payerSeed));
      const tokens = Object.entries(back.tokens).map(([code, amount]) => `, ${amount} ${code}`).join('');
      options.log(`returned to the treasury: ${back.native} ${ledger.nativeAsset}${tokens}`);
      for (const failure of back.failed) options.log(`returning the run account's funds to the treasury, in part failed: ${failure}`);
      if (report) report.returned = { native: back.native, tokens: back.tokens };
    } catch (error) {
      options.log(`returning the run account's funds to the treasury failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // From the first request on, the ledger is closed on every way out (finally below).
  try {
    // Shortly after a testnet reset the issuers of the stablecoins may not be back yet: the run
    // does without those assets and says so, rather than failing on what no plugin can fix.
    withdrawn = (await ledger.withdrawMissingIssuers?.()) ?? [];
    for (const asset of withdrawn) warn(asset.reason, (text) => options.log(text.replace(/\n$/, '')));
    const nothingToRun = allSkipped(options.caseIds.map((id) => notApplicable(id)));
    if (nothingToRun) return nothingToRun;

    payerSeed = requireSeed(treasurySeedVariable(ledger.chain));
    let receivingAccount = options.receivingAccount;
    if (!receivingAccount && ledger.makesAccounts === false) {
      // No account to make: the merchant's wallet gives the address out. The run uses the shop's own.
      receivingAccount = defaultShopAccount(options.driver.name, ledger.chain);
      if (!receivingAccount) {
        throw new Error(`${ledger.chain} has no throwaway accounts: name the shop's own with --receiving-account or ${shopAccountVariables(options.driver.name, ledger.chain).join(' / ')}`);
      }
      options.log(`receiving account for this run (${ledger.chain}): the shop's own, ${receivingAccount}`);
    }
    if (receivingAccount && !isAccountOf(ledger.chain, receivingAccount)) {
      throw new Error(`${receivingAccount} is not a ${ledger.chain} account`);
    }
    // Before any order: a quote runs out while the payer still waits for its owner's word.
    if (options.caseIds.some((id) => findCase(id)?.pays && notApplicable(id) === null)) await ledger.authorize?.(payerSeed, options.log);
    if (!receivingAccount) {
      // A fresh receiving account per run — two runs must never share an identifier space —
      // with trust lines to the issued assets, so the stablecoin cases can receive.
      const fresh = await ledger.createFresh({ trustlines: true });
      runSeed = fresh.seed;
      receivingAccount = fresh.address;
      options.log(`receiving account for this run (${ledger.chain}): ${receivingAccount}`);
    }
    const shop: ShopConfig = { chain: ledger.chain, destinationAccount: receivingAccount, network: 'testnet', assets: ledger.assets().map((a) => a.code), quoteExpirySeconds: DEFAULT_QUOTE_EXPIRY_SECONDS };
    await options.driver.configure(shop);
    const restoreTo = options.keepAccount ? undefined : (options.restoreAccount ?? defaultShopAccount(options.driver.name, ledger.chain));

    const results: CaseResult[] = [];
    // Set when a case left the shop in a state no further case may run on (RunAborted).
    let abortedBecause: string | undefined;
    for (const id of options.caseIds) {
      const spec = findCase(id);
      if (abortedBecause !== undefined) {
        results.push({ id, title: spec?.title ?? '?', target: options.driver.name, outcome: 'skip', reason: `not run: ${abortedBecause}`, startedAt: new Date().toISOString(), durationMs: 0, states: [], evidence: [] });
        options.log(`${id}: not run, ${abortedBecause}`);
        continue;
      }
      const runner = RUNNERS[id.toUpperCase()];
      const caseStart = Date.now();
      // The run's own account is the shop's receiving account: its key is the merchant's.
      const ctx = new CaseContext(options.driver, ledger, payerSeed, options.timeoutMs, (line) => options.log(`  ${id}: ${line}`), shop, runSeed);
      if (!spec || !runner) {
        results.push({ id, title: spec?.title ?? '?', target: options.driver.name, outcome: 'skip', reason: 'not automated yet', startedAt: new Date().toISOString(), durationMs: 0, states: [], evidence: [] });
        continue;
      }
      const skip = notApplicable(id);
      if (skip) {
        results.push(skip);
        options.log(`${id} ${spec.title}: skipped, ${skip.reason}`);
        continue;
      }
      options.log(`${id} ${spec.title}`);
      try {
        await runner(ctx);
        results.push({ id, title: spec.title, target: options.driver.name, outcome: 'pass', startedAt: new Date(caseStart).toISOString(), durationMs: Date.now() - caseStart, states: ctx.states, evidence: ctx.evidence });
        options.log(`  ${id}: pass`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (error instanceof CaseSkipped) {
          results.push({ id, title: spec.title, target: options.driver.name, outcome: 'skip', reason, startedAt: new Date(caseStart).toISOString(), durationMs: Date.now() - caseStart, states: ctx.states, evidence: ctx.evidence });
          options.log(`  ${id}: skipped, ${reason}`);
          continue;
        }
        results.push({ id, title: spec.title, target: options.driver.name, outcome: 'fail', reason, startedAt: new Date(caseStart).toISOString(), durationMs: Date.now() - caseStart, states: ctx.states, evidence: ctx.evidence });
        options.log(`  ${id}: FAIL ${reason}`);
        if (error instanceof RunAborted) abortedBecause = reason;
      }
    }

    const report: Report = { ...(withdrawn.length > 0 ? { withdrawn } : {}), tool: 'ld-e2e', version: options.version, target: options.driver.name, chain: ledger.chain, baseUrl: options.baseUrl, receivingAccount, network: 'testnet', startedAt, results, spending: spendGuard().summary() };

    // The evidence is complete at this point; putting the shop back is housekeeping and
    // must not lose it. An account of the wrong form is not written at all; a refused or
    // half-done restore (the account may already be written when a later step fails) is
    // reported without claiming which account the shop ended up with.
    if (restoreTo && restoreTo !== receivingAccount) {
      if (!isAccountOf(ledger.chain, restoreTo)) {
        options.log(`receiving account NOT restored: ${restoreTo} is not a ${ledger.chain} account (check ${shopAccountVariables(options.driver.name, ledger.chain).join(' / ')}); the run's account ${receivingAccount} stays configured`);
      } else {
        try {
          await options.driver.configure({ ...shop, destinationAccount: restoreTo });
          options.log(`receiving account restored to the shop's own: ${restoreTo}`);
        } catch (error) {
          options.log(`receiving account restore to ${restoreTo} failed: ${error instanceof Error ? error.message : String(error)}; the shop may be on either account now — check it, or run \`ld-e2e shop reset --target ${options.driver.name}${ledger.chain === 'XRPL' ? '' : ` --chain ${ledger.chain}`}\``);
        }
      }
    }

    // After the restore: the shop no longer points at the throwaway account.
    await sweepBack(report);
    return report;
  } finally {
    // A run that broke off before its report (configure failed, say) still gives the money back.
    if (!swept) await sweepBack();
    await ledger.close();
  }
}

/**
 * The four named sets, besides a comma-separated list of ids:
 * - `automated`: every case with a runner that is not nightly-only — what a
 *   developer runs against a dev shop, in minutes;
 * - `testnet`: every case with a runner but the long waits — `automated` plus
 *   PS-04, for runs on the public testnet that should stay short (a version tag);
 * - `nightly`: every case with a runner, the nightly-only ones included (PS-04
 *   needs the public testnet's issuers, PS-10 waits 35 minutes);
 * - `refund`: every refund case (RF) with a runner. A set of its own: each case pays twice,
 *   the customer and then the merchant, the run needs the key of the receiving account, and
 *   it has a budget of its own (chains/spend.ts);
 * - `all`: the whole catalogue, cases without a runner recorded as skipped.
 *
 * `automated`, `testnet` and `nightly` are the payment cases (PS) and stay what they were:
 * the plugins' pipelines run them under a budget sized for one payment per case.
 */
export function resolveCaseIds(spec: string): string[] {
  const payment = Object.keys(RUNNERS).filter((id) => groupOf(id) === 'PS');
  if (spec === 'all') return CASES.map((c) => c.id);
  if (spec === 'nightly') return payment;
  if (spec === 'automated') return payment.filter((id) => !findCase(id)?.nightlyOnly);
  if (spec === 'testnet') return payment.filter((id) => !findCase(id)?.longWait);
  if (spec === 'refund') return Object.keys(RUNNERS).filter((id) => groupOf(id) === 'RF');
  return spec.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
}
