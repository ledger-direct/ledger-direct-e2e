import type { Driver, PlacedOrder, PaymentPageView, ShopConfig, StatusPayload } from '../drivers/driver.js';
import { describeUnvalidated, type AccountSetResult, type Ledger, type PaymentResult } from '../chains/chain.js';
import { readStatus } from '../drivers/status.js';

export interface Evidence {
  kind: 'order' | 'tx' | 'state' | 'note';
  text: string;
  hash?: string;
  explorer?: string;
}

/**
 * A case left the shop in a state no further case may run on: PS-13…15 could not put the
 * run's receiving account back. runCases records the case as failed and the rest as not run.
 */
export class RunAborted extends Error {}

/**
 * The shop cannot answer what the case asks — a plugin version without the feature, found out
 * only when asked (a route that answers 404, a helper without the command). runCases records the
 * case as skipped with this reason, not as failed.
 */
export class CaseSkipped extends Error {}

/** What the merchant is asked to pay: a refund's payment request, as the shop handed it out. */
export interface MerchantPayment {
  to: string;
  /** The destination tag of the request; absent when it has none. Never filled in here. */
  identifier?: string;
  amount: string;
  asset: string;
  /** The refund's reference, as the request names it (`invoiceid`). */
  invoiceId?: string;
}

/**
 * A customer account of the case's own (RF-05, RF-06): a case that changes what the customer's
 * account is (a flag, a trust line) pays from one of these, never from the treasury, which
 * every run of every plugin pays from. Its key stays inside the context: a case gets the
 * address and what can be done with the account, so no case can hand the treasury's key to a
 * change of an account.
 */
export interface OwnCustomer {
  readonly address: string;
  /** The treasury sends the account what it is to pay with (RF-05: the order's token, RF-06: the order's amount). A payment like any other. */
  fund(amount: string, asset: string): Promise<PaymentResult>;
  /** Pays an order's payment page from the account, as the customer: to the page's account, with its tag. */
  pay(page: PaymentPageView, amount: string, asset?: string): Promise<PaymentResult>;
  /** Sets `RequireDest` on the account (Ledger.requireDestinationTag). */
  requireDestinationTag(): Promise<AccountSetResult>;
  /** Gives up the account's trust line to an issued asset (Ledger.removeTrustline). */
  removeTrustline(asset: string): Promise<AccountSetResult>;
}

export class CaseContext {
  readonly evidence: Evidence[] = [];
  readonly states: string[] = [];

  /**
   * @param merchantSeed the key of the shop's receiving account, when the run made that account
   *     itself. With it a case can play the merchant, who pays a refund from the receiving
   *     account; without it (an account named with --receiving-account, the shop's own on
   *     Interledger) nobody here can sign for the merchant, and the refund cases are skipped.
   */
  constructor(
    readonly driver: Driver,
    readonly ledger: Ledger,
    private readonly payerSeed: string,
    readonly timeoutMs: number,
    readonly log: (line: string) => void,
    readonly shop: ShopConfig,
    private readonly merchantSeed?: string,
  ) {}

  /** Whether this run holds the key of the shop's receiving account. */
  get playsMerchant(): boolean {
    return this.merchantSeed !== undefined;
  }

  /** The customer's address: where a refund to the sender goes. */
  get customerAccount(): string {
    return this.ledger.addressOf(this.payerSeed);
  }

  /**
   * The merchant signs a payment from the shop's receiving account, as a wallet would after
   * scanning a refund's request: to the address, with the tag, the amount, the asset and the
   * invoice id the caller read from the shop. Nothing is computed or filled in here.
   *
   * It passes the same spend guard as every payment, so a refund counts against the run's
   * budget like the customer's payment before it.
   */
  async payAsMerchant(payment: MerchantPayment): Promise<PaymentResult> {
    if (this.merchantSeed === undefined) throw new Error('this run does not hold the key of the shop\'s receiving account: nobody here can pay as the merchant');
    const result = await this.ledger.pay({ seed: this.merchantSeed, to: payment.to, identifier: payment.identifier, amount: payment.amount, asset: payment.asset, invoiceId: payment.invoiceId });
    this.logNotes(result);
    this.evidence.push({ kind: 'tx', text: `merchant sent ${payment.amount} ${payment.asset}${payment.identifier === undefined ? ', no tag' : `, tag ${payment.identifier}`} → ${result.result}`, hash: result.hash, explorer: result.explorer });
    this.log(`merchant paid ${payment.amount} ${payment.asset}: ${result.result} ${result.hash}`);
    if (!result.validated) throw new Error(describeUnvalidated(result));
    return result;
  }

  /**
   * Runs `body` with a customer account of the case's own (OwnCustomer), made on the ledger for
   * this case, and sends what it holds back to the treasury afterwards, also when the body
   * fails (returnToTreasury).
   */
  async withOwnCustomer<T>(options: { trustlines?: boolean }, body: (customer: OwnCustomer) => Promise<T>): Promise<T> {
    const fresh = await this.ledger.createFresh(options);
    const seed = fresh.seed;
    this.note(`the case's own customer account: ${fresh.address}`);
    const change = async (what: string, made: AccountSetResult | undefined): Promise<AccountSetResult> => {
      if (made === undefined) throw new Error(`${this.ledger.chain} cannot ${what}`);
      this.evidence.push({ kind: 'tx', text: `${what} on ${fresh.address} → ${made.result}`, hash: made.hash, explorer: made.explorer });
      this.log(`${what} on ${fresh.address}: ${made.result} ${made.hash}`);
      return made;
    };
    const customer: OwnCustomer = {
      address: fresh.address,
      fund: (amount, asset) => this.send(this.payerSeed, { to: fresh.address, amount, asset }, `treasury sent the case's own customer ${amount} ${asset}`),
      pay: (page, amount, asset = page.asset) => this.send(seed, { to: page.destinationAccount, identifier: page.paymentIdentifier, amount, asset }, `the case's own customer sent ${amount} ${asset}`),
      requireDestinationTag: async () => change('set RequireDest', await this.ledger.requireDestinationTag?.(seed)),
      removeTrustline: async (asset) => change(`give up the ${asset} trust line`, await this.ledger.removeTrustline?.(seed, asset)),
    };
    try {
      return await body(customer);
    } finally {
      await this.returnToTreasury(seed);
    }
  }

  /**
   * Runs `body` with an address the customer names for a refund (RF-11, RF-12, RF-20): an
   * account made on the ledger for this case, emptied back to the treasury afterwards, also when
   * the body fails (returnToTreasury), as the run's receiving account is. It has to exist: the
   * core asks the ledger about a destination and refuses one that is not there. It is never the
   * treasury, which sends the customer's payments: an address the customer names is another one.
   * The case gets the address only; the account's key signs nothing but the return.
   */
  async withNamedDestination<T>(body: (address: string) => Promise<T>): Promise<T> {
    const fresh = await this.ledger.createFresh({ trustlines: false });
    this.note(`the address the customer names, an account of the case's own: ${fresh.address}`);
    try {
      return await body(fresh.address);
    } finally {
      await this.returnToTreasury(fresh.seed);
    }
  }

  /** What the submission had to do besides sending once (a resubmission, and why). */
  private logNotes(result: PaymentResult): void {
    for (const note of result.notes ?? []) this.log(note);
  }

  /** One payment, noted as evidence; a payment that is not validated fails the case. */
  private async send(seed: string, payment: { to: string; identifier?: string; amount: string; asset: string; sourceTag?: string; partial?: boolean }, what: string): Promise<PaymentResult> {
    const result = await this.ledger.pay({ seed, ...payment });
    this.logNotes(result);
    this.evidence.push({ kind: 'tx', text: `${what} → ${result.result}`, hash: result.hash, explorer: result.explorer });
    this.log(`${what}: ${result.result} ${result.hash}`);
    if (!result.validated) throw new Error(describeUnvalidated(result));
    return result;
  }

  /** The quoted asset and the wrong one for PS-04: the chain's two issued assets. */
  wrongAssetPair(): [string, string] {
    const issued = this.ledger.assets().filter((a) => !a.native).map((a) => a.code);
    if (issued.length < 2) throw new Error(`PS-04 needs two issued assets on ${this.ledger.chain}; known: ${issued.join(', ') || 'none'}`);
    return [issued[1], issued[0]];
  }

  /** Re-points the shop with one setting changed; the caller restores it afterwards. */
  async reconfigure(changes: Partial<ShopConfig>): Promise<void> {
    await this.driver.configure({ ...this.shop, ...changes });
  }

  /**
   * Sends a case's own account back to the treasury (PS-13, PS-15), as the run does with its
   * throwaway account; a chain without sweep() leaves it. A failure is noted, not thrown: the
   * case's result does not depend on the money coming back.
   */
  async returnToTreasury(seed: string): Promise<void> {
    if (!this.ledger.sweep) return;
    try {
      const swept = await this.ledger.sweep(seed, this.ledger.addressOf(this.payerSeed));
      this.note(`returned to the treasury: ${swept.native} ${this.ledger.nativeAsset}${swept.failed.length > 0 ? `, failed: ${swept.failed.join(", ")}` : ""}`);
    } catch (error) {
      this.note(`could not return the case's account to the treasury: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  note(text: string): void {
    this.evidence.push({ kind: 'note', text });
    this.log(text);
  }

  async placeOrder(asset: string): Promise<{ order: PlacedOrder; page: PaymentPageView }> {
    const order = await this.driver.placeOrder(asset);
    const page = await this.driver.paymentPage(order);
    this.evidence.push({ kind: 'order', text: `order ${order.reference} (#${order.id}), page shows ${page.amountDisplayed} ${page.asset} to ${page.destinationAccount} id ${page.paymentIdentifier}, state ${page.state}` });
    this.log(`order ${order.reference}: ${page.amountDisplayed} ${page.asset}, id ${page.paymentIdentifier}`);
    return { order, page };
  }

  async pay(page: PaymentPageView, amount: string, asset: string = page.asset, extra: { partial?: boolean; sourceTag?: string } = {}): Promise<PaymentResult> {
    const result = await this.ledger.pay({ seed: this.payerSeed, to: page.destinationAccount, identifier: page.paymentIdentifier, amount, asset, partial: extra.partial, sourceTag: extra.sourceTag });
    this.logNotes(result);
    this.evidence.push({ kind: 'tx', text: `sent ${amount} ${asset} → ${result.result}`, hash: result.hash, explorer: result.explorer });
    this.log(`paid ${amount} ${asset}: ${result.result} ${result.hash}`);
    if (!result.validated) throw new Error(describeUnvalidated(result));
    return result;
  }

  /**
   * The order's payment status, read against its schema (drivers/status.ts): a payload that breaks
   * the contract fails the case here, before a case reads a value from it. Every status a case
   * reads comes through here.
   */
  async status(order: PlacedOrder): Promise<StatusPayload> {
    return readStatus(await this.driver.status(order));
  }

  /** Polls the status endpoint until `until` accepts a payload, recording every state seen. */
  async pollUntil(order: PlacedOrder, until: (s: StatusPayload) => boolean, label: string, intervalMs = 8000): Promise<StatusPayload> {
    const deadline = Date.now() + this.timeoutMs;
    let last: StatusPayload | undefined;
    while (Date.now() < deadline) {
      last = await this.status(order);
      if (this.states[this.states.length - 1] !== last.state) {
        this.states.push(last.state);
        this.evidence.push({ kind: 'state', text: `poll: ${last.state}${last.redirect ? ' + redirect' : ''}` });
        this.log(`state ${last.state}${last.redirect ? ' (redirect)' : ''}`);
      }
      if (until(last)) return last;
      await sleep(intervalMs);
    }
    throw new Error(`timed out waiting for ${label}; last state ${last?.state ?? 'none'}`);
  }

  expect(condition: boolean, message: string): void {
    if (!condition) throw new Error(`expectation failed: ${message}`);
    this.evidence.push({ kind: 'note', text: `ok: ${message}` });
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
