import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readRefundNotice } from '../src/drivers/page.js';
import { readNotices, readPreview, readRefundRecord, readRefundView, RefundPayloadError } from '../src/drivers/refund.js';
import { readShopwareReceivedPayments, refundAskBody, ShopwareDriver } from '../src/drivers/shopware.js';
import { CaseSkipped } from '../src/runner/context.js';

const ORDER = { id: '0190c1d8a0e24c2b9c1e1a7b1d2e3f50', reference: '10042', secret: 'the-code' };
const TRANSACTION = '0190c1d8a0e24c2b9c1e1a7b1d2e3f51';
const REFUND_ID = 'a'.repeat(32);
const SOURCE = 'A1'.repeat(32);
const EXECUTION = 'E1'.repeat(32);
const REFERENCE = 'CD'.repeat(32);
const MERCHANT = 'rHKho3gASqL4SQYjnrrKdAoq2a3vyyLLKL';
const CUSTOMER = 'rD8GY2xd9q8aRtfYqBWdngj2TsF2wL5Jnk';
const URI = `https://xrplf.org//send?to=${CUSTOMER}&amount=10&invoiceid=${REFERENCE}&network=TESTNET`;

/** The core's status payload of a refund (Refund::toArray()), as the plugin's routes hand it on. */
function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1, id: REFUND_ID, chain: 'XRPL', network: 'testnet', status: 'awaiting_execution', purpose: 'order_refund',
    platform_reference: TRANSACTION, source_hash: SOURCE, serial: 1, paying_account: MERCHANT,
    destination: { account: CUSTOMER, tag: null, origin: 'sender', attestation: 'own_wallet' },
    asset: { native: true, currency: 'XRP', issuer: null }, amount: '10', fiat_amount: null, fiat_currency: null,
    reference: REFERENCE, reason: null, created_at: 1_800_000_000, created_by: 'admin', created_ledger: 5000,
    execution: null, closed_at: null, booking: { claimed_until: null, booked_at: null, note: null }, findings: [], version: 1,
    ...overrides,
  };
}

const executed = (): Record<string, unknown> => payload({
  status: 'executed',
  execution: { hash: EXECUTION, ledger_index: 5005, executed_at: 1_800_000_100, account: MERCHANT, delivered_amount: '9', matched_by: 'attached', deviations: ['amount'] },
  booking: { claimed_until: 1_800_000_220, booked_at: 1_800_000_101, note: 'refunded_partially' },
  findings: [{ code: 'amount_mismatch', hash: EXECUTION, ledger_index: 5005, account: MERCHANT, destination: CUSTOMER, destination_tag: null, delivered: { value: '9', currency: null, issuer: null }, result: 'tesSUCCESS', transaction_type: 'Payment', recorded_at: 1_800_000_050 }],
});

describe('the core\'s refund payload', () => {
  it('is read field by field', () => {
    expect(readRefundRecord(payload())).toEqual({
      id: REFUND_ID, status: 'awaiting_execution', purpose: 'order_refund', amount: '10', asset: { native: true, currency: 'XRP', issuer: null },
      destination: CUSTOMER, destinationTag: null, destinationOrigin: 'sender', attestation: 'own_wallet', createdBy: 'admin',
      reference: REFERENCE, payingAccount: MERCHANT, execution: null, bookedAt: null, bookingNote: null, findings: [],
    });
    expect(readRefundRecord(executed())).toMatchObject({
      status: 'executed', execution: { hash: EXECUTION, deliveredAmount: '9', matchedBy: 'attached', deviations: ['amount'] },
      bookedAt: 1_800_000_101, bookingNote: 'refunded_partially', findings: [{ code: 'amount_mismatch', hash: EXECUTION }],
    });
    // An address somebody typed in, with a tag: no confirmation behind it, and who entered it.
    expect(readRefundRecord(payload({ destination: { account: CUSTOMER, tag: '0', origin: 'stated', attestation: null } }))).toMatchObject({ destinationTag: '0', destinationOrigin: 'stated', attestation: null, createdBy: 'admin' });
    // A record from before a creator was required names none.
    expect(readRefundRecord(payload({ created_by: null })).createdBy).toBeNull();
  });

  it('is refused, with the field\'s name, when a field is missing or of another type', () => {
    const broken: [Record<string, unknown>, RegExp][] = [
      [payload({ id: undefined }), /refund\.id/],
      [payload({ id: '' }), /refund\.id is not a text/],
      [payload({ reference: '' }), /refund\.reference is not a text/],
      [payload({ status: 'paid' }), /refund\.status is not one of/],
      [payload({ amount: 10 }), /refund\.amount is not a text/],
      [payload({ reference: null }), /refund\.reference/],
      [payload({ destination: CUSTOMER }), /refund\.destination is not an object/],
      [payload({ destination: { account: CUSTOMER, tag: 7, origin: 'sender', attestation: null } }), /refund\.destination\.tag/],
      [payload({ destination: { account: CUSTOMER, tag: null, attestation: 'own_wallet' } }), /refund\.destination\.origin is not a text/],
      [payload({ destination: { account: CUSTOMER, tag: null, origin: 'typed', attestation: 'own_wallet' } }), /refund\.destination\.origin is not one of sender, stated/],
      [payload({ destination: { account: CUSTOMER, tag: null, origin: 'sender' } }), /refund\.destination\.attestation is not a text/],
      [payload({ destination: { account: CUSTOMER, tag: null, origin: 'sender', attestation: { by: 'admin' } } }), /refund\.destination\.attestation is not a text/],
      [payload({ created_by: undefined }), /refund\.created_by is not a text/],
      [payload({ created_by: '' }), /refund\.created_by is not a text/],
      [payload({ asset: { native: 'yes', currency: 'XRP', issuer: null } }), /refund\.asset\.native/],
      [payload({ booking: { booked_at: '1800000101', note: null } }), /refund\.booking\.booked_at/],
      [payload({ findings: null }), /refund\.findings is not a list/],
      [payload({ findings: [{ code: 'duplicate' }] }), /refund\.findings\[0\]\.hash/],
      [payload({ status: 'executed' }), /refund\.execution is not present for a refund that is executed/],
      [payload({ execution: { hash: EXECUTION, delivered_amount: '10', matched_by: 'reference', deviations: [] } }), /refund\.execution is not null for a refund that is awaiting_execution/],
    ];
    for (const [raw, says] of broken) {
      expect(() => readRefundRecord(raw)).toThrow(says);
      expect(() => readRefundRecord(raw)).toThrow(RefundPayloadError);
    }
  });

  it('has a payment request beside it while the refund awaits execution, and only then', () => {
    expect(readRefundView({ refund: payload(), paymentUri: URI }).paymentUri).toBe(URI);
    expect(readRefundView({ refund: executed(), paymentUri: null }).paymentUri).toBeNull();
    expect(() => readRefundView({ refund: payload(), paymentUri: null })).toThrow(/paymentUri is not a request for a refund that is awaiting_execution/);
    expect(() => readRefundView({ refund: executed(), paymentUri: URI })).toThrow(/paymentUri is not null for a refund that is executed/);
    expect(() => readRefundView({ refund: payload() })).toThrow(/paymentUri is not present/);
  });

  it('reads notices, with PHP\'s empty context', () => {
    expect(readNotices([{ code: 'duplicate_open_refund', blocks: true, context: [] }, { code: 'paid_before', blocks: false, context: { hash: EXECUTION } }])).toEqual([
      { code: 'duplicate_open_refund', blocks: true, context: {} },
      { code: 'paid_before', blocks: false, context: { hash: EXECUTION } },
    ]);
    expect(() => readNotices([{ code: 'x', blocks: 'yes', context: [] }])).toThrow(/notices\[0\]\.blocks/);
    expect(() => readNotices({})).toThrow(/notices is not a list/);
  });

  it('reads a preview, and refuses one that says "allowed" beside a notice that blocks', () => {
    const preview = { allowed: false, notices: [{ code: 'purpose_not_allowed', blocks: true, context: [] }], amount: null, limit: null, destination: CUSTOMER, destination_tag: null, destination_origin: 'sender', paying_account: MERCHANT, needs_own_wallet_confirmation: true, source_tag: null };
    expect(readPreview(preview)).toEqual({ allowed: false, notices: [{ code: 'purpose_not_allowed', blocks: true, context: {} }], amount: null, destination: CUSTOMER, destinationTag: null, sourceTag: null });
    // A source tag is shown as a question to ask, beside a refund that carries none.
    expect(readPreview({ ...preview, source_tag: '4711' })).toMatchObject({ destinationTag: null, sourceTag: '4711' });
    const { source_tag: _left, ...older } = preview;
    expect(() => readPreview(older)).toThrow(/preview\.source_tag is not a text/);
    expect(readPreview({ ...preview, allowed: true, notices: [], amount: { value: '10', currency: null, issuer: null } }).amount).toBe('10');
    expect(() => readPreview({ ...preview, allowed: true })).toThrow(/preview\.allowed/);
    expect(() => readPreview({ ...preview, notices: [] })).toThrow(/preview\.allowed/);
  });
});

/** The list of received payments, as ReceivedPaymentsController answers it. */
const list = (refunds: unknown = { refunded: '0', pending: '10', refundable: '30', limits: { order_refund: '30' }, requests: [{ refund: payload(), paymentUri: URI }] }): unknown => ({
  transactions: [{
    orderTransactionId: TRANSACTION, state: 'paid', stateName: 'Paid', unreadable: false, quoteCurrency: 'EUR', explorerBase: 'https://testnet.xrpl.org/transactions/', chain: 'XRPL', network: 'testnet', asset: 'XRP', amountRequested: '40', issuer: null,
    refundsUnreadable: false, refunds: { received: '40', credited: '40', surplus: '0', surplusReturnable: '0', orderRefunded: '0', orderRefundState: 'none' },
    payments: [{ id: SOURCE, sender: CUSTOMER, amount: { value: '40', asset: 'XRP', issuer: null }, quotedAsset: true, hash: SOURCE, ledgerIndex: 4000, date: '2026-12-05T10:00:00+00:00', explorerUrl: 'https://testnet.xrpl.org/transactions/' + SOURCE, refunds }],
  }],
});

describe('Shopware\'s list of received payments', () => {
  it('gives each payment with what can go back, its refunds, and the order transaction it arrived on', () => {
    const { payments, transactionByHash } = readShopwareReceivedPayments(list());

    expect(payments).toEqual([{ hash: SOURCE, sender: CUSTOMER, amount: '40', asset: 'XRP', quotedAsset: true, limits: { order_refund: '30' }, refunds: [{ ...readRefundRecord(payload()), paymentUri: URI }] }]);
    expect([...transactionByHash]).toEqual([[SOURCE, TRANSACTION]]);
  });

  it('lists a closed refund without a payment request, and holds the listed pair to the same rule as a refund route\'s answer', () => {
    const closed = readShopwareReceivedPayments(list({ refunded: '9', pending: '0', refundable: '31', limits: { order_refund: '31' }, requests: [{ refund: executed(), paymentUri: null }] }));
    expect(closed.payments[0].refunds[0]).toMatchObject({ status: 'executed', paymentUri: null, bookedAt: 1_800_000_101 });

    const open = { refunded: '0', pending: '10', refundable: '30', limits: {}, requests: [{ refund: payload(), paymentUri: null }] };
    expect(() => readShopwareReceivedPayments(list(open))).toThrow(/paymentUri is not a request for a refund that is awaiting_execution/);
  });

  it('still reads the list of the first refund routes, which had the bare payload', () => {
    const { payments } = readShopwareReceivedPayments(list({ refunded: '0', pending: '10', refundable: '30', limits: { order_refund: '30' }, requests: [payload()] }));

    expect(payments[0].refunds).toEqual([readRefundRecord(payload())]);
    expect('paymentUri' in payments[0].refunds[0]).toBe(false);
  });

  it('has nothing to give back for a payment the core does not count', () => {
    expect(readShopwareReceivedPayments(list(null)).payments[0]).toMatchObject({ limits: {}, refunds: [] });
  });

  it('skips the case for a plugin that lists no refunds yet', () => {
    const before = list() as { transactions: { payments: Record<string, unknown>[] }[] };
    delete before.transactions[0].payments[0].refunds;
    expect(() => readShopwareReceivedPayments(before)).toThrow(CaseSkipped);
  });

  it('stops on a refund table the shop could not read, and on a list that is not one', () => {
    const unreadable = list() as { transactions: Record<string, unknown>[] };
    unreadable.transactions[0].refundsUnreadable = true;
    expect(() => readShopwareReceivedPayments(unreadable)).toThrow(/could not read its refund table/);
    expect(() => readShopwareReceivedPayments({ error: 'order_not_found' })).toThrow(/transactions is not a list/);
  });
});

describe('the body of a refund request', () => {
  it('sends what was asked as text and a confirmation as a boolean, and nothing that was not asked', () => {
    expect(refundAskBody(TRANSACTION, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10', ownWalletConfirmed: true })).toEqual({ orderTransactionId: TRANSACTION, sourceHash: SOURCE, purpose: 'order_refund', amount: '10', ownWalletConfirmed: true });
    expect(refundAskBody(TRANSACTION, { sourceHash: SOURCE, purpose: 'surplus_return', everything: true, ownWalletConfirmed: false })).toEqual({ orderTransactionId: TRANSACTION, sourceHash: SOURCE, purpose: 'surplus_return', everything: true });
    expect(refundAskBody(TRANSACTION, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10', destination: CUSTOMER, destinationTag: '7', destinationTagRepeat: '7', reason: 'r' })).toMatchObject({ destination: CUSTOMER, destinationTag: '7', destinationTagRepeat: '7', reason: 'r' });
  });
});

describe('the refund notice on a payment page', () => {
  it('is read from the element that stands in for the payment request', () => {
    expect(readRefundNotice('<div class="ld-page"><section data-ld-refund-notice="open"></section></div>')).toBe('open');
    expect(readRefundNotice('<div class="ld-page"><section data-ld-refund-notice="executed"></section></div>')).toBe('executed');
    expect(readRefundNotice('<div class="ld-page" data-ld-page="true" data-ld-state="partial"></div>')).toBeNull();
    expect(readRefundNotice('<section data-ld-refund-notice="maybe"></section>')).toBeNull();
  });

  it('is no notice on a page that also starts the payment script', () => {
    expect(readRefundNotice('<div class="ld-page" data-ld-page="true"><section data-ld-refund-notice="open"></section></div>')).toBeNull();
  });
});

/**
 * The driver against a server that answers as the plugin's admin routes do
 * (src/Api/RefundController.php, ReceivedPaymentsController.php): the paths, the methods, the
 * login as a user, what is sent, and what each answer becomes.
 */
describe('the Shopware driver and the refund routes', () => {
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
      if (path === '/api/oauth/token') {
        logins.push(JSON.parse(text));
        return send(200, { access_token: 'token-of-the-test' });
      }
      calls.push({ method: request.method ?? '', path, body: text === '' ? undefined : JSON.parse(text), authorization: request.headers.authorization });
      const answer = answers[`${request.method} ${path}`];
      return answer ? send(answer.status, answer.body) : send(404, { errors: [{ status: '404', code: 'FRAMEWORK__ROUTE_NOT_FOUND' }] });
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
    answers = { [`GET /api/_action/ledger-direct/order/${ORDER.id}/payments`]: { status: 200, body: list() } };
  });

  const driver = (): ShopwareDriver => new ShopwareDriver({ baseUrl, accessKey: 'unused', adminUser: 'clerk', adminPassword: 'not-a-real-password' });

  it('logs in as a user with a password, never with an integration\'s key', async () => {
    await driver().receivedPayments(ORDER);

    expect(logins).toEqual([{ grant_type: 'password', client_id: 'administration', scopes: 'write', username: 'clerk', password: 'not-a-real-password' }]);
    expect(calls[0].authorization).toBe('Bearer token-of-the-test');
  });

  it('lists the received payments from the shop\'s tables, and asks the ledger first only for a refresh', async () => {
    answers[`POST /api/_action/ledger-direct/order/${ORDER.id}/payments/refresh`] = { status: 200, body: { ...(list() as object), sync: 'synced' } };
    const shop = driver();

    expect((await shop.receivedPayments(ORDER))[0].hash).toBe(SOURCE);
    expect((await shop.receivedPayments(ORDER, { refresh: true }))[0].hash).toBe(SOURCE);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /api/_action/ledger-direct/order/${ORDER.id}/payments`, `POST /api/_action/ledger-direct/order/${ORDER.id}/payments/refresh`]);
  });

  it('does not take a refresh that could not read the ledger for a current list', async () => {
    answers[`POST /api/_action/ledger-direct/order/${ORDER.id}/payments/refresh`] = { status: 200, body: { ...(list() as object), sync: 'failed' } };

    await expect(driver().receivedPayments(ORDER, { refresh: true })).rejects.toThrow(/could not read the ledger for the refresh/);
  });

  it('creates a refund for the order transaction the payment arrived on, with typed values as text', async () => {
    answers['POST /api/_action/ledger-direct/refund'] = { status: 201, body: { refund: payload(), paymentUri: URI } };

    const answer = await driver().createRefund(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10', ownWalletConfirmed: true });

    expect(answer.refund).toMatchObject({ id: REFUND_ID, status: 'awaiting_execution', paymentUri: URI, reference: REFERENCE });
    const create = calls.find((c) => c.path === '/api/_action/ledger-direct/refund')!;
    expect(create.method).toBe('POST');
    expect(create.body).toEqual({ orderTransactionId: TRANSACTION, sourceHash: SOURCE, purpose: 'order_refund', amount: '10', ownWalletConfirmed: true });
    expect(typeof (create.body as { amount: unknown }).amount).toBe('string');
  });

  it('hands back the core\'s reasons when a refund is refused, and fails on any other answer', async () => {
    const shop = driver();
    answers['POST /api/_action/ledger-direct/refund'] = { status: 422, body: { error: 'refund_refused', notices: [{ code: 'duplicate_open_refund', blocks: true, context: [] }] } };
    expect(await shop.createRefund(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10' })).toEqual({ refused: [{ code: 'duplicate_open_refund', blocks: true, context: {} }] });

    answers['POST /api/_action/ledger-direct/refund'] = { status: 403, body: { error: 'user_required' } };
    await expect(shop.createRefund(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10' })).rejects.toThrow(/creating the refund answered 403: user_required/);

    answers['POST /api/_action/ledger-direct/refund'] = { status: 400, body: { error: 'invalid_request', field: 'amount' } };
    await expect(shop.createRefund(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10' })).rejects.toThrow(/answered 400: invalid_request \(amount\)/);

    answers['POST /api/_action/ledger-direct/refund'] = { status: 200, body: { refund: payload(), paymentUri: URI } };
    await expect(shop.createRefund(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', amount: '10' })).rejects.toThrow(/creating the refund answered 200/);
  });

  it('does not create a refund for a payment the order did not receive', async () => {
    await expect(driver().createRefund(ORDER, { sourceHash: 'FF'.repeat(32), purpose: 'order_refund', amount: '10' })).rejects.toThrow(/order 10042 has no received payment/);
    expect(calls.some((c) => c.path === '/api/_action/ledger-direct/refund')).toBe(false);
  });

  it('previews without creating', async () => {
    answers['POST /api/_action/ledger-direct/refund/preview'] = { status: 200, body: { preview: { allowed: true, notices: [{ code: 'paid_before', blocks: false, context: { hash: EXECUTION } }], amount: { value: '10', currency: null, issuer: null }, limit: '30', destination: CUSTOMER, destination_tag: null, destination_origin: 'sender', paying_account: MERCHANT, needs_own_wallet_confirmation: true, source_tag: null } } };

    // The create route would answer: a preview that also created would not be stopped by the server.
    answers['POST /api/_action/ledger-direct/refund'] = { status: 201, body: { refund: payload(), paymentUri: URI } };

    const preview = await driver().refundPreview(ORDER, { sourceHash: SOURCE, purpose: 'order_refund', everything: true });

    expect(preview).toEqual({ allowed: true, notices: [{ code: 'paid_before', blocks: false, context: { hash: EXECUTION } }], amount: '10', destination: CUSTOMER, destinationTag: null, sourceTag: null });
    expect(calls.find((c) => c.path.endsWith('/preview'))!.body).toEqual({ orderTransactionId: TRANSACTION, sourceHash: SOURCE, purpose: 'order_refund', everything: true });
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/api/_action/ledger-direct/refund/preview']);
  });

  it('reads a refund with what the look at the ledger was, cancels with what became of it, and names a transaction', async () => {
    answers[`GET /api/_action/ledger-direct/refund/${REFUND_ID}`] = { status: 200, body: { refund: payload(), paymentUri: URI, sync: 'throttled' } };
    answers[`POST /api/_action/ledger-direct/refund/${REFUND_ID}/cancel`] = { status: 200, body: { refund: payload({ status: 'cancelled', closed_at: 1_800_000_200 }), paymentUri: null, outcome: 'cancelled' } };
    answers[`POST /api/_action/ledger-direct/refund/${REFUND_ID}/attach`] = { status: 200, body: { refund: executed(), paymentUri: null } };
    const shop = driver();

    expect(await shop.refundStatus(REFUND_ID)).toMatchObject({ sync: 'throttled', refund: { status: 'awaiting_execution', paymentUri: URI } });
    expect(await shop.cancelRefund(REFUND_ID)).toMatchObject({ outcome: 'cancelled', refund: { status: 'cancelled', paymentUri: null } });
    expect((await shop.attachRefundHash(REFUND_ID, EXECUTION)).refund).toMatchObject({ status: 'executed', execution: { hash: EXECUTION, matchedBy: 'attached' } });

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /api/_action/ledger-direct/refund/${REFUND_ID}`, `POST /api/_action/ledger-direct/refund/${REFUND_ID}/cancel`, `POST /api/_action/ledger-direct/refund/${REFUND_ID}/attach`]);
    expect(calls[2].body).toEqual({ hash: EXECUTION });
  });

  it('hands back the reason when a named transaction is refused', async () => {
    answers[`POST /api/_action/ledger-direct/refund/${REFUND_ID}/attach`] = { status: 422, body: { error: 'refund_refused', notices: [{ code: 'transaction_mismatch', blocks: true, context: { field: 'destination' } }] } };

    expect(await driver().attachRefundHash(REFUND_ID, EXECUTION)).toEqual({ refused: [{ code: 'transaction_mismatch', blocks: true, context: { field: 'destination' } }] });
  });

  it('reads the notice from the order\'s payment page, opened with the order\'s code', async () => {
    answers[`GET /ledger-direct/payment/${ORDER.id}?deepLinkCode=the-code`] = { status: 200, body: '<div class="ld-page"><section data-ld-refund-notice="executed"></section></div>' };
    const shop = driver();

    expect(await shop.refundNotice(ORDER)).toBe('executed');

    answers[`GET /ledger-direct/payment/${ORDER.id}?deepLinkCode=the-code`] = { status: 200, body: '<div class="ld-page" data-ld-page="true" data-ld-state="partial"></div>' };
    expect(await shop.refundNotice(ORDER)).toBeNull();
    // A page that sends the customer on shows no notice, whatever the redirect's body says.
    answers[`GET /ledger-direct/payment/${ORDER.id}?deepLinkCode=the-code`] = { status: 302, body: '<section data-ld-refund-notice="open"></section>' };
    expect(await shop.refundNotice(ORDER)).toBeNull();
  });

  it('skips the case on a plugin without the refund routes, and fails on the routes\' own "not found"', async () => {
    const shop = driver();
    await expect(shop.refundStatus(REFUND_ID)).rejects.toThrow(CaseSkipped);

    answers[`GET /api/_action/ledger-direct/refund/${REFUND_ID}`] = { status: 404, body: { error: 'refund_not_found' } };
    await expect(shop.refundStatus(REFUND_ID)).rejects.toThrow(/reading the refund answered 404: refund_not_found/);
    await expect(shop.refundStatus(REFUND_ID)).rejects.not.toThrow(CaseSkipped);
  });
});
