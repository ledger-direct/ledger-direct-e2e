import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { TESTNET_REGISTRY } from '../chains/stellar/assets.js';

/**
 * The core as the reference for the SEP-7 codes: its StablecoinRegistry for the issuers,
 * its PaymentUri for the shape of a LedgerDirect request. Read from a local checkout
 * (LD_E2E_CORE_DIR, else the usual place next to this repository); without one the checks
 * say "not checked" instead of passing.
 */
export function coreDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.LD_E2E_CORE_DIR?.trim() || join(homedir(), 'Documents', 'LedgerDirect', 'LedgerDirectCorePHP', 'ledger-direct-core-php');
}

/** The testnet issuers in the core's src/Stellar/StablecoinRegistry.php. */
export function parseRegistryTestnet(php: string): Record<string, string> {
  const out: Record<string, string> = {};
  const block = /self::([A-Z0-9]+)\s*=>\s*\[([^\]]*)\]/g;
  for (const match of php.matchAll(block)) {
    const testnet = /'testnet'\s*=>\s*'(G[A-Z2-7]{55})'/.exec(match[2]!);
    if (testnet) out[match[1]!] = testnet[1]!;
  }
  return out;
}

export interface RegistryCheck {
  status: 'matches' | 'differs' | 'not checked';
  detail: string;
}

export async function checkRegistry(dir = coreDir()): Promise<RegistryCheck> {
  const file = join(dir, 'src', 'Stellar', 'StablecoinRegistry.php');
  if (!existsSync(file)) return { status: 'not checked', detail: `no core checkout at ${dir}` };
  const core = parseRegistryTestnet(await readFile(file, 'utf8'));
  const differences = Object.values(TESTNET_REGISTRY)
    .filter((asset) => core[asset.code] !== asset.issuer)
    .map((asset) => `${asset.code}: harness ${asset.issuer}, core ${core[asset.code] ?? 'missing'}`);
  return differences.length === 0
    ? { status: 'matches', detail: "USDC and EURC testnet issuers equal the core's src/Stellar/StablecoinRegistry.php" }
    : { status: 'differs', detail: differences.join('; ') };
}

/**
 * The URI the core builds for a Stellar testnet intent, through `php` and the core's
 * autoloader. Null when there is no checkout with vendor/ or no php.
 */
export async function coreStellarUri(intent: { destination: string; memo: number; amount: string; asset?: { code: string; issuer: string } }, dir = coreDir()): Promise<string | null> {
  if (!existsSync(join(dir, 'vendor', 'autoload.php'))) return null;
  const data = {
    schema_version: 1,
    type: 'payment',
    chain: 'STELLAR',
    network: 'testnet',
    base_asset: intent.asset?.code ?? 'XLM',
    quote_currency: 'EUR',
    pairing: `${intent.asset?.code ?? 'XLM'}/EUR`,
    exchange_rate: 1.0,
    amount_requested: intent.asset ? { currency: intent.asset.code, value: intent.amount, issuer: intent.asset.issuer } : Number(intent.amount),
    destination_account: intent.destination,
    destination_tag: intent.memo,
  };
  const script = [
    `require ${JSON.stringify(join(dir, 'vendor', 'autoload.php'))};`,
    '$data = json_decode($argv[1], true);',
    '$intent = \\Hardcastle\\LedgerDirect\\Core\\Payment\\PaymentIntent::fromArray($data);',
    'echo \\Hardcastle\\LedgerDirect\\Core\\Stellar\\PaymentUri::forIntent($intent, $argv[2]);',
  ].join(' ');
  try {
    const { stdout } = await promisify(execFile)('php', ['-r', script, JSON.stringify(data), intent.amount], { timeout: 20_000 });
    return stdout.trim();
  } catch (error) {
    // No php on the PATH is a missing prerequisite; anything the core says is a result.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    const stderr = (error as { stderr?: string }).stderr ?? '';
    const stdout = (error as { stdout?: string }).stdout ?? '';
    throw new Error(`the core could not build the URI: ${(stderr || stdout || String(error)).trim()}`);
  }
}
