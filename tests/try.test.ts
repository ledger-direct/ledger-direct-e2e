import { describe, expect, it } from 'vitest';
import { createDriver } from '../src/drivers/factory.js';
import { isTryChain, TRY_CHAINS, TRY_PRESETS, tryAccountFromLog, tryLogSource } from '../src/drivers/try.js';
import { isolateEnv } from './env.js';

/** The options a driver was built with; every driver keeps them in `options`. */
const optionsOf = (driver: unknown): Record<string, unknown> => (driver as { options: Record<string, unknown> }).options;

describe('--try preset', () => {
  isolateEnv([
    'LD_E2E_SHOPWARE_BASE_URL', 'LD_E2E_SHOPWARE_ACCESS_KEY', 'LD_E2E_SHOPWARE_CONTAINER', 'LD_E2E_SHOPWARE_ADMIN_USER', 'LD_E2E_SHOPWARE_ADMIN_PASSWORD', 'LD_E2E_SHOPWARE_TEST_PRODUCT',
    'LD_E2E_MAGENTO_BASE_URL', 'LD_E2E_MAGENTO_COMPOSE_DIR', 'LD_E2E_MAGENTO_ADMIN_USER', 'LD_E2E_MAGENTO_ADMIN_PASSWORD',
    'LD_E2E_PRESTASHOP_COMPOSE_DIR', 'LD_E2E_WOOCOMMERCE_COMPOSE_DIR',
  ]);

  it('reaches every try shop by its port and compose project', () => {
    for (const target of ['magento', 'prestashop', 'woocommerce'] as const) {
      const { driver, baseUrl } = createDriver(target, { try: true });
      expect(baseUrl).toBe(TRY_PRESETS[target].baseUrl);
      expect(optionsOf(driver).composeProject).toBe(TRY_PRESETS[target].composeProject);
    }
  });

  it('gives Shopware its access key, container, demo login and test article', () => {
    const { driver, baseUrl } = createDriver('shopware', { try: true });
    expect(baseUrl).toBe('http://localhost:8091');
    expect(optionsOf(driver)).toMatchObject({
      accessKey: 'SWSCLEDGERDIRECTTRYSHOP000', container: 'ledger-direct-try-shopware-shopware-1',
      adminUser: 'demo', adminPassword: 'demo-ledgerdirect-1', testProductNumber: 'ledger-direct-demo',
    });
  });

  it('gives Magento the demo login', () => {
    expect(optionsOf(createDriver('magento', { try: true }).driver)).toMatchObject({ adminUser: 'demo', adminPassword: 'demo-ledgerdirect-1' });
  });

  it("ignores the dev shop's variables, which would otherwise reach the dev shop", () => {
    process.env.LD_E2E_SHOPWARE_BASE_URL = 'http://localhost';
    process.env.LD_E2E_SHOPWARE_ACCESS_KEY = 'SWSCDEVSHOP';
    process.env.LD_E2E_MAGENTO_ADMIN_USER = 'john.smith';
    process.env.LD_E2E_MAGENTO_COMPOSE_DIR = '/somewhere/dev-magento';
    const shopware = createDriver('shopware', { try: true });
    expect(shopware.baseUrl).toBe('http://localhost:8091');
    expect(optionsOf(shopware.driver).accessKey).toBe('SWSCLEDGERDIRECTTRYSHOP000');
    const magento = optionsOf(createDriver('magento', { try: true }).driver);
    expect(magento.adminUser).toBe('demo');
    expect(magento.composeDir).toBe('.');
    expect(magento.composeProject).toBe('ledger-direct-try-magento');
  });

  it('lets command-line options win, e.g. another port', () => {
    const { baseUrl, driver } = createDriver('shopware', { try: true, baseUrl: 'http://localhost:8093', container: 'other' });
    expect(baseUrl).toBe('http://localhost:8093');
    expect(optionsOf(driver).container).toBe('other');
  });

  it('uses an explicit compose folder instead of the project name', () => {
    const options = optionsOf(createDriver('prestashop', { try: true, composeDir: '/x/dev/try' }).driver);
    expect(options.composeDir).toBe('/x/dev/try');
    expect(options.composeProject).toBeUndefined();
  });

  it('changes nothing without --try', () => {
    process.env.LD_E2E_SHOPWARE_ACCESS_KEY = 'SWSCDEVSHOP';
    const { driver, baseUrl } = createDriver('shopware', {});
    expect(baseUrl).toBe('http://localhost');
    expect(optionsOf(driver).accessKey).toBe('SWSCDEVSHOP');
    expect(optionsOf(createDriver('magento', {}).driver).composeProject).toBeUndefined();
  });
});

describe('tryAccountFromLog', () => {
  it('reads the account a try stack logs on start', () => {
    expect(tryAccountFromLog('boot\n[ledger-direct-try] receiving account: rK5jKjTdrvCvhfRUfG9GYXB214bYKqxc9c\nready')).toBe('rK5jKjTdrvCvhfRUfG9GYXB214bYKqxc9c');
  });

  it('takes the last start, e.g. after a restart with LD_TESTNET_ACCOUNT', () => {
    const log = '[ledger-direct-try] receiving account: rFirst\n...\n[ledger-direct-try] receiving account: rSecond\n';
    expect(tryAccountFromLog(log)).toBe('rSecond');
  });

  it('is undefined for a log without that line', () => {
    expect(tryAccountFromLog('Starting Apache\n')).toBeUndefined();
  });

  // What a try stack logs on a start where the Xahau testnet answered (install.php or setup.php),
  // then the entrypoint's last line.
  const start = (xrpl: string, xahau?: string): string =>
    `[ledger-direct-try] receiving account ${xrpl} (the shop's own testnet wallet); XRP, RLUSD and USDC` +
    (xahau ? `; XAH to the shop's Xahau testnet account ${xahau}` : '') +
    `\n[ledger-direct-try] ready in 12 s\n[ledger-direct-try] receiving account: ${xrpl}\n`;

  it('reads the Xahau account from the set-up line, and the XRPL account from its own line', () => {
    const log = start('rXrplAccount1', 'rXahauAccount1');
    expect(tryAccountFromLog(log, 'XAHAU')).toBe('rXahauAccount1');
    expect(tryAccountFromLog(log, 'XRPL')).toBe('rXrplAccount1');
    expect(tryAccountFromLog(log)).toBe('rXrplAccount1');
  });

  it('keeps the last Xahau account named when a later start did without one', () => {
    // A start on which the Xahau testnet did not answer leaves the Xahau settings as they were.
    const log = start('rXrplAccount1', 'rXahauAccount1') + start('rXrplAccount2', 'rXahauAccount2') + start('rXrplAccount3');
    expect(tryAccountFromLog(log, 'XAHAU')).toBe('rXahauAccount2');
    expect(tryAccountFromLog(log, 'XRPL')).toBe('rXrplAccount3');
  });

  it('is undefined on Xahau for a stack that never named a Xahau account', () => {
    expect(tryAccountFromLog(start('rXrplAccount1'), 'XAHAU')).toBeUndefined();
  });
});

describe('isTryChain', () => {
  it('is the XRP Ledger and Xahau', () => {
    expect(TRY_CHAINS).toEqual(['XRPL', 'XAHAU']);
    expect(isTryChain('XRPL')).toBe(true);
    expect(isTryChain('XAHAU')).toBe(true);
    expect(isTryChain('STELLAR')).toBe(false);
    expect(isTryChain('INTERLEDGER')).toBe(false);
  });
});

describe('tryLogSource', () => {
  it('addresses the preset project by default, as the driver does', () => {
    expect(tryLogSource('magento')).toEqual({ args: ['compose', '-p', 'ledger-direct-try-magento', 'logs', '--no-color', '--no-log-prefix', 'phpfpm'], cwd: undefined });
  });

  it('reads the stack chosen with --compose-dir from that folder, without the preset project', () => {
    expect(tryLogSource('woocommerce', { composeDir: '/x/dev/try' })).toEqual({
      args: ['compose', 'logs', '--no-color', '--no-log-prefix', 'wp'], cwd: '/x/dev/try',
    });
  });

  it('passes the compose files and the folder, as the driver does', () => {
    expect(tryLogSource('woocommerce', { composeDir: '/x', composeFiles: ['compose.yaml', 'compose.try.yaml'] })).toEqual({
      args: ['compose', '-f', 'compose.yaml', '-f', 'compose.try.yaml', 'logs', '--no-color', '--no-log-prefix', 'wp'], cwd: '/x',
    });
  });

  it('keeps the preset project with compose files but no folder, as the driver does', () => {
    expect(tryLogSource('woocommerce', { composeFiles: ['/x/compose.yaml'] })).toEqual({
      args: ['compose', '-f', '/x/compose.yaml', '-p', 'ledger-direct-try-woocommerce', 'logs', '--no-color', '--no-log-prefix', 'wp'], cwd: undefined,
    });
  });

  it('reads Shopware from its container: --container, else the preset one; a folder means nothing to it', () => {
    expect(tryLogSource('shopware', { container: 'other-shopware-1', composeDir: '/ignored' })).toEqual({ args: ['logs', 'other-shopware-1'] });
    expect(tryLogSource('shopware', { composeDir: '/ignored', composeFiles: ['x.yaml'] })).toEqual({ args: ['logs', 'ledger-direct-try-shopware-shopware-1'] });
  });

  it('ignores --container and --compose-files where the driver ignores them', () => {
    const expected = { args: ['compose', '-p', 'ledger-direct-try-magento', 'logs', '--no-color', '--no-log-prefix', 'phpfpm'], cwd: undefined };
    expect(tryLogSource('magento', { container: 'elsewhere', composeFiles: ['x.yaml'] })).toEqual(expected);
    expect(tryLogSource('prestashop', { container: 'elsewhere', composeFiles: ['x.yaml'] }).args).not.toContain('x.yaml');
    expect(tryLogSource('woocommerce', { container: 'elsewhere' }).args).not.toContain('elsewhere');
  });

  it('matches what createDriver hands the driver, for every target and selection', () => {
    const selections = [{}, { composeDir: '/x' }, { composeFiles: ['c.yaml'] }, { composeDir: '/x', composeFiles: ['c.yaml'] }, { container: 'other-1' }];
    for (const target of ['magento', 'prestashop', 'woocommerce', 'shopware'] as const) {
      for (const selection of selections) {
        const driver = optionsOf(createDriver(target, { try: true, ...selection }).driver);
        const { args, cwd } = tryLogSource(target, selection);
        if (target === 'shopware') {
          expect(args).toEqual(['logs', driver.container]);
          continue;
        }
        expect(cwd).toBe(selection.composeDir);
        expect(args.includes('-p') ? args[args.indexOf('-p') + 1] : undefined).toBe(driver.composeProject);
        const files = args.filter((_, i) => args[i - 1] === '-f');
        expect(files).toEqual(target === 'woocommerce' ? (driver.composeFiles ?? []) : []);
        expect(args).not.toContain('other-1');
      }
    }
  });
});
