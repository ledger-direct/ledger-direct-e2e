import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { accountsOf, checkRequirements, ensureAccounts, loadOrCreateKeys, type EnsureStep } from './accounts.js';
import { sep7Codes } from './codes.js';
import { checkRegistry } from './core.js';
import { renderPngs, writeSvgs } from './render.js';
import { buildReport, reportMarkdown, type Sep7Report } from './report.js';
import { counterCheck, treasuryKeys, type CounterCheck } from './verify.js';

export interface Sep7CodesOptions {
  outDir: string;
  walletFile: string;
  png: boolean;
  counterCheck: boolean;
}

export interface Sep7CodesResult {
  report: Sep7Report;
  created: string[];
  steps: EnsureStep[];
  outDir: string;
  overview?: string;
}

/**
 * `ld-e2e --chain STELLAR sep7 codes`: accounts in shape, every code's state checked on
 * Horizon, codes whose state does not hold withheld, PNGs, report; optionally the
 * counter-check payments from the treasury.
 */
export async function sep7CodesCommand(options: Sep7CodesOptions): Promise<Sep7CodesResult> {
  const registry = await checkRegistry();
  if (registry.status === 'differs') {
    throw new Error(`the harness's Stellar issuers differ from the core registry (${registry.detail}); only Alexander changes the registry, nothing generated`);
  }
  const { keys, created } = await loadOrCreateKeys(options.walletFile);
  const treasury = treasuryKeys();
  const steps = await ensureAccounts(keys, treasury);
  const accounts = accountsOf(keys);
  const all = sep7Codes(accounts);
  const checks = await checkRequirements(all);

  const withheld = all
    .filter((code) => checks.get(code.id)!.some((c) => !c.ok))
    .map((code) => ({ id: code.id, reason: checks.get(code.id)!.filter((c) => !c.ok).map((c) => c.detail).join('; ') }));
  const codes = all.filter((code) => !withheld.some((w) => w.id === code.id));

  await mkdir(options.outDir, { recursive: true });
  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const pngs: Record<string, string> = {};
  let overview: string | undefined;
  if (options.png) {
    const rendered = await renderPngs(codes, options.outDir, generatedAt.slice(0, 10), withheld);
    for (const [id, file] of Object.entries(rendered.cards)) pngs[id] = basename(file);
    overview = rendered.overview;
  }
  await writeSvgs(codes, join(options.outDir, 'svg'), withheld);

  const counterChecks: CounterCheck[] = [];
  if (options.counterCheck) {
    if (!treasury) throw new Error('LEDGERDIRECT_TESTNET_STELLAR_TREASURY_SEED is not set: the counter-check pays from the treasury');
    for (const code of codes.filter((c) => c.counterCheck)) {
      try {
        counterChecks.push(await counterCheck(code, treasury));
      } catch (error) {
        // Before anything was signed (account load, spend guard): this code failed, the others still run.
        counterChecks.push({ id: code.id, status: 'failed', detail: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  const report = buildReport({ generatedAt, accounts, registry, codes, checks, pngs, counterChecks, withheld });
  await writeFile(join(options.outDir, 'sep7-testcodes.json'), JSON.stringify(report, null, 2) + '\n');
  await writeFile(join(options.outDir, 'SEP7-Testcodes.md'), reportMarkdown(report));
  return { report, created, steps, outDir: options.outDir, ...(overview ? { overview } : {}) };
}

export function sep7Summary(result: Sep7CodesResult, walletFile: string): string {
  const { report } = result;
  const lines = [
    `merchant      ${report.accounts.merchant}`,
    `memo required ${report.accounts.memoRequired}`,
    `LDTEST issuer ${report.accounts.testIssuer}`,
    `core registry ${report.registry.status}`,
  ];
  if (result.created.length > 0) {
    lines.push(`new accounts  ${result.created.join(', ')} — seeds appended to ${walletFile}; load it again before the next run`);
  }
  for (const step of result.steps) lines.push(`set up        ${step.account}: ${step.action}${step.hash ? ` (${step.hash})` : ''}`);
  for (const code of report.codes) {
    const counter = code.counterCheck ? `  counter-check ${code.counterCheck.status}: ${code.counterCheck.detail}${code.counterCheck.hash ? ` ${code.counterCheck.hash}` : ''}` : '';
    lines.push(`${code.id.padEnd(4)} ${code.checks.every((c) => c.ok) ? 'ok' : 'FAILED'}  ${code.title}${counter}`);
  }
  for (const w of report.withheld) lines.push(`${w.id.padEnd(4)} WITHHELD  ${w.reason}`);
  lines.push(`out           ${result.outDir}${result.overview ? ` (overview ${result.overview})` : ''}`);
  return lines.join('\n');
}
