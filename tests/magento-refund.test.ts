import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MagentoDriver, magentoRefunded, readMagentoReceivedPayments, readSettlementRun } from '../src/drivers/magento.js';
import { readPlatformState } from '../src/drivers/platform.js';
import { RefundPayloadError } from '../src/drivers/refund.js';
import { CaseSkipped } from '../src/runner/context.js';

const ORDER = { id: '42', reference: '000000042', secret: 'the-protect-code' };
const REFUND_ID = 'a'.repeat(32);
const SOURCE = 'A1'.repeat(32);
const EXECUTION = 'E1'.repeat(32);
const REFERENCE = 'CD'.repeat(32);
const MERCHANT = 'rHKho3gASqL4SQYjnrrKdAoq2a3vyyLLKL';
const CUSTOMER = 'rD8GY2xd9q8aRtfYqBWdngj2TsF2wL5Jnk';
const URI = `https://xrplf.org//send?to=${CUSTOMER}&amount=10&invoiceid=${REFERENCE}&network=TESTNET`;
const ROUTES = '/rest/V1/ledger-direct';

/** The core's status payload of a refund (Refund::toArray()), as the module's routes hand it on. */
function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1, id: REFUND_ID, chain: 'XRPL', network: 'testnet', status: 'awaiting_execution', purpose: 'order_refund',
    platform_reference: ORDER.id, source_hash: SOURCE, serial: 1, paying_account: MERCHANT,
    destination: { account: CUSTOMER, tag: null, origin: 'sender', attestation: 'own_wallet' },
    asset: { native: true, currency: 'XRP', issuer: null }, amount: '10', fiat_amount: null, fiat_currency: null,
    reference: REFERENCE, reason: null, created_at: 1_800_000_000, created_by: 'clerk', created_ledger: 5000,
    execution: null, closed_at: null, booking: { claimed_until: null, booked_at: null, note: null }, findings: [], version: 1,
    ...overrides,
  };
}

const executed = (): Record<string, unknown> => payload({
  status: 'executed',
  execution: { hash: EXECUTION, ledger_index: 5005, executed_at: 1_800_000_100, account: MERCHANT, delivered_amount: '9', matched_by: 'attached', deviations: ['amount'] },
  booking: { claimed_until: 1_800_000_220, booked_at: 1_800_000_101, note: 'state unchanged, order canceled' },
});

/** The list of received payments as RefundFacade::payments() answers it: one payment record per order. */
const list = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
  chain: 'XRPL', network: 'testnet', asset: 'XRP', amountRequested: '40', issuer: null, quoteCurrency: 'EUR', explorerBase: 'https://testnet.xrpl.org/transactions/',
  refundsUnreadable: false, refunds: { received: '40', credited: '40', surplus: '0', surplusReturnable: '0', orderRefunded: '0', orderRefundState: 'none' },
  payments: [{
    id: SOURCE, sender: CUSTOMER, amount: { value: '40', asset: 'XRP', issuer: null }, quotedAsset: true, hash: SOURCE, ledgerIndex: 4000, date: '2026-12-05T10:00:00+00:00',
    explorerUrl: `https://testnet.xrpl.org/transactions/${SOURCE}`, refunds: { refunded: '0', pending: '10', refundable: '30', limits: { order_refund: '30' }, requests: [{ refund: payload(), paymentUri: URI }] },
  }],
  ...more,
});

/** An error of the routes as Magento renders a Webapi\Exception: the word as message and in `parameters.error`, the rest beside it. */
const error = (status: number, word: string, more: Record<string, unknown> = {}): { status: number; body: unknown } => ({ status, body: { message: word, parameters: { error: word, ...more } } });

describe('Magento\'s list of received payments', () => {
  it('gives each payment with what can go back and its refunds', () => {
    expect(readMagentoReceivedPayments(list())).toEqual([{
      hash: SOURCE, sender: CUSTOMER, amount: '40', asset: 'XRP', quotedAsset: true, limits: { order_refund: '30' },
      refunds: [expect.objectContaining({ id: REFUND_ID, status: 'awaiting_execution', paymentUri: URI, createdBy: 'clerk' })],
    }]);
  });

  it('stops on a refund table the shop could not read, and on a list that is not one', () => {
    expect(() => readMagentoReceivedPayments(list({ refundsUnreadable: true, refunds: null }))).toThrow(/could not read its refund table/);
    expect(() => readMagentoReceivedPayments({ message: 'order_not_found' })).toThrow(RefundPayloadError);
    expect(() => readMagentoReceivedPayments(list({ payments: [{ hash: SOURCE }] }))).toThrow(/payments\[0\]\.sender/);
  });
});

/**
 * The driver against a server that answers as the module's REST routes do (etc/webapi.xml,
 * Model/RefundManagement.php): the paths, the methods, the admin token, what is sent, and what
 * each answer becomes.
 */
describe('the Magento driver and the refund routes', () => {
  let server: Server;
  let baseUrl: string;
  let calls: { method: string; path: string; body: unknown; authorization?: string }[];
  let answers: Record<string, { status: number; body: unknown }>;
  let logins: unknown[];

  const read = async (request: IncomingMessage): Promise<string> => {
    let text = '';
    for await (const chunk of request) text += chunk;
    return text;
  };

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const text = await read(request);
      const path = request.url ?? '';
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (path === '/rest/V1/integration/admin/token') {
        logins.push(JSON.parse(text));
        return send(200, JSON.stringify('token-of-the-test'));
      }
      calls.push({ method: request.method ?? '', path, body: text === '' ? undefined : JSON.parse(text), authorization: request.headers.authorization });
      const answer = answers[`${request.method} ${path}`];
      // Magento's own answer for a path no module routes.
      return answer ? send(answer.status, answer.body) : send(404, { message: 'Request does not match any route.' });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    calls = [];
    logins = [];
    answers = { [`GET ${ROUTES}/orders/${ORDER.id}/payments`]: { status: 200, body: list() } };
  });

  const driver = (): MagentoDriver => new MagentoDriver({ baseUrl, composeDir: '.', adminUser: 'clerk', adminPassword: 'not-a-real-password' });

  it('asks as the admin user, with the admin token', async () => {
    await driver().receivedPayments(ORDER);

    expect(logins).toEqual([{ username: 'clerk', password: 'not-a-real-password' }]);
    expect(calls[0].authorization).toBe('Bearer token-of-the-test');
  });

  it('lists the received payments from the shop\'s tables, and asks the ledger first only for a refresh', async () => {
    answers[`POST ${ROUTES}/orders/${ORDER.id}/payments/refresh`] = { status: 200, body: { ...list(), sync: 'throttled' } };
    const shop = driver();

    expect((await shop.receivedPayments(ORDER))[0].hash).toBe(SOURCE);
    expect((await shop.receivedPayments(ORDER, { refresh: true }))[0].hash).toBe(SOURCE);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${ROUTES}/orders/${ORDER.id}/payments`, `POST ${ROUTES}/orders/${ORDER.id}/payments/refresh`]);
  });

  it('does not take a refresh that could not read the ledger for a current list', async () => {
    answers[`POST ${ROUTES}/orders/${ORDER.id}/payments/refresh`] = { status: 200, body: { ...list(), sync: 'failed' } };

    await expect(driver().receivedPayments(ORDER, { refresh: true })).rejects.toThrow(/could not read the ledger for the refresh/);
  });

  it('creates a refund for the order, its id and the typed values as text, and takes Magento\'s 200 for created', async () => {
    answers[`POST ${ROUTES}/refunds`] = { status: 200, body: { refund: payload(), paymentUri: URI } };

    const answer = await driver().createRefund(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10', ownWalletConfirmed: true });

    expect(answer.refund).toMatchObject({ id: REFUND_ID, status: 'awaiting_execution', paymentUri: URI, reference: REFERENCE });
    expect(calls).toEqual([{ method: 'POST', path: `${ROUTES}/refunds`, authorization: 'Bearer token-of-the-test', body: { orderId: '42', sourceHash: SOURCE, purpose: 'order_refund', amount: '10', ownWalletConfirmed: true } }]);
  });

  it('hands back the core\'s reasons for a refusal (422 refund_refused), and fails on any other answer with its word', async () => {
    const shop = driver();
    const ask = { sourceHash: SOURCE, purpose: 'order_refund', amount: '10' } as const;
    const create = `POST ${ROUTES}/refunds`;

    answers[create] = error(422, 'refund_refused', { notices: [{ code: 'duplicate_open_refund', blocks: true, context: [] }] });
    expect(await shop.createRefund(ORDER, ask)).toEqual({ refused: [{ code: 'duplicate_open_refund', blocks: true, context: {} }] });

    // A 422 with another word is no refusal of the core: the order cannot be refunded at all.
    answers[create] = error(422, 'no_payment_record');
    await expect(shop.createRefund(ORDER, ask)).rejects.toThrow(/creating the refund answered 422: no_payment_record$/);
    answers[create] = error(400, 'invalid_request', { field: 'amount' });
    await expect(shop.createRefund(ORDER, ask)).rejects.toThrow(/creating the refund answered 400: invalid_request \(amount\)/);
    answers[create] = error(403, 'user_required');
    await expect(shop.createRefund(ORDER, ask)).rejects.toThrow(/creating the refund answered 403: user_required/);
    answers[create] = error(403, 'user_name_unsupported');
    await expect(shop.createRefund(ORDER, ask)).rejects.toThrow(/creating the refund answered 403: user_name_unsupported/);
    answers[create] = error(404, 'order_not_found');
    await expect(shop.createRefund(ORDER, ask)).rejects.toThrow(/creating the refund answered 404: order_not_found/);
    // Magento answers success with 200 only.
    answers[create] = { status: 201, body: { refund: payload(), paymentUri: URI } };
    await expect(shop.createRefund(ORDER, ask)).rejects.toThrow(/creating the refund answered 201/);
  });

  it('previews without creating', async () => {
    answers[`POST ${ROUTES}/refunds/preview`] = { status: 200, body: { preview: { allowed: true, notices: [{ code: 'paid_before', blocks: false, context: { hash: EXECUTION } }], amount: { value: '10', currency: null, issuer: null }, limit: '30', destination: CUSTOMER, destination_tag: null, destination_origin: 'sender', paying_account: MERCHANT, needs_own_wallet_confirmation: true, source_tag: null } } };
    // The create route would answer: a preview that also created would not be stopped by the server.
    answers[`POST ${ROUTES}/refunds`] = { status: 200, body: { refund: payload(), paymentUri: URI } };

    const preview = await driver().refundPreview(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', everything: true, destination: CUSTOMER, destinationTag: '7', destinationTagRepeat: '7' });

    expect(preview).toEqual({ allowed: true, notices: [{ code: 'paid_before', blocks: false, context: { hash: EXECUTION } }], amount: '10', destination: CUSTOMER, destinationTag: null, sourceTag: null });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${ROUTES}/refunds/preview`]);
    expect(calls[0].body).toEqual({ orderId: '42', sourceHash: SOURCE, purpose: 'order_refund', everything: true, destination: CUSTOMER, destinationTag: '7', destinationTagRepeat: '7' });
  });

  it('reads a refund with what the look at the ledger was, cancels with what became of it, and names a transaction', async () => {
    answers[`GET ${ROUTES}/refunds/${REFUND_ID}`] = { status: 200, body: { refund: payload(), paymentUri: URI, sync: 'synced' } };
    answers[`POST ${ROUTES}/refunds/${REFUND_ID}/cancel`] = { status: 200, body: { refund: payload({ status: 'cancelled', closed_at: 1_800_000_200 }), paymentUri: null, outcome: 'cancelled' } };
    answers[`POST ${ROUTES}/refunds/${REFUND_ID}/attach`] = { status: 200, body: { refund: executed(), paymentUri: null } };
    const shop = driver();

    expect(await shop.refundStatus(REFUND_ID)).toMatchObject({ sync: 'synced', refund: { status: 'awaiting_execution', paymentUri: URI } });
    expect(await shop.cancelRefund(REFUND_ID)).toMatchObject({ outcome: 'cancelled', refund: { status: 'cancelled', paymentUri: null } });
    expect((await shop.attachRefundHash(REFUND_ID, EXECUTION)).refund).toMatchObject({ status: 'executed', execution: { hash: EXECUTION, matchedBy: 'attached' }, bookingNote: 'state unchanged, order canceled' });

    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ['GET', `${ROUTES}/refunds/${REFUND_ID}`, undefined],
      ['POST', `${ROUTES}/refunds/${REFUND_ID}/cancel`, undefined],
      ['POST', `${ROUTES}/refunds/${REFUND_ID}/attach`, { hash: EXECUTION }],
    ]);
  });

  it('passes on a withdrawal the core could not verify as such, and fails on an answer without its word', async () => {
    answers[`POST ${ROUTES}/refunds/${REFUND_ID}/cancel`] = { status: 200, body: { refund: payload(), paymentUri: URI, outcome: 'not_verified' } };
    expect((await driver().cancelRefund(REFUND_ID)).outcome).toBe('not_verified');

    answers[`POST ${ROUTES}/refunds/${REFUND_ID}/cancel`] = { status: 200, body: { refund: payload(), paymentUri: URI } };
    await expect(driver().cancelRefund(REFUND_ID)).rejects.toThrow(/outcome is not a text/);
    answers[`GET ${ROUTES}/refunds/${REFUND_ID}`] = { status: 200, body: { refund: payload(), paymentUri: URI } };
    await expect(driver().refundStatus(REFUND_ID)).rejects.toThrow(/sync is not a text/);
  });

  it.each([
    [`GET ${ROUTES}/orders/${ORDER.id}/payments`, (shop: MagentoDriver) => shop.receivedPayments(ORDER), error(404, 'order_not_found'), /listing the received payments answered 404: order_not_found$/],
    [`POST ${ROUTES}/orders/${ORDER.id}/payments/refresh`, (shop: MagentoDriver) => shop.receivedPayments(ORDER, { refresh: true }), error(422, 'refunds_not_supported'), /listing the received payments answered 422: refunds_not_supported$/],
    [`POST ${ROUTES}/refunds/preview`, (shop: MagentoDriver) => shop.refundPreview(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', everything: true }), error(400, 'invalid_request', { field: 'destinationTag' }), /previewing the refund answered 400: invalid_request \(destinationTag\)$/],
    [`POST ${ROUTES}/refunds/${REFUND_ID}/cancel`, (shop: MagentoDriver) => shop.cancelRefund(REFUND_ID), error(403, 'user_required'), /cancelling the refund answered 403: user_required$/],
    [`POST ${ROUTES}/refunds/${REFUND_ID}/attach`, (shop: MagentoDriver) => shop.attachRefundHash(REFUND_ID, EXECUTION), error(404, 'refund_not_found'), /naming the transaction answered 404: refund_not_found$/],
  ])('fails %s on an error of the route, with its word', async (route, call, answer, says) => {
    answers[route] = answer;

    await expect(call(driver())).rejects.toThrow(says);
  });

  it('hands back the reason when a named transaction is refused', async () => {
    answers[`POST ${ROUTES}/refunds/${REFUND_ID}/attach`] = error(422, 'refund_refused', { notices: [{ code: 'transaction_mismatch', blocks: true, context: { field: 'destination' } }] });

    expect(await driver().attachRefundHash(REFUND_ID, EXECUTION)).toEqual({ refused: [{ code: 'transaction_mismatch', blocks: true, context: { field: 'destination' } }] });
  });

  it('skips the case on a module without the refund routes, and fails on the routes\' own "not found"', async () => {
    const shop = driver();
    await expect(shop.refundStatus(REFUND_ID)).rejects.toThrow(CaseSkipped);
    await expect(shop.receivedPayments({ ...ORDER, id: '7' })).rejects.toThrow(CaseSkipped);

    answers[`GET ${ROUTES}/refunds/${REFUND_ID}`] = error(404, 'refund_not_found');
    const failure = await shop.refundStatus(REFUND_ID).catch((e: unknown) => e);
    expect(failure).not.toBeInstanceOf(CaseSkipped);
    expect(String(failure)).toMatch(/reading the refund answered 404: refund_not_found/);
  });

  it('reads the notice from the order\'s payment page, opened with the order\'s key', async () => {
    const page = `GET /ledger-direct/payment/index?id=${ORDER.id}&key=${ORDER.secret}`;
    answers[page] = { status: 200, body: '<div class="ld-refund"><section data-ld-refund-notice="open"></section></div>' };
    const shop = driver();

    expect(await shop.refundNotice(ORDER)).toBe('open');
    answers[page] = { status: 200, body: '<div class="ld-page" data-ld-page="true" data-ld-state="partial"><section data-ld-refund-notice="open"></section></div>' };
    expect(await shop.refundNotice(ORDER)).toBeNull();
    // A page that sends the customer on shows no notice, whatever the redirect's body says.
    answers[page] = { status: 302, body: '<section data-ld-refund-notice="executed"></section>' };
    expect(await shop.refundNotice(ORDER)).toBeNull();
  });

  it('says that Magento cancels no paid order', () => {
    expect(driver().cancelsPaidOrders).toBe(false);
  });
});

describe('Magento\'s order shown as refunded', () => {
  it('is refunded in full once the credit memos reach what was paid, and in part below that', () => {
    expect(magentoRefunded('6.0000', '6.0000')).toEqual({ is_refunded: true, is_refunded_partially: false });
    expect(magentoRefunded('6.0000', '6.0100')).toEqual({ is_refunded: true, is_refunded_partially: false });
    expect(magentoRefunded('6.0000', '5.9999')).toEqual({ is_refunded: false, is_refunded_partially: true });
    expect(magentoRefunded('6.0000', '0.0000')).toEqual({ is_refunded: false, is_refunded_partially: false });
  });

  it('is refunded in neither way where nothing was paid: an order that was never invoiced', () => {
    expect(magentoRefunded('0.0000', '0.0000')).toEqual({ is_refunded: false, is_refunded_partially: false });
    expect(magentoRefunded('0.0000', '1.0000')).toEqual({ is_refunded: false, is_refunded_partially: false });
  });

  it('refuses totals that are no decimals', () => {
    expect(() => magentoRefunded('', '0.0000')).toThrow(/order totals that are no decimals/);
  });

  type Exec = (command: string[], stdin?: string) => Promise<string>;
  /** The container as the driver reaches it (docker compose exec), answered here. */
  const inContainer = (driver: MagentoDriver, exec: Exec) => vi.spyOn(driver as unknown as { exec: Exec }, 'exec').mockImplementation(exec);

  /** What the order-state script prints for an order in `processing` with these totals. */
  const printed = (paid: string, refunded: string): string => `${JSON.stringify({ id_order: 42, reference: ORDER.reference, state: { name: 'processing', is_paid: true, is_incomplete: false, is_awaiting: false }, payments: [], last_trans_id: null, total_paid_real: Number(paid), totals: { paid, refunded }, intent: null })}\n`;

  it('reads it from the totals, not from the state: an order whose goods still ship stays processing after a full credit memo', async () => {
    const shop = new MagentoDriver({ baseUrl: 'http://shop.invalid', composeDir: '.' });
    const scripts: string[] = [];
    let totals: [string, string] = ['6.0000', '6.0000'];
    inContainer(shop, async (_command, script) => { scripts.push(script ?? ''); return printed(...totals); });

    expect(await readPlatformState(shop, ORDER)).toMatchObject({ name: 'processing', paid: true, refunded: 'full' });
    totals = ['6.0000', '3.0000'];
    expect((await readPlatformState(shop, ORDER))?.refunded).toBe('partial');
    totals = ['6.0000', '0.0000'];
    expect((await readPlatformState(shop, ORDER))?.refunded).toBe(false);
    expect(scripts[0]).toContain('getTotalRefunded()');
  });

  it('says whether the order is cancelled, by Magento\'s own state constant', async () => {
    const shop = new MagentoDriver({ baseUrl: 'http://shop.invalid', composeDir: '.' });
    const scripts: string[] = [];
    inContainer(shop, async (_command, script) => {
      scripts.push(script ?? '');
      return `${JSON.stringify({ id_order: 42, reference: ORDER.reference, state: { name: 'canceled', is_paid: false, is_incomplete: false, is_awaiting: false, is_cancelled: true }, payments: [], totals: { paid: '0.0000', refunded: '0.0000' }, intent: null })}\n`;
    });

    expect(await readPlatformState(shop, ORDER)).toMatchObject({ name: 'canceled', paid: false, cancelled: true, refunded: false });
    expect(scripts[0]).toContain("'is_cancelled' => $order->getState() === \\Magento\\Sales\\Model\\Order::STATE_CANCELED");
  });
});

describe('the cron\'s log line', () => {
  const at = '[2026-12-14T10:00:00.000000+00:00] main.INFO: LedgerDirect: scheduled settlement run';
  const counts = { accounts: 1, incomplete: 0, executed: 1, findings: 2, unreachable: 0, booked: 1, failed: 0, payments_after_refund: 1 };

  it('says what the run did, and nothing of refunds where the module logs none', () => {
    const summary = readSettlementRun(`${at} {"accounts_synced":1,"checked":2,"settled":1} []`);
    expect(summary).toEqual({ synced: true, checked: 2, settled: 1 });
    expect('refunds' in summary).toBe(false);
  });

  it('carries the counts of the refund phase where the module logs them, and only those', () => {
    const line = `${at} ${JSON.stringify({ accounts_synced: 0, checked: 0, settled: 0, refunds: { ...counts, later: 3, booked: '1' } })} []`;
    const { booked: _left, ...numbers } = counts;
    expect(readSettlementRun(line)).toEqual({ synced: false, checked: 0, settled: 0, refunds: numbers });
  });

  type Exec = (command: string[], stdin?: string) => Promise<string>;

  it('is read after the cron ran, when it logged a new one', async () => {
    const shop = new MagentoDriver({ baseUrl: 'http://shop.invalid', composeDir: '.' });
    const lines = [`${at} {"accounts_synced":1,"checked":0,"settled":0} []`];
    vi.spyOn(shop as unknown as { exec: Exec }, 'exec').mockImplementation(async (command) => {
      if (command[0] === 'php') {
        lines.push(`${at} ${JSON.stringify({ accounts_synced: 1, checked: 1, settled: 1, refunds: counts })} []`);
        return '{"ran":"ledger_direct_settle_pending_orders"}\n';
      }
      return `${lines.length}\n${lines[lines.length - 1]}\n`;
    });

    expect(await shop.safetyNet()).toEqual({ ran: 'ledger_direct_settle_pending_orders', synced: true, checked: 1, settled: 1, refunds: counts });
  });
});
