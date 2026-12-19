import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Target } from './factory.js';

const run = promisify(execFile);

/**
 * The try stacks (`dev/try` in each plugin repository): a complete shop per platform on the
 * testnet, started with `docker compose up -d --wait`. Their ports, compose project names and demo
 * logins are fixed and public (each plugin's README and `dev/try/compose.yaml`), so `--try` can
 * reach one without any per-shop settings. The compose project name replaces the compose folder:
 * `docker compose -p <project> exec` works from anywhere while the stack runs.
 */
export interface TryPreset {
  baseUrl: string;
  composeProject: string;
  /** The shop's container (Shopware's driver runs its console in it). */
  container: string;
  /** The shop's compose service; its log names the shop's own receiving account. */
  service: string;
  accessKey?: string;
  adminUser?: string;
  adminPassword?: string;
  testProductNumber?: string;
}

const DEMO_ADMIN = { adminUser: 'demo', adminPassword: 'demo-ledgerdirect-1' };

export const TRY_PRESETS: Record<Target, TryPreset> = {
  magento: {
    baseUrl: 'http://localhost:8088',
    composeProject: 'ledger-direct-try-magento',
    container: 'ledger-direct-try-magento-phpfpm-1',
    service: 'phpfpm',
    ...DEMO_ADMIN,
  },
  prestashop: {
    baseUrl: 'http://localhost:8089',
    composeProject: 'ledger-direct-try-prestashop',
    container: 'ledger-direct-try-prestashop-prestashop-1',
    service: 'prestashop',
  },
  shopware: {
    baseUrl: 'http://localhost:8091',
    composeProject: 'ledger-direct-try-shopware',
    container: 'ledger-direct-try-shopware-shopware-1',
    service: 'shopware',
    accessKey: 'SWSCLEDGERDIRECTTRYSHOP000',
    testProductNumber: 'ledger-direct-demo',
    ...DEMO_ADMIN,
  },
  woocommerce: {
    baseUrl: 'http://localhost:8092',
    composeProject: 'ledger-direct-try-woocommerce',
    container: 'ledger-direct-try-woocommerce-wp-1',
    service: 'wp',
  },
};

/** The chains a try stack takes payments on: XRP, RLUSD and USDC on the XRP Ledger, XAH on Xahau. */
export const TRY_CHAINS = ['XRPL', 'XAHAU'] as const;
export type TryChain = (typeof TRY_CHAINS)[number];

export function isTryChain(chain: string): chain is TryChain {
  return (TRY_CHAINS as readonly string[]).includes(chain);
}

/**
 * The lines a try stack logs its receiving accounts in, per chain:
 * - XRPL: `[ledger-direct-try] receiving account: r…`, its own testnet wallet or LD_TESTNET_ACCOUNT;
 * - Xahau: `[ledger-direct-try] receiving account r… (…); …; XAH to the shop's Xahau testnet account r…`,
 *   which names a Xahau account only once the Xahau testnet answered on a start. A start without it
 *   leaves the Xahau settings as they were, so the last line that names one is still the shop's.
 */
const ACCOUNT_LINES: Record<TryChain, RegExp> = {
  XRPL: /\[ledger-direct-try\] receiving account: ([A-Za-z0-9]+)/g,
  XAHAU: /\[ledger-direct-try\] .*XAH to the shop's Xahau testnet account (r[A-Za-z0-9]+)/g,
};

/**
 * The receiving account a try shop set up on a chain, from the lines above. The last such line
 * wins, because a restart with another account logs a new one.
 */
export function tryAccountFromLog(log: string, chain: TryChain = 'XRPL'): string | undefined {
  const matches = [...log.matchAll(ACCOUNT_LINES[chain])];
  return matches.at(-1)?.[1];
}

/** Which try shop to read: the one the driver talks to, so a run never restores another stack's account. */
export interface TrySelection {
  composeDir?: string;
  /** WooCommerce: the compose files passed with -f, as the driver passes them. */
  composeFiles?: string[];
  container?: string;
}

/**
 * Where the selected try shop's log comes from: the stack addressed exactly as createDriver
 * addresses the driver, with the selectors that driver honours and no others, so the account can
 * never come from another stack than the one the run talks to.
 * - Shopware reaches one container (--container, else the preset's) and nothing through compose.
 * - Magento, PrestaShop, WooCommerce go through compose: the chosen folder, else the preset's
 *   project name; WooCommerce alone also takes --compose-files.
 */
export function tryLogSource(target: Target, selection: TrySelection = {}): { args: string[]; cwd?: string } {
  const preset = TRY_PRESETS[target];
  if (target === 'shopware') return { args: ['logs', selection.container ?? preset.container] };
  const files = target === 'woocommerce' ? (selection.composeFiles ?? []).flatMap((f) => ['-f', f]) : [];
  const project = selection.composeDir ? [] : ['-p', preset.composeProject];
  return { args: ['compose', ...files, ...project, 'logs', '--no-color', '--no-log-prefix', preset.service], cwd: selection.composeDir };
}

/** Reads the selected try shop's own receiving account on a chain from its log; undefined if it is not running or never logged one. */
export async function tryShopAccount(target: Target, selection: TrySelection = {}, chain: TryChain = 'XRPL'): Promise<string | undefined> {
  const { args, cwd } = tryLogSource(target, selection);
  try {
    const { stdout, stderr } = await run('docker', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
    return tryAccountFromLog(stdout + '\n' + stderr, chain);
  } catch {
    return undefined;
  }
}
