import { TESTNET_EXPLORER_ACCOUNT } from '../chains/stellar/assets.js';
import type { RequirementResult } from './accounts.js';
import type { Sep7Accounts, Sep7Code } from './codes.js';
import type { RegistryCheck } from './core.js';
import type { CounterCheck } from './verify.js';

/** `sep7-testcodes.json` and `SEP7-Testcodes.md`: the same data, for machines and for people. */
export interface Sep7Report {
  generatedAt: string;
  network: 'Stellar testnet';
  accounts: Sep7Accounts;
  registry: RegistryCheck;
  codes: Array<{
    id: string;
    title: string;
    content: string;
    expected: string;
    uri: string;
    destination: string;
    png?: string;
    checks: Array<{ ok: boolean; detail: string }>;
    counterCheck?: CounterCheck;
  }>;
  /** Codes not written because a check failed (T4 without the mainnet 404, for one). */
  withheld: Array<{ id: string; reason: string }>;
}

export function buildReport(input: {
  generatedAt: string;
  accounts: Sep7Accounts;
  registry: RegistryCheck;
  codes: Sep7Code[];
  checks: Map<string, RequirementResult[]>;
  pngs: Record<string, string>;
  counterChecks: CounterCheck[];
  withheld: Array<{ id: string; reason: string }>;
}): Sep7Report {
  return {
    generatedAt: input.generatedAt,
    network: 'Stellar testnet',
    accounts: input.accounts,
    registry: input.registry,
    codes: input.codes.map((code) => ({
      id: code.id,
      title: code.title,
      content: code.content,
      expected: code.expected,
      uri: code.uri,
      destination: code.request.destination,
      ...(input.pngs[code.id] ? { png: input.pngs[code.id] } : {}),
      checks: (input.checks.get(code.id) ?? []).map((c) => ({ ok: c.ok, detail: c.detail })),
      ...(input.counterChecks.find((c) => c.id === code.id) ? { counterCheck: input.counterChecks.find((c) => c.id === code.id)! } : {}),
    })),
    withheld: input.withheld,
  };
}

/** Text for one cell of a Markdown table. The backslash first, so that the one put before a `|` stays one. */
function cell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function reportMarkdown(report: Sep7Report): string {
  const account = (address: string) => `[\`${address}\`](${TESTNET_EXPLORER_ACCOUNT}${address})`;
  const lines = [
    '# SEP-7 test codes (Stellar testnet)',
    '',
    `Generated ${report.generatedAt} by \`ld-e2e --chain STELLAR sep7 codes\`. Valid until the next reset of the Stellar testnet;`,
    'after a reset, run the command again (same addresses, same codes).',
    '',
    '## Accounts',
    '',
    `- Merchant (destination of most codes): ${account(report.accounts.merchant)}`,
    `- Memo required (T3, T3b): ${account(report.accounts.memoRequired)}`,
    `- Issuer of LDTEST (T1b): ${account(report.accounts.testIssuer)}`,
    `- Core registry (USDC, EURC issuers): ${report.registry.status} — ${report.registry.detail}`,
    '',
    '## Codes',
    '',
    '| ID | Case | Content | Expected wallet behaviour | Destination | State checked | Counter-check |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const code of report.codes) {
    const checks = code.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.detail}`).join('<br>');
    const counter = code.counterCheck
      ? `${code.counterCheck.status}: ${code.counterCheck.detail}${code.counterCheck.explorer ? ` ([tx](${code.counterCheck.explorer}))` : ''}`
      : '—';
    lines.push(`| ${code.id} | ${cell(code.title)} | ${cell(code.content)} | ${cell(code.expected)} | ${account(code.destination)} | ${cell(checks)} | ${cell(counter)} |`);
  }
  lines.push('', '## URIs', '');
  for (const code of report.codes) lines.push(`- **${code.id}** \`${code.uri}\``);
  if (report.withheld.length > 0) {
    lines.push('', '## Not generated', '');
    for (const w of report.withheld) lines.push(`- **${w.id}**: ${w.reason}`);
  }
  return lines.join('\n') + '\n';
}
