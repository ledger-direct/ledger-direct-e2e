import { Client, Payment, PaymentFlags, xrpToDrops, dropsToXrp } from 'xrpl';
import { XRPL, type XrplProfile } from './profile.js';
import { submitWithRetry } from './submit.js';
import { walletFromSeed } from './wallets.js';

export interface PaymentRequest {
  seed: string;
  to: string;
  destinationTag?: number;
  amount: string; // decimal string as displayed by the shop — never recomputed here
  /** The chain's native asset or one of its issued ones, by code. */
  asset: string;
  /** Send `amount` as the upper bound and let the ledger deliver what a path allows (PS-03 tooling). */
  partial?: boolean;
  deliverMin?: string;
  /** The payer's `SourceTag`: an unsigned 32-bit number. */
  sourceTag?: number;
  /** The payment's `InvoiceID`: 64 hex digits. */
  invoiceId?: string;
}

const MAX_TAG = 0xffffffff;

export interface PaymentResult {
  hash: string;
  result: string;
  validated: boolean;
  delivered: string | null;
  explorer: string;
  from: string;
  ledgerIndex?: number;
  /** What the submission had to do besides sending once, for the run's log. */
  notes?: string[];
}

/**
 * One payment, the way a customer's wallet would send it: the exact decimal
 * the shop displayed, the destination tag the page showed, in the quoted asset
 * (or deliberately in another one — that is how PS-04 is produced).
 */
export async function pay(client: Client, request: PaymentRequest, profile: XrplProfile = XRPL): Promise<PaymentResult> {
  const wallet = walletFromSeed(request.seed);
  const tx = paymentTransaction(request, wallet.classicAddress, profile);

  const notes: string[] = [];
  let response: Awaited<ReturnType<typeof submitWithRetry>>;
  try {
    response = await submitWithRetry(client, wallet, tx, { log: (line) => notes.push(line) });
  } catch (error) {
    // A later attempt failed: what the earlier ones did still belongs in the run's log.
    if (notes.length > 0 && error instanceof Error) error.message = `${error.message} (before: ${notes.join('; ')})`;
    throw error;
  }
  const meta = response.result.meta;
  const metaObject = typeof meta === 'object' && meta !== null ? (meta as { TransactionResult?: string; delivered_amount?: unknown }) : {};

  const result = String(metaObject.TransactionResult ?? 'unknown');

  return {
    hash: response.result.hash,
    result,
    // A tec* result is validated *and* failed (fee charged, nothing delivered); only tesSUCCESS counts.
    validated: Boolean(response.result.validated) && result === 'tesSUCCESS',
    delivered: describeDelivered(metaObject.delivered_amount, profile.nativeAsset),
    explorer: profile.explorerTx + response.result.hash,
    from: wallet.classicAddress,
    ledgerIndex: typeof response.result.ledger_index === 'number' ? response.result.ledger_index : undefined,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * The payment as it is signed, built without the network: what a request asks for is what
 * the transaction says, field by field, or the request is refused. A tag that is no
 * unsigned 32-bit number and an invoice id that is not 64 hex digits are refused here: the
 * ledger would refuse the first, and a wallet would never send the second.
 */
export function paymentTransaction(request: Omit<PaymentRequest, 'seed'>, account: string, profile: XrplProfile = XRPL): Payment {
  const ledgerAmount = (value: string): string | { currency: string; issuer: string; value: string } => {
    if (request.asset === profile.nativeAsset) return xrpToDrops(value);
    const issued = profile.issued[request.asset];
    if (!issued) throw new Error(`${profile.chain}: unknown asset ${request.asset}`);
    return { ...issued, value };
  };

  const tx: Payment = {
    TransactionType: 'Payment',
    Account: account,
    Destination: request.to,
    Amount: ledgerAmount(request.amount),
  };
  if (request.destinationTag !== undefined) tx.DestinationTag = tag(request.destinationTag, 'destination tag');
  if (request.sourceTag !== undefined) tx.SourceTag = tag(request.sourceTag, 'source tag');
  if (request.invoiceId !== undefined) {
    if (!/^[0-9A-Fa-f]{64}$/.test(request.invoiceId)) throw new Error(`${profile.chain}: an InvoiceID is 64 hex digits`);
    tx.InvoiceID = request.invoiceId.toUpperCase();
  }
  if (request.partial) {
    tx.Flags = PaymentFlags.tfPartialPayment;
    if (request.deliverMin !== undefined) tx.DeliverMin = ledgerAmount(request.deliverMin);
  }
  return tx;
}

function tag(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_TAG) throw new Error(`a ${name} is a whole number from 0 to ${MAX_TAG}`);
  return value;
}

function describeDelivered(delivered: unknown, nativeAsset: string): string | null {
  if (delivered === undefined || delivered === null) return null;
  if (typeof delivered === 'string') return delivered === 'unavailable' ? 'unavailable' : `${dropsToXrp(delivered)} ${nativeAsset}`;
  if (typeof delivered === 'object' && 'value' in delivered) {
    const d = delivered as { value: string; currency: string };
    return `${d.value} ${d.currency}`;
  }
  return String(delivered);
}
