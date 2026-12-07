import { STATES, type State } from '../cases/catalogue.js';
import type { StatusPayload } from './driver.js';

/**
 * The reader of the payment status, as every plugin serializes the core's `PaymentStatus::toArray()`
 * and appends what only it knows (`redirect`, Shopware's `hash`): core INVARIANTS.md, "Payment status".
 *
 * Two schemas are read, because the plugins move to a new core one by one:
 *
 * - **1** (core up to 0.13): five states, seven keys.
 * - **2** (core 0.14): a sixth state `refund` and an eighth key `refund`, `open` or `executed` in that
 *   state and null in every other.
 *
 * Every key of the schema is always present; a key a state does not use is null. A schema-1 answer
 * that carries the key `refund` or the state `refund` is wrong, and so is a schema-2 answer without
 * the key. The order of the keys is not checked. What follows the contract's keys is the plugin's.
 *
 * Strict on purpose, like drivers/refund.ts: a case fails on a payload that breaks the contract, with
 * the field's name, before it reads a value from it.
 */
export class StatusPayloadError extends Error {
  constructor(field: string, expected: string) {
    super(`status payload: ${field} is not ${expected}`);
    this.name = 'StatusPayloadError';
  }
}

/** The keys of the core's payload, in its order. */
const KEYS_1 = ['schema_version', 'state', 'base_asset', 'amount_requested', 'amount_paid', 'shortfall', 'seconds_left'] as const;

/** What each schema has: its keys and its states. */
export const SCHEMAS = {
  1: { keys: KEYS_1, states: STATES.filter((s) => s !== 'refund') as readonly State[] },
  2: { keys: [...KEYS_1, 'refund'] as const, states: STATES as readonly State[] },
} as const;

/** The fields only some states use, and which: everywhere else they are null. */
const USED_IN: Record<'amount_paid' | 'shortfall' | 'seconds_left' | 'refund', readonly State[]> = {
  amount_paid: ['partial', 'wrong_asset', 'settled', 'refund'],
  shortfall: ['partial', 'wrong_asset'],
  seconds_left: ['waiting'],
  refund: ['refund'],
};

/** The values of `refund` in the state `refund`: the refund that holds the order awaits its payment, or was paid. */
const HOLDS = ['open', 'executed'] as const;

export function readStatus(raw: unknown): StatusPayload {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new StatusPayloadError('the answer', 'an object');
  const payload = raw as Record<string, unknown>;

  const version = payload.schema_version;
  if (version !== 1 && version !== 2) throw new StatusPayloadError('schema_version', '1 or 2');
  const schema = SCHEMAS[version];
  for (const key of schema.keys) {
    if (!(key in payload)) throw new StatusPayloadError(key, `present (schema ${version})`);
  }
  if (version === 1 && 'refund' in payload) throw new StatusPayloadError('refund', 'a key of schema 1');

  const state = payload.state;
  if (typeof state !== 'string' || !schema.states.includes(state as State)) {
    throw new StatusPayloadError('state', `one of ${schema.states.join(', ')} (schema ${version})`);
  }
  if (typeof payload.base_asset !== 'string' || payload.base_asset === '') throw new StatusPayloadError('base_asset', 'a text');
  if (payload.seconds_left !== null && typeof payload.seconds_left !== 'number') throw new StatusPayloadError('seconds_left', 'a number or null');

  for (const [field, states] of Object.entries(USED_IN)) {
    if (field in payload && payload[field] !== null && !states.includes(state as State)) {
      throw new StatusPayloadError(field, `null in ${state}`);
    }
  }
  if (state === 'refund' && !(HOLDS as readonly unknown[]).includes(payload.refund)) {
    throw new StatusPayloadError('refund', `${HOLDS.join(' or ')} in refund`);
  }
  if ('redirect' in payload && (typeof payload.redirect !== 'string' || payload.redirect === '')) {
    throw new StatusPayloadError('redirect', 'a text when present');
  }
  return payload as unknown as StatusPayload;
}

/** A status endpoint's body, as text: JSON, and then the contract. */
export function readStatusBody(body: string): StatusPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new StatusPayloadError('the answer', 'JSON');
  }
  return readStatus(parsed);
}
