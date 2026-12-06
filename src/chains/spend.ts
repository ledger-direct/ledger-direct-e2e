import type { AccountSetResult, Authorization, Balances, ChainAsset, ChainId, FreshAccount, IncomingPayment, Ledger, PaymentRequest, PaymentResult, SweepResult, WithdrawnAsset } from './chain.js';

/**
 * The one place every payment passes before it is signed — `ld-e2e pay`, the
 * catalogue (`RunContext.pay()`, so the nightly) and the MCP tools alike.
 *
 * Two limits, both in the asset's own units:
 * - LD_E2E_MAX_PAYMENT caps a single payment (default 50; for XAH, worth about a
 *   cent each, 5 000 — the same few euros).
 * - LD_E2E_RUN_BUDGET caps the sum per process and asset, e.g.
 *   `XRP=15,RLUSD=5,USDC=5`. Once it is set, an asset it does not name has a
 *   budget of zero: a run that pays in something nobody budgeted fails loudly.
 *   Unset, there is no budget (local use as before). For the MCP server the
 *   process is the server start.
 * - LD_E2E_REFUND_RUN_BUDGET is the same for a run of refund cases (useRefundBudget()):
 *   each of those pays twice, the customer and then the merchant, so the budget of a
 *   payment run does not fit it, and a refund run must not get a payment run's room
 *   without anybody saying so. Unset, such a run is under LD_E2E_RUN_BUDGET like any other.
 *
 * A payment counts when it is about to be signed, whatever the ledger makes of
 * it: a rejected payment still left the wallet's intent, and the deliberate
 * wrong ones of the catalogue (PS-04, the partial payments) count like any other.
 * Exceeding a limit is an error, never a question.
 */
export class SpendLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpendLimitError';
  }
}

/** Decimals as integers with 18 places, so sums of 0.81466 never drift. */
const SCALE = 18;

function toUnits(amount: string, label: string): bigint {
  const m = /^\s*(\d+)(?:\.(\d+))?\s*$/.exec(amount);
  if (!m) throw new SpendLimitError(`${label}: "${amount}" is not a non-negative decimal`);
  const fraction = (m[2] ?? '').slice(0, SCALE).padEnd(SCALE, '0');
  return BigInt(m[1]) * 10n ** BigInt(SCALE) + BigInt(fraction);
}

function fromUnits(units: bigint): string {
  const whole = units / 10n ** BigInt(SCALE);
  const fraction = (units % 10n ** BigInt(SCALE)).toString().padStart(SCALE, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

/** The variable a run's budget is read from, and the one a run of refund cases reads first. */
export const RUN_BUDGET_VARIABLE = 'LD_E2E_RUN_BUDGET';
export const REFUND_RUN_BUDGET_VARIABLE = 'LD_E2E_REFUND_RUN_BUDGET';

/** @param variable the variable the text came from, for the message of a text that does not read */
export function parseBudget(spec: string, variable: string = RUN_BUDGET_VARIABLE): Map<string, bigint> {
  const budget = new Map<string, bigint>();
  for (const part of spec.split(',').map((p) => p.trim()).filter(Boolean)) {
    const [asset, amount] = part.split('=').map((s) => s?.trim());
    if (!asset || amount === undefined) throw new SpendLimitError(`${variable}: "${part}" is not ASSET=amount`);
    budget.set(asset.toUpperCase(), toUnits(amount, `${variable} ${asset}`));
  }
  return budget;
}

/** The cap per payment, and the one for an asset whose unit is worth about a cent — the same few euros. */
export const DEFAULT_MAX_PAYMENT = '50';
export const DEFAULT_MAX_PAYMENT_BY_ASSET: Readonly<Record<string, string>> = { XAH: '5000' };

export class SpendGuard {
  private readonly spentUnits = new Map<string, bigint>();
  private readonly maxUnits?: bigint;

  /**
   * @param maxPayment the cap for every asset; undefined keeps the defaults per asset
   * @param budgetVariable the variable the budget came from, named in a refusal
   */
  constructor(
    readonly maxPayment: string | undefined,
    private readonly budget?: Map<string, bigint>,
    private readonly budgetVariable: string = RUN_BUDGET_VARIABLE,
  ) {
    this.maxUnits = maxPayment === undefined ? undefined : toUnits(maxPayment, 'LD_E2E_MAX_PAYMENT');
  }

  /** @param budgetVariable the variable the budget is read from; a refund run names its own */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, budgetVariable: string = RUN_BUDGET_VARIABLE): SpendGuard {
    const budget = env[budgetVariable]?.trim();
    return new SpendGuard(env.LD_E2E_MAX_PAYMENT?.trim() || undefined, budget ? parseBudget(budget, budgetVariable) : undefined, budgetVariable);
  }

  /** The cap for one asset: the configured one, else the asset's default, else the general one. */
  maxPaymentFor(asset: string): string {
    return this.maxPayment ?? DEFAULT_MAX_PAYMENT_BY_ASSET[asset.toUpperCase()] ?? DEFAULT_MAX_PAYMENT;
  }

  /** The cap in words, for a tool description: "50" when configured, else "50 (XAH: 5000)". */
  describeCap(): string {
    if (this.maxPayment !== undefined) return this.maxPayment;
    const perAsset = Object.entries(DEFAULT_MAX_PAYMENT_BY_ASSET).map(([code, cap]) => `${code}: ${cap}`).join(', ');
    return `${DEFAULT_MAX_PAYMENT} (${perAsset})`;
  }

  /** Books a payment or refuses it; nothing is booked when it is refused. */
  charge(asset: string, amount: string): void {
    const code = asset.toUpperCase();
    const units = toUnits(amount, `payment of ${asset}`);
    const max = this.maxUnits ?? toUnits(this.maxPaymentFor(code), 'LD_E2E_MAX_PAYMENT');
    if (units > max) throw new SpendLimitError(`refusing to pay ${amount} ${code}: above LD_E2E_MAX_PAYMENT (${this.maxPaymentFor(code)})`);
    const spent = this.spentUnits.get(code) ?? 0n;
    if (this.budget) {
      const limit = this.budget.get(code);
      if (limit === undefined) throw new SpendLimitError(`refusing to pay ${amount} ${code}: ${this.budgetVariable} names no budget for ${code}`);
      if (spent + units > limit) {
        throw new SpendLimitError(`refusing to pay ${amount} ${code}: the run has spent ${fromUnits(spent)} of its ${fromUnits(limit)} ${code} (${this.budgetVariable})`);
      }
    }
    this.spentUnits.set(code, spent + units);
  }

  /** What this process has paid so far, per asset, and the limits it ran under. */
  summary(): { spent: Record<string, string>; maxPayment: string; budget?: Record<string, string> } {
    const spent = Object.fromEntries([...this.spentUnits].map(([code, units]) => [code, fromUnits(units)]));
    const budget = this.budget ? Object.fromEntries([...this.budget].map(([code, units]) => [code, fromUnits(units)])) : undefined;
    // The cap as it applied: the configured one, else the default of the one asset spent, else the general one.
    const codes = [...this.spentUnits.keys()];
    const maxPayment = this.maxPayment ?? (codes.length === 1 ? this.maxPaymentFor(codes[0]) : DEFAULT_MAX_PAYMENT);
    return { spent, maxPayment, ...(budget ? { budget } : {}) };
  }
}

let processGuard: SpendGuard | undefined;

/** The guard of this process, read from the environment on first use. */
export function spendGuard(): SpendGuard {
  return (processGuard ??= SpendGuard.fromEnv());
}

/**
 * Puts this process under the refund budget, for a run that has refund cases: the guard is
 * then read with LD_E2E_REFUND_RUN_BUDGET where that is set. Where it is not, nothing
 * changes and the run is under LD_E2E_RUN_BUDGET.
 *
 * Before the first ledger is made, and so before anything else asks for the guard: every
 * ledger keeps the guard it was made with, so a guard that exists is not swapped, booked or
 * not; a second one beside it would be a second budget. Calling this later is a mistake in
 * the caller and is refused. A run that is a process of its own does it in one step with
 * its ledger (runner/run.ts, ledgerForRun()); a process that outlives a run (the MCP
 * server) never calls it and keeps the one budget it started with.
 */
export function useRefundBudget(env: NodeJS.ProcessEnv = process.env): void {
  if (!env[REFUND_RUN_BUDGET_VARIABLE]?.trim()) return;
  if (processGuard) throw new Error('this process already has a spend guard, and its ledgers are charged to it: the refund budget has to be chosen before the first ledger is made');
  processGuard = SpendGuard.fromEnv(env, REFUND_RUN_BUDGET_VARIABLE);
}

/** Tests only: forget the process guard, so the next use reads the environment again. */
export function resetSpendGuard(): void {
  processGuard = undefined;
}

/** A ledger whose payments are charged to the guard before the inner ledger signs them. */
export class GuardedLedger implements Ledger {
  /**
   * Passed through uncharged: a sweep pays from the run's throwaway account back to the
   * treasury, it does not spend from the treasury, and it moves about 100 XRP, far above
   * LD_E2E_MAX_PAYMENT. Present only when the inner ledger has it.
   */
  readonly sweep?: (seed: string, to: string) => Promise<SweepResult>;

  /** Neither spends from the treasury; present only when the inner ledger has them. */
  readonly unfundedAddress?: () => string;
  readonly requireDepositAuth?: (seed: string) => Promise<AccountSetResult>;
  readonly requireDestinationTag?: (seed: string) => Promise<AccountSetResult>;
  readonly removeTrustline?: (seed: string, asset: string) => Promise<AccountSetResult>;
  /** Asking for a grant spends nothing; what is paid under it passes pay(). */
  readonly authorize?: (seed: string, announce: (line: string) => void) => Promise<void>;
  readonly authorization?: (seed: string) => Promise<Authorization>;
  /** Reads the network and changes what assets() answers; spends nothing. */
  readonly withdrawMissingIssuers?: () => Promise<WithdrawnAsset[]>;

  constructor(
    private readonly inner: Ledger,
    private readonly guard: SpendGuard,
  ) {
    if (inner.sweep) this.sweep = (seed, to) => inner.sweep!(seed, to);
    if (inner.unfundedAddress) this.unfundedAddress = () => inner.unfundedAddress!();
    if (inner.requireDepositAuth) this.requireDepositAuth = (seed) => inner.requireDepositAuth!(seed);
    if (inner.requireDestinationTag) this.requireDestinationTag = (seed) => inner.requireDestinationTag!(seed);
    if (inner.removeTrustline) this.removeTrustline = (seed, asset) => inner.removeTrustline!(seed, asset);
    if (inner.authorize) this.authorize = (seed, announce) => inner.authorize!(seed, announce);
    if (inner.authorization) this.authorization = (seed) => inner.authorization!(seed);
    if (inner.withdrawMissingIssuers) this.withdrawMissingIssuers = () => inner.withdrawMissingIssuers!();
  }

  get chain(): ChainId {
    return this.inner.chain;
  }

  get nativeAsset(): string {
    return this.inner.nativeAsset;
  }

  get makesAccounts(): boolean | undefined {
    return this.inner.makesAccounts;
  }

  get accountPerQuote(): boolean | undefined {
    return this.inner.accountPerQuote;
  }

  assets(): ChainAsset[] {
    return this.inner.assets();
  }

  createFresh(options?: { trustlines?: boolean }): Promise<FreshAccount> {
    return this.inner.createFresh(options);
  }

  fund(address: string): Promise<{ address: string; amount: string }> {
    return this.inner.fund(address);
  }

  balances(address: string): Promise<Balances> {
    return this.inner.balances(address);
  }

  async pay(request: PaymentRequest): Promise<PaymentResult> {
    this.guard.charge(request.asset, request.amount);
    return this.inner.pay(request);
  }

  /** Reading costs nothing; only pay() passes the guard. */
  incoming(address: string, options?: { identifier?: string; limit?: number }): Promise<IncomingPayment[]> {
    return this.inner.incoming(address, options);
  }

  explorerUrl(hash: string): string {
    return this.inner.explorerUrl(hash);
  }

  addressOf(seed: string): string {
    return this.inner.addressOf(seed);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}
