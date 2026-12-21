import type { Client, SubmittableTransaction, TxResponse, Wallet } from 'xrpl';

/**
 * Signs, submits and waits for one transaction, the way `client.submitAndWait()` does,
 * with one difference: a sequence number another sender took first is retried.
 *
 * Every plugin repository's e2e run pays from the same CI treasury. Two runs that
 * autofill at the same moment get the same `Sequence`; the second submit then answers
 * `tefPAST_SEQ`. `submitAndWait()` waits for the transaction's LastLedgerSequence to
 * pass and only then throws, so the run lost a minute and the payment.
 *
 * `tefPAST_SEQ` only says that the node has seen the sequence used, not by whom. On the
 * Xahau testnet the transaction that used it was once our own (21.12.2026: two payments
 * from one call, the half payment of PS-03 sent twice). So before a fresh autofill (the
 * next free sequence, a new LastLedgerSequence) and a new signature, a validated ledger
 * decides: our hash there means our transaction applied, and it is waited for and
 * returned; another transaction with our sequence means it can never apply, and it is
 * resubmitted. Until one of the two shows, it is looked for again, at most until our
 * LastLedgerSequence has passed; after that it can no longer apply either.
 *
 * Only `tefPAST_SEQ` is retried. `terPRE_SEQ` (a sequence ahead of the account) is held
 * by rippled and can still apply once the gap closes; resubmitting it could pay twice.
 * It is waited for, as every other non-tem, non-tef preliminary result.
 */
export const RETRYABLE_RESULT = 'tefPAST_SEQ';
const ATTEMPTS = 3;
const POLL_MS = 1000;

export class SubmitError extends Error {
  constructor(message: string, readonly preliminary?: string) {
    super(message);
    this.name = 'SubmitError';
  }
}

export interface SubmitOptions {
  /** Submissions at most, the first one included. */
  attempts?: number;
  pollMs?: number;
  log?: (line: string) => void;
}

export async function submitWithRetry(client: Client, wallet: Wallet, tx: SubmittableTransaction, options: SubmitOptions = {}): Promise<TxResponse> {
  const attempts = options.attempts ?? ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    // A copy per attempt: autofill writes Sequence, Fee and LastLedgerSequence into the object.
    // The sequence autofill hands out is still free in this ledger: whatever uses it lies after.
    const freeAt = await client.getLedgerIndex();
    const prepared = await client.autofill({ ...tx });
    const signed = wallet.sign(prepared);
    const submitted = await client.request({ command: 'submit', tx_blob: signed.tx_blob });
    const preliminary = submitted.result.engine_result;
    if (preliminary === RETRYABLE_RESULT && prepared.LastLedgerSequence !== undefined) {
      const pollMs = options.pollMs ?? POLL_MS;
      const taken = await whoUsedTheSequence(client, wallet.classicAddress, prepared.Sequence, signed.hash, { freeAt, last: prepared.LastLedgerSequence }, pollMs);
      if (taken.by === 'ours') {
        options.log?.(`sequence ${prepared.Sequence} answered ${preliminary}, but the transaction that used it is ours (${signed.hash}); not resubmitted`);
        return taken.validated ?? waitForValidation(client, signed.hash, prepared.LastLedgerSequence, preliminary, pollMs);
      }
      if (attempt < attempts) {
        options.log?.(`sequence ${prepared.Sequence} was taken by another transaction (${preliminary}); resubmitting with a fresh one (attempt ${attempt + 1} of ${attempts})`);
        continue;
      }
    }
    if (preliminary.startsWith('tem') || preliminary.startsWith('tef')) {
      throw new SubmitError(`Transaction failed, ${preliminary}: ${submitted.result.engine_result_message}`, preliminary);
    }
    if (prepared.LastLedgerSequence === undefined) throw new SubmitError('autofill set no LastLedgerSequence; refusing to wait without a bound', preliminary);
    return waitForValidation(client, signed.hash, prepared.LastLedgerSequence, preliminary, options.pollMs ?? POLL_MS);
  }
}

/** Ours comes with its validated answer when the lookup that found it already has one. */
type SequenceUser = { by: 'ours'; validated?: TxResponse } | { by: 'another' };

/**
 * Which transaction used `sequence` of `account`: ours (`hash`) or another one, read from
 * validated ledgers only, from `ledgers.freeAt` (the sequence was still free there) on. Looked
 * for again every `pollMs` until one of them shows; once `ledgers.last` has passed without ours,
 * ours can no longer apply.
 */
async function whoUsedTheSequence(client: Client, account: string, sequence: number | undefined, hash: string, ledgers: { freeAt: number; last: number }, pollMs: number): Promise<SequenceUser> {
  for (;;) {
    const ours = await lookup(client, hash);
    if (ours?.result.validated) return { by: 'ours', validated: ours };
    const used = await validatedHashWithSequence(client, account, sequence, ledgers.freeAt);
    if (used !== undefined) return used === hash ? { by: 'ours' } : { by: 'another' };
    if ((await client.getLedgerIndex()) > ledgers.last) {
      const last = await lookup(client, hash);
      return last?.result.validated ? { by: 'ours', validated: last } : { by: 'another' };
    }
    await sleep(pollMs);
  }
}

interface SentFields { Account?: string; Sequence?: number; hash?: string }

/**
 * The hash of the validated transaction `account` sent with this sequence, in its history from
 * ledger `since` on, page by page to the end. `account_tx` also lists what others sent to the
 * account; their sequences are their own.
 */
async function validatedHashWithSequence(client: Client, account: string, sequence: number | undefined, since: number): Promise<string | undefined> {
  if (sequence === undefined) return undefined;
  let marker: unknown;
  do {
    const answer = await client.request({ command: 'account_tx', account, ledger_index_min: since, ledger_index_max: -1, limit: 200, forward: false, ...(marker === undefined ? {} : { marker }) });
    for (const raw of answer.result.transactions as unknown[]) {
      const e = raw as { hash?: string; validated?: boolean; tx_json?: SentFields; tx?: SentFields };
      const tx = e.tx_json ?? e.tx;
      if (e.validated === true && tx?.Account === account && tx.Sequence === sequence) return String(e.hash ?? tx.hash ?? '');
    }
    marker = answer.result.marker;
  } while (marker !== undefined);
  return undefined;
}

/**
 * Polls until the transaction is in a validated ledger, or its LastLedgerSequence has
 * passed. The last lookup comes after the ledger check, so a transaction validated in
 * exactly LastLedgerSequence is not reported as lost.
 */
async function waitForValidation(client: Client, hash: string, lastLedger: number, preliminary: string, pollMs: number): Promise<TxResponse> {
  for (;;) {
    await sleep(pollMs);
    const found = await lookup(client, hash);
    if (found?.result.validated) return found;
    if ((await client.getLedgerIndex()) > lastLedger) {
      const last = await lookup(client, hash);
      if (last?.result.validated) return last;
      throw new SubmitError(`${hash} was not validated by ledger ${lastLedger} (preliminary result ${preliminary})`, preliminary);
    }
  }
}

async function lookup(client: Client, hash: string): Promise<TxResponse | undefined> {
  try {
    return await client.request({ command: 'tx', transaction: hash });
  } catch (error) {
    const code = (error as { data?: { error?: string } }).data?.error;
    if (code === 'txnNotFound') return undefined;
    throw error;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
