import { AccountSetAsfFlags, Client, Wallet } from 'xrpl';
import type { AccountSetResult, Balances, ChainAsset, FreshAccount, IncomingPayment, Ledger, PaymentRequest, PaymentResult, SweepResult, WithdrawnAsset } from '../chain.js';
import { checkIssuers, judgeIssuers } from './reset.js';
import { submitWithRetry } from './submit.js';
import { parseXrplIncoming } from './incoming.js';
import { requireDestinationTagTransaction, trustlineRemovalTransaction } from './account.js';
import { pay, type PaymentRequest as XrplPaymentRequest } from './payments.js';
import { XRPL, type XrplProfile } from './profile.js';
import { sweep } from './sweep.js';
import { balances, createFresh, faucet, walletFromSeed } from './wallets.js';

/**
 * An XRPL-protocol testnet behind the chain contract: the XRP Ledger by default,
 * Xahau with its profile. Everything below is the same code; only the profile
 * — nodes, faucet, explorer, native asset, issued assets — tells them apart.
 */
export class XrplLedger implements Ledger {
  readonly chain: 'XRPL' | 'XAHAU';
  readonly nativeAsset: string;
  private client?: Client;
  private connecting?: Promise<Client>;
  /** Issued assets taken out after a testnet reset (withdrawMissingIssuers). */
  private readonly withdrawn = new Set<string>();

  /**
   * @param funderSeed the treasury's seed, for a profile whose fresh accounts the treasury opens
   */
  /** When the client was last handed out or last answered the check. */
  private lastUsed = 0;

  /**
   * @param funderSeed the treasury's seed, for a profile whose fresh accounts the treasury opens
   * @param check how long a client may sit unused before it is checked, and how long the check may take
   */
  constructor(
    private readonly profile: XrplProfile = XRPL,
    private readonly funderSeed?: string,
    private readonly check: ConnectionCheck = DEFAULT_CONNECTION_CHECK,
  ) {
    this.chain = profile.chain;
    this.nativeAsset = profile.nativeAsset;
  }

  /**
   * The client is reused across a run, but a socket that sat idle through
   * PS-10's 35-minute wait comes back closed — the first request after it
   * timed out, and PS-11 then found the socket CLOSING. A client that is
   * not connected any more is replaced, not reused.
   *
   * A socket can also still read as connected and answer nothing: after the
   * machine slept, the node has long dropped the connection, the socket has
   * not noticed, and the first request on it runs into its timeout. A client
   * that sat unused for longer than `check.idleMs` is therefore asked for a
   * ping first, and replaced if the answer does not come within `check.answerMs`.
   *
   * Only a client that was connected is ever replaced: one that is still
   * connecting is not stored yet, and every caller in the meantime shares the
   * same attempt (or the same check) instead of aborting its handshake.
   */
  async connect(): Promise<Client> {
    const client = this.client;
    if (client?.isConnected() && this.check.now() - this.lastUsed < this.check.idleMs) {
      this.lastUsed = this.check.now();
      return client;
    }
    this.connecting ??= this.checkOrOpen().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  private async checkOrOpen(): Promise<Client> {
    const client = this.client;
    if (client?.isConnected() && (await answersPing(client, this.check.answerMs))) {
      this.lastUsed = this.check.now();
      return client;
    }
    const opened = await this.open();
    this.lastUsed = this.check.now();
    return opened;
  }

  private async open(): Promise<Client> {
    if (this.client) {
      const stale = this.client;
      this.client = undefined;
      await retireClient(stale);
    }
    const client = new Client(this.profile.ws);
    await client.connect();
    this.client = client;
    return client;
  }

  assets(): ChainAsset[] {
    return [
      { code: this.profile.nativeAsset, native: true },
      ...Object.entries(this.issued()).map(([code, issued]) => ({ code, native: false, issuer: issued.issuer })),
    ];
  }

  /** The profile's issued assets without the withdrawn ones. */
  private issued(): XrplProfile['issued'] {
    return Object.fromEntries(Object.entries(this.profile.issued).filter(([code]) => !this.withdrawn.has(code)));
  }

  async withdrawMissingIssuers(): Promise<WithdrawnAsset[]> {
    const issued = Object.entries(this.profile.issued).map(([code, asset]) => ({ code, issuer: asset.issuer }));
    if (issued.length === 0) return [];
    const judgement = judgeIssuers(await checkIssuers(await this.connect(), issued));
    for (const asset of judgement.withdrawn) this.withdrawn.add(asset.code);
    return judgement.withdrawn;
  }

  async createFresh(options: { trustlines?: boolean } = {}): Promise<FreshAccount> {
    const c = await this.connect();
    const created = await createFresh(c, { ...options, funderSeed: this.funderSeed }, { ...this.profile, issued: this.issued() });
    return { address: created.wallet.classicAddress, seed: created.wallet.seed!, trustlines: created.trustlines };
  }

  async fund(address: string): Promise<{ address: string; amount: string }> {
    const r = await faucet(address, this.profile.faucet);
    return { address: r.address, amount: String(r.amount) };
  }

  async balances(address: string): Promise<Balances> {
    const c = await this.connect();
    const b = await balances(c, address, this.profile);
    return { address: b.address, native: b.xrp, tokens: { ...b.tokens }, trustlines: [...b.trustlines] };
  }

  async pay(request: PaymentRequest): Promise<PaymentResult> {
    if (!this.assets().some((a) => a.code === request.asset)) throw new Error(`${this.chain}: unknown asset ${request.asset}`);
    // Read before anything is asked of the network: a request that does not read is refused, not sent in part.
    const xrplRequest = xrplPaymentRequest(request);
    return pay(await this.connect(), xrplRequest, this.profile);
  }

  async sweep(seed: string, to: string): Promise<SweepResult> {
    return sweep(await this.connect(), seed, to, undefined, this.profile);
  }

  unfundedAddress(): string {
    return Wallet.generate().classicAddress;
  }

  async requireDepositAuth(seed: string): Promise<AccountSetResult> {
    const wallet = walletFromSeed(seed);
    const answer = await submitWithRetry(await this.connect(), wallet, { TransactionType: 'AccountSet', Account: wallet.classicAddress, SetFlag: AccountSetAsfFlags.asfDepositAuth });
    const meta = answer.result.meta;
    const result = typeof meta === 'object' && meta !== null && 'TransactionResult' in meta ? String(meta.TransactionResult) : 'unknown';
    return { hash: answer.result.hash, result, explorer: this.explorerUrl(answer.result.hash) };
  }

  async requireDestinationTag(seed: string): Promise<AccountSetResult> {
    const wallet = walletFromSeed(seed);
    return this.accountChange(wallet, requireDestinationTagTransaction(wallet.classicAddress));
  }

  async removeTrustline(seed: string, asset: string): Promise<AccountSetResult> {
    const wallet = walletFromSeed(seed);
    return this.accountChange(wallet, trustlineRemovalTransaction(wallet.classicAddress, asset, this.profile));
  }

  private async accountChange(wallet: Wallet, tx: Parameters<typeof submitWithRetry>[2]): Promise<AccountSetResult> {
    const answer = await submitWithRetry(await this.connect(), wallet, tx);
    const meta = answer.result.meta;
    const result = typeof meta === 'object' && meta !== null && 'TransactionResult' in meta ? String(meta.TransactionResult) : 'unknown';
    return { hash: answer.result.hash, result, explorer: this.explorerUrl(answer.result.hash) };
  }

  async incoming(address: string, options: { identifier?: string; limit?: number } = {}): Promise<IncomingPayment[]> {
    const c = await this.connect();
    const answer = await c.request({ command: 'account_tx', account: address, limit: options.limit ?? 50, forward: false });
    const payments = parseXrplIncoming(answer.result.transactions as unknown[], address, this.profile.explorerTx, this.profile);
    return options.identifier === undefined ? payments : payments.filter((p) => p.identifier === options.identifier);
  }

  explorerUrl(hash: string): string {
    return this.profile.explorerTx + hash;
  }

  addressOf(seed: string): string {
    return walletFromSeed(seed).classicAddress;
  }

  async close(): Promise<void> {
    await this.connecting?.catch(() => undefined);
    if (this.client) {
      await this.client.disconnect();
      this.client = undefined;
    }
  }
}

/**
 * A payment as the chain contract asks for it, in the XRPL protocol's terms: the identifier is
 * the destination tag, and the tags are numbers. Every field of the request is carried over;
 * one that is dropped here would be a payment that looks right and proves nothing.
 */
export function xrplPaymentRequest(request: PaymentRequest): XrplPaymentRequest {
  return {
    seed: request.seed,
    to: request.to,
    // "12abc" is no tag, and parseInt would make 12 of it.
    destinationTag: decimalTag(request.identifier, 'payment identifier'),
    amount: request.amount,
    asset: request.asset,
    partial: request.partial,
    sourceTag: decimalTag(request.sourceTag, 'source tag'),
    invoiceId: request.invoiceId,
  };
}

/** A tag as the chain contract carries it, a decimal string, as the number a transaction takes. */
export function decimalTag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d{1,10}$/.test(value)) throw new Error(`a ${name} on the XRP Ledger is a decimal number, got "${value}"`);
  return Number.parseInt(value, 10);
}

/** When XrplLedger.connect() checks a reused client, and how long it waits for the answer. */
export interface ConnectionCheck {
  /** A client unused for this long is asked for a ping before it is handed out again. */
  idleMs: number;
  /** A ping not answered within this time counts as a dead connection. */
  answerMs: number;
  now: () => number;
}

/**
 * A minute unused: a run that asks the ledger more often than that is not slowed down, and one
 * ping after a longer wait costs well under a second on the testnets.
 */
export const DEFAULT_CONNECTION_CHECK: ConnectionCheck = { idleMs: 60_000, answerMs: 5_000, now: Date.now };

/**
 * Whether the client's node answers a ping within `answerMs`. A ping that is still open when the
 * time is up is left to xrpl.js's own timeout; its rejection is caught here.
 */
export async function answersPing(client: Client, answerMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), answerMs)));
  const answered = client.request({ command: 'ping' }).then(
    () => true,
    () => false,
  );
  try {
    return await Promise.race([answered, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lets go of a client whose socket died, for good.
 *
 * A socket that is already CLOSING is not closed again by disconnect(), which
 * only clears the timers and waits for the close. Two ways bring the discarded
 * client back with a socket and a heartbeat nobody closes:
 * - the close comes with a code other than xrpl.js's intentional 4000, and the
 *   connection schedules a reconnect after the timers were cleared; it
 *   announces that with 'reconnecting' just before the timer is set, and a
 *   disconnect() on the next turn cancels it;
 * - xrpl.js is already inside reconnect() (a failed heartbeat): it waits for
 *   the same close and then connects again, past any timer. That connection
 *   announces itself with 'connected' and is closed again at once, with 4000,
 *   which never reconnects.
 *
 * The wait for the close is bounded: ws gives up on a closing socket after 30 s
 * by itself, longer than a run should stand still. A close that comes later is
 * still caught by the listener.
 */
export async function retireClient(stale: Client, waitMs = 5000): Promise<void> {
  const keepDown = (): void => void setImmediate(() => void stale.disconnect().catch(() => undefined));
  stale.connection.on('reconnecting', keepDown);
  stale.connection.on('connected', keepDown);
  let timer: NodeJS.Timeout | undefined;
  const bounded = new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)));
  await Promise.race([stale.disconnect().catch(() => undefined), bounded]);
  clearTimeout(timer);
}
