import { describe, expect, it } from 'vitest';
import { hashes, Wallet, type Client, type Payment } from 'xrpl';
import { pay } from '../src/chains/xrpl/payments.js';
import { submitWithRetry, SubmitError } from '../src/chains/xrpl/submit.js';

// Fresh random wallets only — never anything derived from a real seed.
const wallet = Wallet.generate();
const tx: Payment = { TransactionType: 'Payment', Account: wallet.classicAddress, Destination: Wallet.generate().classicAddress, Amount: '1000' };

interface Script {
  /** Preliminary results, one per submit. */
  submits: string[];
  /** Per `tx` lookup: validated or not yet; missing entries mean txnNotFound. */
  lookups?: (boolean | 'missing')[];
  /** Validated ledger index per getLedgerIndex() call, the one before each autofill included. */
  ledgers?: number[];
  /**
   * Per `account_tx` call: the sender's validated transactions. `OURS` stands for the hash of
   * the transaction submitted last. Missing entries mean none.
   */
  accountTx?: (Entry[] | { page: Entry[]; more: true })[];
}

interface Entry { sequence: number; hash: string; account?: string }

/** A stand-in for the parts of xrpl.Client the submit path uses, scripted per test. */
function fakeClient(script: Script) {
  let sequence = 10;
  const calls = { autofill: 0, submit: 0, lookups: 0, accountTx: 0, sequences: [] as number[], hashes: [] as string[], historyFrom: [] as number[], markers: [] as unknown[] };
  const lookups = [...(script.lookups ?? [])];
  const accountTx = [...(script.accountTx ?? [])];
  const ledgers = [...(script.ledgers ?? [])];
  const client = {
    async autofill(t: Payment) {
      calls.autofill += 1;
      const prepared = { ...t, Sequence: sequence++, Fee: '12', LastLedgerSequence: 100 };
      calls.sequences.push(prepared.Sequence);
      return prepared;
    },
    async request(req: { command: string; transaction?: string; tx_blob?: string; ledger_index_min?: number; marker?: unknown }) {
      if (req.command === 'submit') {
        calls.hashes.push(hashes.hashSignedTx(req.tx_blob!));
        const engine = script.submits[calls.submit++];
        return { result: { engine_result: engine, engine_result_message: `message for ${engine}` } };
      }
      if (req.command === 'tx') {
        calls.lookups += 1;
        const next = lookups.shift() ?? 'missing';
        if (next === 'missing') throw Object.assign(new Error('txnNotFound'), { data: { error: 'txnNotFound' } });
        return { result: { hash: req.transaction, validated: next, meta: { TransactionResult: 'tesSUCCESS' } } };
      }
      if (req.command === 'account_tx') {
        calls.accountTx += 1;
        calls.historyFrom.push(req.ledger_index_min!);
        if (req.marker !== undefined) calls.markers.push(req.marker);
        const next = accountTx.shift() ?? [];
        const entries = Array.isArray(next) ? next : next.page;
        const ours = calls.hashes[calls.hashes.length - 1];
        const transactions = entries.map((e) => ({ validated: true, hash: e.hash === 'OURS' ? ours : e.hash, tx_json: { Account: e.account ?? wallet.classicAddress, Sequence: e.sequence } }));
        return { result: Array.isArray(next) ? { transactions } : { transactions, marker: `after-${calls.accountTx}` } };
      }
      throw new Error(`unexpected ${req.command}`);
    },
    async getLedgerIndex() {
      return ledgers.shift() ?? 99;
    },
  };
  return { client: client as unknown as Client, calls };
}

const fast = { pollMs: 0 };

describe('submitWithRetry', () => {
  it('returns the validated transaction', async () => {
    const { client, calls } = fakeClient({ submits: ['tesSUCCESS'], lookups: ['missing', true] });
    const response = await submitWithRetry(client, wallet, tx, fast);
    expect(response.result.validated).toBe(true);
    expect(calls.submit).toBe(1);
  });

  it('resubmits with a fresh sequence when another sender took it (tefPAST_SEQ)', async () => {
    const log: string[] = [];
    const { client, calls } = fakeClient({ submits: ['tefPAST_SEQ', 'tesSUCCESS'], lookups: ['missing', true], accountTx: [[{ sequence: 10, hash: 'OTHER' }]] });
    await submitWithRetry(client, wallet, tx, { ...fast, log: (l) => log.push(l) });
    expect(calls.submit).toBe(2);
    expect(calls.autofill).toBe(2);
    expect(calls.sequences).toEqual([10, 11]);
    expect(log.join('\n')).toContain('sequence 10 was taken by another transaction');
  });

  it('does not resubmit when the transaction that used the sequence is its own (tefPAST_SEQ)', async () => {
    // 21.12.2026 on the Xahau testnet: tefPAST_SEQ answered, the same payment validated anyway.
    const log: string[] = [];
    const { client, calls } = fakeClient({ submits: ['tefPAST_SEQ', 'tesSUCCESS'], lookups: [true, true] });
    const response = await submitWithRetry(client, wallet, tx, { ...fast, log: (l) => log.push(l) });
    expect(calls.submit).toBe(1);
    expect(calls.sequences).toEqual([10]);
    expect(response.result.hash).toBe(calls.hashes[0]);
    expect(log.join('\n')).toContain('is ours');
  });

  it('takes its own transaction from the sender\'s validated ledger history as well', async () => {
    const { client, calls } = fakeClient({ submits: ['tefPAST_SEQ', 'tesSUCCESS'], lookups: ['missing', true], accountTx: [[{ sequence: 10, hash: 'OURS' }]] });
    await submitWithRetry(client, wallet, tx, fast);
    expect(calls.submit).toBe(1);
  });

  it('does not take what another account sent it, with the same sequence number, for the sequence used', async () => {
    const { client, calls } = fakeClient({
      submits: ['tefPAST_SEQ', 'tesSUCCESS'],
      lookups: ['missing', true],
      accountTx: [[{ sequence: 10, hash: 'INCOMING', account: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe' }, { sequence: 10, hash: 'OURS' }]],
    });
    await submitWithRetry(client, wallet, tx, fast);
    expect(calls.submit).toBe(1);
  });

  it('reads the sender\'s history from the ledger the sequence was free in, to its last page', async () => {
    const incoming = Array.from({ length: 20 }, (_, i) => ({ sequence: 900 + i, hash: `IN${i}`, account: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe' }));
    const { client, calls } = fakeClient({
      submits: ['tefPAST_SEQ', 'tesSUCCESS'],
      lookups: ['missing', true],
      ledgers: [80],
      accountTx: [{ page: incoming, more: true }, [{ sequence: 10, hash: 'OTHER' }]],
    });
    await submitWithRetry(client, wallet, tx, fast);
    expect(calls.historyFrom).toEqual([80, 80]);
    expect(calls.markers).toEqual(['after-1']);
    expect(calls.submit).toBe(2);
  });

  it('looks again until a validated ledger shows who used the sequence', async () => {
    const { client, calls } = fakeClient({
      submits: ['tefPAST_SEQ', 'tesSUCCESS'],
      lookups: ['missing', 'missing', true],
      accountTx: [[], [{ sequence: 10, hash: 'OTHER' }]],
    });
    await submitWithRetry(client, wallet, tx, fast);
    expect(calls.accountTx).toBe(2);
    expect(calls.submit).toBe(2);
  });

  it('resubmits once its LastLedgerSequence has passed without its own transaction', async () => {
    const { client, calls } = fakeClient({ submits: ['tefPAST_SEQ', 'tesSUCCESS'], lookups: ['missing', 'missing', true], ledgers: [80, 101] });
    await submitWithRetry(client, wallet, tx, fast);
    expect(calls.submit).toBe(2);
    expect(calls.sequences).toEqual([10, 11]);
  });

  it('gives up after the last attempt and names the result', async () => {
    const { client, calls } = fakeClient({
      submits: ['tefPAST_SEQ', 'tefPAST_SEQ', 'tefPAST_SEQ'],
      lookups: ['missing', 'missing', 'missing'],
      accountTx: [[{ sequence: 10, hash: 'A' }], [{ sequence: 11, hash: 'B' }], [{ sequence: 12, hash: 'C' }]],
    });
    const error = await submitWithRetry(client, wallet, tx, fast).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SubmitError);
    expect((error as SubmitError).preliminary).toBe('tefPAST_SEQ');
    expect(calls.submit).toBe(3);
  });

  it('returns its own transaction when the last attempt answers tefPAST_SEQ and is applied', async () => {
    const { client, calls } = fakeClient({
      submits: ['tefPAST_SEQ', 'tefPAST_SEQ', 'tefPAST_SEQ'],
      lookups: ['missing', 'missing', true],
      accountTx: [[{ sequence: 10, hash: 'A' }], [{ sequence: 11, hash: 'B' }]],
    });
    const response = await submitWithRetry(client, wallet, tx, fast);
    expect(calls.submit).toBe(3);
    expect(response.result.hash).toBe(calls.hashes[2]);
  });

  it('returns the validated answer it already has instead of asking again', async () => {
    const { client, calls } = fakeClient({ submits: ['tefPAST_SEQ'], lookups: [true] });
    const response = await submitWithRetry(client, wallet, tx, fast);
    expect(calls.lookups).toBe(1);
    expect(response.result.hash).toBe(calls.hashes[0]);
  });

  it('never resubmits terPRE_SEQ: rippled may still apply it, a second one could pay twice', async () => {
    const { client, calls } = fakeClient({ submits: ['terPRE_SEQ'], lookups: ['missing', true] });
    const response = await submitWithRetry(client, wallet, tx, fast);
    expect(response.result.validated).toBe(true);
    expect(calls.submit).toBe(1);
  });

  it.each(['temBAD_AMOUNT', 'tefMAX_LEDGER'])('fails at once on %s, without waiting', async (engine) => {
    const { client, calls } = fakeClient({ submits: [engine] });
    await expect(submitWithRetry(client, wallet, tx, fast)).rejects.toThrow(engine);
    expect(calls.submit).toBe(1);
    expect(calls.lookups).toBe(0);
  });

  it('fails once LastLedgerSequence has passed without validation', async () => {
    const { client } = fakeClient({ submits: ['tesSUCCESS'], lookups: ['missing', 'missing'], ledgers: [80, 101] });
    await expect(submitWithRetry(client, wallet, tx, fast)).rejects.toThrow('was not validated by ledger 100');
  });

  it('still finds a transaction validated in exactly LastLedgerSequence', async () => {
    // First lookup misses, the ledger then reads past the bound, the final lookup finds it.
    const { client } = fakeClient({ submits: ['tesSUCCESS'], lookups: ['missing', true], ledgers: [80, 101] });
    const response = await submitWithRetry(client, wallet, tx, fast);
    expect(response.result.validated).toBe(true);
  });
});

describe('pay', () => {
  it('names a resubmission in the error when a later attempt fails', async () => {
    const { client } = fakeClient({ submits: ['tefPAST_SEQ', 'temMALFORMED'], lookups: ['missing'], accountTx: [[{ sequence: 10, hash: 'OTHER' }]] });
    // A seed made up for this test only, held in memory: the fake client sends nothing.
    await expect(pay(client, { seed: wallet.seed!, to: tx.Destination, amount: '0.001', asset: 'XRP' })).rejects.toThrow(/temMALFORMED.*before: sequence 10 was taken by another transaction/);
  });
});
