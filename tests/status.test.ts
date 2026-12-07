import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STATES } from '../src/cases/catalogue.js';
import type { Ledger } from '../src/chains/chain.js';
import type { Driver, PlacedOrder } from '../src/drivers/driver.js';
import { readPaymentPage } from '../src/drivers/page.js';
import { readStatus, readStatusBody, SCHEMAS } from '../src/drivers/status.js';
import { RUNNERS } from '../src/runner/cases.js';
import { CaseContext } from '../src/runner/context.js';
import { createServer } from '../src/mcp.js';

/** A payload as the core's `toArray()` gives it, in its key order; `refund` only in schema 2. */
function payload(schema: 1 | 2, state: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = { schema_version: schema, state, base_asset: 'XRP', amount_requested: 0.8, amount_paid: null, shortfall: null, seconds_left: null };
  if (schema === 2) base.refund = null;
  return { ...base, ...fields };
}

/** One valid payload per state and schema, with the fields that state uses. */
const VALID: [1 | 2, string, Record<string, unknown>][] = [
  [1, 'waiting', { seconds_left: 300 }],
  [1, 'partial', { amount_paid: 0.4, shortfall: 0.4 }],
  [1, 'wrong_asset', { amount_paid: { currency: 'RLUSD', value: '0.8', issuer: 'rIssuer' }, shortfall: 0.8 }],
  [1, 'settled', { amount_paid: 0.8, redirect: 'https://shop.test/order', hash: 'AB' }],
  [1, 'expired', {}],
  [2, 'waiting', { seconds_left: null }],
  [2, 'partial', { amount_paid: 0.4, shortfall: 0.4 }],
  [2, 'wrong_asset', { amount_paid: 0.8, shortfall: { currency: 'USDC', value: '1.00', issuer: 'rIssuer' } }],
  [2, 'settled', { amount_paid: 0.8, redirect: 'https://shop.test/order' }],
  [2, 'expired', {}],
  [2, 'refund', { amount_paid: 0.4, refund: 'open', redirect: 'https://shop.test/pay' }],
  [2, 'refund', { amount_paid: 0.8, refund: 'executed' }],
];

describe('the status reader', () => {
  it.each(VALID)('reads schema %i in the state %s', (schema, state, fields) => {
    const raw = payload(schema, state, fields);
    expect(readStatus(raw)).toEqual(raw);
  });

  it('knows six states, the first five in schema 1, all six in schema 2', () => {
    expect(STATES).toEqual(['waiting', 'partial', 'wrong_asset', 'settled', 'expired', 'refund']);
    expect(SCHEMAS[1].states).toEqual(['waiting', 'partial', 'wrong_asset', 'settled', 'expired']);
    expect(SCHEMAS[2].states).toEqual(STATES);
    expect(SCHEMAS[2].keys).toEqual([...SCHEMAS[1].keys, 'refund']);
  });

  it('refuses a schema it does not know', () => {
    for (const version of [0, 3, '2', null, 2.5]) {
      expect(() => readStatus(payload(2, 'waiting', { schema_version: version })), String(version)).toThrow('status payload: schema_version is not 1 or 2');
    }
    const { schema_version: _version, ...without } = payload(1, 'waiting');
    expect(() => readStatus(without)).toThrow('status payload: schema_version is not 1 or 2');
  });

  it('refuses an answer that is no object', () => {
    for (const raw of [null, [], 'settled', 2]) expect(() => readStatus(raw)).toThrow('status payload: the answer is not an object');
    expect(() => readStatusBody('<html>Forbidden</html>')).toThrow('status payload: the answer is not JSON');
    expect(readStatusBody(JSON.stringify(payload(2, 'expired')))).toMatchObject({ schema_version: 2, state: 'expired', refund: null });
  });

  it.each([1, 2] as const)('wants every key of schema %i, also a null one', (schema) => {
    for (const key of SCHEMAS[schema].keys) {
      const raw = payload(schema, 'expired');
      delete raw[key];
      expect(() => readStatus(raw), key).toThrow(key === 'schema_version' ? 'schema_version is not 1 or 2' : `status payload: ${key} is not present (schema ${schema})`);
    }
  });

  it('refuses a schema-1 answer with the key refund, also a null one', () => {
    expect(() => readStatus({ ...payload(1, 'settled', { amount_paid: 0.8 }), refund: null })).toThrow('status payload: refund is not a key of schema 1');
    expect(() => readStatus({ ...payload(1, 'partial', { amount_paid: 0.4, shortfall: 0.4 }), refund: 'open' })).toThrow('status payload: refund is not a key of schema 1');
  });

  it('refuses a schema-1 answer in the state refund', () => {
    expect(() => readStatus(payload(1, 'refund', { amount_paid: 0.4 }))).toThrow('status payload: state is not one of waiting, partial, wrong_asset, settled, expired (schema 1)');
  });

  it('refuses a state of neither schema', () => {
    for (const state of ['paid', 'Settled', '', 7]) {
      expect(() => readStatus(payload(2, 'waiting', { state })), String(state)).toThrow('status payload: state is not one of waiting, partial, wrong_asset, settled, expired, refund (schema 2)');
    }
  });

  it('wants open or executed in the state refund, and nothing else', () => {
    for (const refund of [null, 'cancelled', 'awaiting_execution', true]) {
      expect(() => readStatus(payload(2, 'refund', { amount_paid: 0.4, refund })), String(refund)).toThrow('status payload: refund is not open or executed in refund');
    }
  });

  it('wants null in every field a state does not use', () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['partial', { amount_paid: 0.4, shortfall: 0.4, refund: 'open' }, 'refund is not null in partial'],
      ['settled', { amount_paid: 0.8, refund: 'executed' }, 'refund is not null in settled'],
      ['refund', { amount_paid: 0.4, refund: 'open', shortfall: 0.4 }, 'shortfall is not null in refund'],
      ['refund', { amount_paid: 0.4, refund: 'open', seconds_left: 120 }, 'seconds_left is not null in refund'],
      ['settled', { amount_paid: 0.8, shortfall: 0 }, 'shortfall is not null in settled'],
      ['partial', { amount_paid: 0.4, shortfall: 0.4, seconds_left: 120 }, 'seconds_left is not null in partial'],
      ['waiting', { amount_paid: 0.4 }, 'amount_paid is not null in waiting'],
      ['expired', { amount_paid: 0.4 }, 'amount_paid is not null in expired'],
    ];
    for (const [state, fields, message] of cases) expect(() => readStatus(payload(2, state, fields)), message).toThrow(`status payload: ${message}`);
    expect(() => readStatus(payload(1, 'expired', { seconds_left: 0 }))).toThrow('status payload: seconds_left is not null in expired');
  });

  it('checks the type of the fields it reads, and of redirect', () => {
    expect(() => readStatus(payload(2, 'waiting', { base_asset: '' }))).toThrow('status payload: base_asset is not a text');
    expect(() => readStatus(payload(2, 'waiting', { seconds_left: '300' }))).toThrow('status payload: seconds_left is not a number or null');
    expect(() => readStatus(payload(2, 'settled', { amount_paid: 0.8, redirect: null }))).toThrow('status payload: redirect is not a text when present');
    expect(() => readStatus(payload(2, 'settled', { amount_paid: 0.8, redirect: '' }))).toThrow('status payload: redirect is not a text when present');
  });

  it('leaves what a plugin appends, and the order of the keys, to the plugin', () => {
    const appended = { redirect: 'https://shop.test/order', hash: 'AB', order_number: '10042' };
    expect(readStatus(payload(2, 'settled', { amount_paid: 0.8, ...appended }))).toMatchObject(appended);
    const reversed = Object.fromEntries(Object.entries(payload(2, 'refund', { amount_paid: 0.4, refund: 'executed' })).reverse());
    expect(readStatus(reversed)).toEqual(reversed);
  });
});

describe('the payment page and the states', () => {
  const page = (state: string) => `<div class="ld-page" data-ld-page data-ld-state="${state}" data-ld-asset="XRP" data-ld-amount-requested="0.8">
  <span data-ld-account data-value="rMW6jyfsGyB5kPoYWVV4z1h9DA5KmEGPYq"></span><span data-ld-tag data-value="42"></span></div>`;

  it('reads every state of the status, refund included, and no other', () => {
    for (const state of STATES) expect(readPaymentPage(page(state))?.state, state).toBe(state);
    expect(readPaymentPage(page('paid'))).toBeUndefined();
  });
});

describe('the MCP server', () => {
  it('waits for every state of the status, refund included, or a redirect', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    const waitFor = tools.find((t) => t.name === 'shop_wait_for');
    expect((waitFor?.inputSchema.properties?.state as { enum?: string[] } | undefined)?.enum).toEqual([...STATES, 'redirect']);
    await client.close();
  });
});

/**
 * The payment cases read the status through the reader: they take either schema, and fail on an
 * answer that mixes them, with the reader's reason.
 */
describe('a payment case reads the status of either schema', () => {
  const ledger = {
    chain: 'XRPL', nativeAsset: 'XRP', assets: () => [{ code: 'XRP', native: true }], addressOf: () => 'rPayer',
    pay: async () => ({ hash: 'H1', result: 'tesSUCCESS', validated: true, delivered: '0.8', explorer: 'https://explorer.invalid/H1', from: 'rPayer' }),
  } as unknown as Ledger;
  const shop = { chain: 'XRPL', destinationAccount: 'rShop', network: 'testnet' as const, assets: ['XRP'], quoteExpirySeconds: 300 };
  const waiting = { state: 'waiting' as const, amountDisplayed: '0.8', asset: 'XRP', destinationAccount: 'rShop', paymentIdentifier: '42', statusUrl: 'http://shop.test/poll' };

  function driverAnswering(body: Record<string, unknown>): Driver {
    return {
      name: 'prestashop',
      placeOrder: async () => ({ id: '7', reference: 'REF', secret: 'key' }),
      paymentPage: async () => waiting,
      pageResponse: async () => ({ status: 200 }),
      status: async () => body,
      statusResponse: async () => ({ status: 200, body: JSON.stringify(body) }),
    } as unknown as Driver;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([1, 2] as const)('PS-01 passes on schema %i', async (schema) => {
    let left = 300;
    const driver = { ...driverAnswering({}), status: async () => payload(schema, 'waiting', { seconds_left: left-- }) } as unknown as Driver;
    const ctx = new CaseContext(driver, ledger, 'sPayer', 50, () => {}, shop);
    vi.useFakeTimers();
    const run = RUNNERS['PS-01'](ctx);
    await vi.advanceTimersByTimeAsync(3000);
    await run;
    expect(ctx.evidence.map((e) => e.text)).toContain(`ok: contract fields present (status schema ${schema})`);
  });

  it('polls through the reader too: a schema-1 answer with the key refund ends the poll', async () => {
    const ctx = new CaseContext(driverAnswering({ ...payload(1, 'partial', { amount_paid: 0.4, shortfall: 0.4 }), refund: null }), ledger, 'sPayer', 50, () => {}, shop);
    await expect(ctx.pollUntil({ id: '7', reference: 'REF', secret: 'key' }, () => true, 'anything', 0)).rejects.toThrow('status payload: refund is not a key of schema 1');
  });

  /** Shopware's Store API, as PS-12 asks it: quote and status as a guest, a payment, the redirect. */
  function headless(schema: 1 | 2, settledFields: Record<string, unknown> = {}, waitingFields: Record<string, unknown> = {}): Driver {
    let paid = false;
    const refused = { status: 403, body: '{"errors":[{"status":"403","code":"FORBIDDEN"}]}' };
    const known = (order: PlacedOrder): boolean => order.id === '7' && order.secret === 'key';
    const page = {
      schema_version: 1, state: 'waiting', destinationAccount: 'rShop', destinationTag: 42, amountDueDisplay: '0.8', paymentUri: 'https://xrplf.org//send?to=rShop&dt=42&amount=0.8&network=TESTNET',
      chain: 'XRPL', assetLabel: 'XRP', network: 'testnet', explorerBase: 'https://testnet.xrpl.org/transactions/', secondsLeft: 300, quoteSeconds: 300,
      amountRequestedDisplay: '0.8', issuer: null, currencyHex: null, amountDrops: '800000', xamanApiKey: null, walletConnectProjectId: null,
    };
    return {
      ...driverAnswering({}),
      name: 'shopware',
      unknownOrderId: () => '999',
      headless: {
        quote: async (order: PlacedOrder) => (!known(order) ? refused : paid ? { status: 410, body: '{}' } : { status: 200, body: JSON.stringify({ page }) }),
        status: async (order: PlacedOrder) => {
          if (!known(order)) return refused;
          const body = paid ? payload(schema, 'settled', { amount_paid: 0.8, redirect: 'https://shop.test/account/order/7', hash: 'H1', ...settledFields }) : payload(schema, 'waiting', { seconds_left: 300, ...waitingFields });
          return { status: 200, body: JSON.stringify(body) };
        },
      },
      // The case's payment: the shop sees it on the next status.
      markPaid: () => { paid = true; },
    } as unknown as Driver;
  }

  async function ps12(driver: Driver): Promise<CaseContext> {
    const pays = { ...ledger, pay: async () => { (driver as unknown as { markPaid(): void }).markPaid(); return ledger.pay({} as never); } } as unknown as Ledger;
    const ctx = new CaseContext(driver, pays, 'sPayer', 50, () => {}, shop);
    await RUNNERS['PS-12'](ctx);
    return ctx;
  }

  it.each([1, 2] as const)('PS-12 passes on schema %i', async (schema) => {
    const ctx = await ps12(headless(schema));
    expect(ctx.evidence.map((e) => e.text)).toContain(`ok: status over the Store API: the contract (status schema ${schema}), waiting, the native asset`);
    expect(ctx.states).toEqual(['settled']);
  });

  it('PS-12 fails on a schema-1 answer with the key refund, waiting or settled', async () => {
    await expect(ps12(headless(1, {}, { refund: null }))).rejects.toThrow('status payload: refund is not a key of schema 1');
    await expect(ps12(headless(1, { refund: null }))).rejects.toThrow('status payload: refund is not a key of schema 1');
  });

  async function ps06(body: Record<string, unknown>): Promise<CaseContext> {
    const ctx = new CaseContext(driverAnswering(body), ledger, 'sPayer', 50, () => {}, shop);
    await RUNNERS['PS-06'](ctx);
    return ctx;
  }

  it.each([1, 2] as const)('PS-06 passes on schema %i', async (schema) => {
    const ctx = await ps06(payload(schema, 'waiting', { seconds_left: 300 }));
    expect(ctx.evidence.map((e) => e.text)).toContain(`ok: status endpoint answers the contract without a login (status schema ${schema})`);
  });

  it('PS-06 fails on a schema-1 answer with the key refund, and on a schema-2 answer without it', async () => {
    await expect(ps06({ ...payload(1, 'waiting', { seconds_left: 300 }), refund: null })).rejects.toThrow('status payload: refund is not a key of schema 1');
    const { refund: _refund, ...without } = payload(2, 'waiting', { seconds_left: 300 });
    await expect(ps06(without)).rejects.toThrow('status payload: refund is not present (schema 2)');
  });
});
