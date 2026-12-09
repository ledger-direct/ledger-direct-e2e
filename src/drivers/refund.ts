import type { RefundNotice, RefundPreviewView, RefundRecord, RefundView } from './driver.js';

/**
 * Readers for what the core says about a refund, as every plugin hands it on unchanged:
 * `Refund::toArray()`, `RefundPreview::toArray()` and `RefundNotice::toArray()` in
 * hardcastle/ledger-direct-core (INVARIANTS.md, "Refund").
 *
 * Strict on purpose. A field that is missing or of another type is a contract that moved,
 * and a case must fail on that with the field's name: a reader that fills in a default
 * would let a refund pass whose record says nothing.
 */
export class RefundPayloadError extends Error {
  constructor(field: string, expected: string) {
    super(`refund payload: ${field} is not ${expected}`);
    this.name = 'RefundPayloadError';
  }
}

const STATUSES = ['awaiting_execution', 'executed', 'cancelled'] as const;
const ORIGINS = ['sender', 'stated'] as const;

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RefundPayloadError(field, 'an object');
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw new RefundPayloadError(field, 'a text');
  return value;
}

function textOrNull(value: unknown, field: string): string | null {
  return value === null ? null : text(value, field);
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new RefundPayloadError(field, 'a list');
  return value;
}

/** The refund as the core's status payload carries it. */
export function readRefundRecord(raw: unknown): RefundRecord {
  const refund = object(raw, 'refund');
  const status = text(refund.status, 'refund.status');
  if (!(STATUSES as readonly string[]).includes(status)) throw new RefundPayloadError('refund.status', `one of ${STATUSES.join(', ')}`);
  const asset = object(refund.asset, 'refund.asset');
  if (typeof asset.native !== 'boolean') throw new RefundPayloadError('refund.asset.native', 'a boolean');
  const destination = object(refund.destination, 'refund.destination');
  const origin = text(destination.origin, 'refund.destination.origin');
  if (!(ORIGINS as readonly string[]).includes(origin)) throw new RefundPayloadError('refund.destination.origin', `one of ${ORIGINS.join(', ')}`);
  const booking = object(refund.booking, 'refund.booking');
  if (booking.booked_at !== null && typeof booking.booked_at !== 'number') throw new RefundPayloadError('refund.booking.booked_at', 'a number or null');

  let execution: RefundRecord['execution'] = null;
  if (refund.execution !== null) {
    const e = object(refund.execution, 'refund.execution');
    execution = {
      hash: text(e.hash, 'refund.execution.hash'),
      deliveredAmount: textOrNull(e.delivered_amount, 'refund.execution.delivered_amount'),
      matchedBy: text(e.matched_by, 'refund.execution.matched_by'),
      deviations: list(e.deviations, 'refund.execution.deviations').map((d, i) => text(d, `refund.execution.deviations[${i}]`)),
    };
  }
  // The status and the execution say the same thing, or the record is not one to build on.
  if ((status === 'executed') !== (execution !== null)) throw new RefundPayloadError('refund.execution', `${status === 'executed' ? 'present' : 'null'} for a refund that is ${status}`);

  return {
    id: text(refund.id, 'refund.id'),
    status: status as RefundRecord['status'],
    purpose: text(refund.purpose, 'refund.purpose'),
    amount: text(refund.amount, 'refund.amount'),
    asset: { native: asset.native, currency: text(asset.currency, 'refund.asset.currency'), issuer: textOrNull(asset.issuer, 'refund.asset.issuer') },
    destination: text(destination.account, 'refund.destination.account'),
    destinationTag: textOrNull(destination.tag, 'refund.destination.tag'),
    destinationOrigin: origin as RefundRecord['destinationOrigin'],
    attestation: textOrNull(destination.attestation, 'refund.destination.attestation'),
    createdBy: textOrNull(refund.created_by, 'refund.created_by'),
    reference: text(refund.reference, 'refund.reference'),
    payingAccount: text(refund.paying_account, 'refund.paying_account'),
    execution,
    bookedAt: booking.booked_at,
    bookingNote: textOrNull(booking.note, 'refund.booking.note'),
    findings: list(refund.findings, 'refund.findings').map((f, i) => {
      const finding = object(f, `refund.findings[${i}]`);
      return { code: text(finding.code, `refund.findings[${i}].code`), hash: text(finding.hash, `refund.findings[${i}].hash`) };
    }),
  };
}

/** What a route about one refund answers: `refund`, the core's payload, and `paymentUri` beside it. */
export function readRefundView(raw: unknown): RefundView {
  const answer = object(raw, 'the answer');
  if (!('paymentUri' in answer)) throw new RefundPayloadError('paymentUri', 'present');
  const view = { ...readRefundRecord(answer.refund), paymentUri: textOrNull(answer.paymentUri, 'paymentUri') };
  // A request is offered for signing while the refund awaits execution, and only then.
  if ((view.status === 'awaiting_execution') !== (view.paymentUri !== null)) {
    throw new RefundPayloadError('paymentUri', `${view.status === 'awaiting_execution' ? 'a request' : 'null'} for a refund that is ${view.status}`);
  }
  return view;
}

export function readNotices(raw: unknown, field = 'notices'): RefundNotice[] {
  return list(raw, field).map((n, i) => {
    const notice = object(n, `${field}[${i}]`);
    if (typeof notice.blocks !== 'boolean') throw new RefundPayloadError(`${field}[${i}].blocks`, 'a boolean');
    // PHP writes an empty context as a list.
    const context = Array.isArray(notice.context) && notice.context.length === 0 ? {} : object(notice.context, `${field}[${i}].context`);
    return { code: text(notice.code, `${field}[${i}].code`), blocks: notice.blocks, context };
  });
}

/** The core's preview of a request. */
export function readPreview(raw: unknown): RefundPreviewView {
  const preview = object(raw, 'preview');
  if (typeof preview.allowed !== 'boolean') throw new RefundPayloadError('preview.allowed', 'a boolean');
  const notices = readNotices(preview.notices, 'preview.notices');
  // "Allowed" is the absence of a blocking notice; an answer that says both is not read further.
  if (preview.allowed === notices.some((n) => n.blocks)) throw new RefundPayloadError('preview.allowed', 'the opposite of "a notice blocks"');
  return {
    allowed: preview.allowed,
    notices,
    amount: preview.amount === null ? null : text(object(preview.amount, 'preview.amount').value, 'preview.amount.value'),
    destination: textOrNull(preview.destination, 'preview.destination'),
    destinationTag: textOrNull(preview.destination_tag, 'preview.destination_tag'),
    sourceTag: textOrNull(preview.source_tag, 'preview.source_tag'),
  };
}
