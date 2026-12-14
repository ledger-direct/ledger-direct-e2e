/**
 * The case catalogue — `docs/manual-tests/payment-status.md` (PS) and
 * `docs/manual-tests/refund.md` (RF) in the core, instantiated per plugin. Same IDs, same
 * expectations; this file is the machine-readable form the runner and the MCP server hand out.
 */
import type { ChainId } from '../chains/chain.js';

/**
 * The states of the payment status (core INVARIANTS.md, "Payment status"), in the core's order. Status
 * schema 1 (core up to 0.13) has the first five; schema 2 (core 0.14) adds `refund`: a refund of the
 * order's money holds the order. drivers/status.ts reads which schema allows which.
 */
export const STATES = ['waiting', 'partial', 'wrong_asset', 'settled', 'expired', 'refund'] as const;
export type State = (typeof STATES)[number];

/** The catalogue's groups, by the prefix of a case id: payment status and refunds. */
export const GROUPS = ['PS', 'RF'] as const;
export type Group = (typeof GROUPS)[number];

/** A case id of any group, as it stands at the start of a checklist line: `PS-05`, `RF-13`. */
export const CASE_ID_PATTERN = `(?:${GROUPS.join('|')})-\\d{2}`;

/** The group a case id belongs to; undefined for an id of no group. */
export function groupOf(id: string): Group | undefined {
  return GROUPS.find((group) => id.toUpperCase().startsWith(`${group}-`));
}

export interface CaseSpec {
  id: string;
  title: string;
  asset: 'XRP' | 'USDC' | 'RLUSD' | 'XAH';
  /** Human summary; the executable steps live in the runner once a driver exists. */
  summary: string;
  expects: string[];
  /** Cases that need the public testnet even once a local node exists (PS-04) or a long wait (PS-10). */
  nightlyOnly?: boolean;
  /** Cases that wait for a timeout to pass (PS-10: 35 minutes); left out of the `testnet` set. */
  longWait?: boolean;
  /**
   * Issued assets the case needs on the chain (PS-04 pays a token order in another
   * token). On a chain with fewer the case is recorded as skipped, not failed: Xahau's
   * catalogue entry is XAH alone.
   */
  needsIssuedAssets?: number;
  /**
   * The platforms a case exists for; absent means every one. The catalogue is
   * platform-neutral by design, so this stays rare: PS-12 is Shopware's Store API.
   * A run against another platform records the case as skipped, not failed.
   */
  targets?: readonly PlatformName[];
  /**
   * The chains a case exists for; absent means every one. Rare as well: RF-09 is RF-01 on
   * Xahau. A run on another chain records the case as skipped, not failed.
   */
  chains?: readonly ChainId[];
  /**
   * Driver methods the case reads (PS-13…15: what the checkout offers, what the
   * configuration says). A driver without them records the case as skipped: the
   * platform does not check the receiving account yet.
   */
  needsDriver?: readonly ('offeredAssets' | 'accountFindings' | RefundDriverMethod)[];
  /** Ledger methods the case needs to put an account in its state; skipped without them. */
  needsLedger?: readonly ('unfundedAddress' | 'requireDepositAuth' | 'requireDestinationTag' | 'removeTrustline')[];
  /**
   * The case plays the merchant: it pays a refund from the shop's receiving account, so the
   * run has to hold that account's key. It does when it made the account itself; with
   * `--receiving-account`, or on a chain without throwaway accounts, the case is skipped.
   */
  needsMerchant?: boolean;
  /**
   * The case sends a payment. A run with such a case lets the payer get what it needs before
   * the first order (Ledger.authorize: on Interledger the owner's grant), so no quote runs out
   * while somebody decides. A case that pays without the mark still pays; it only asks late.
   */
  pays?: boolean;
}

export type PlatformName = 'prestashop' | 'shopware' | 'woocommerce' | 'magento';

/** What a driver has to offer for the refund cases (drivers/driver.ts); a platform without them skips those cases. */
export type RefundDriverMethod = 'receivedPayments' | 'refundPreview' | 'createRefund' | 'refundStatus' | 'cancelRefund' | 'attachRefundHash' | 'refundNotice';

/** What nearly every refund case does: list the payment, create the refund, read it. */
const REFUND = ['receivedPayments', 'createRefund', 'refundStatus'] as const;

/** Whether a case is for this platform. */
export function appliesTo(spec: CaseSpec, platform: string): boolean {
  return spec.targets === undefined || (spec.targets as readonly string[]).includes(platform);
}

/** Whether a case is for this chain. */
export function appliesOn(spec: CaseSpec, chain: string): boolean {
  return spec.chains === undefined || (spec.chains as readonly string[]).includes(chain);
}

export const CASES: readonly CaseSpec[] = [
  { id: 'PS-01', title: 'Waiting', asset: 'XRP', summary: 'Place an order, send nothing.',
    expects: ['state waiting', 'seconds_left falls between polls', 'no redirect', 'order open'] },
  { id: 'PS-02', pays: true, title: 'Expired, then refreshed', asset: 'XRP', summary: 'Quote validity 60 s, wait, refresh.',
    expects: ['state expired, seconds_left null', 'refresh yields a new amount', 'destination tag unchanged (on a chain with an account per quote: a new account)', 'refresh refused once something arrived (not checked on a chain with an account per quote: it lapses with the quote)'] },
  { id: 'PS-03', pays: true, title: 'Partial, then topped up', asset: 'XRP', summary: 'Send half of the displayed amount, then the shortfall.',
    expects: ['state partial with amount_paid and shortfall', 'merchant sees the partial state', 'top-up settles: redirect, hash of the second transaction, amount_paid is the sum'] },
  { id: 'PS-04', pays: true, title: 'Wrong asset, then the right one', asset: 'USDC', needsIssuedAssets: 2, summary: 'Pay a USDC order in RLUSD, then in USDC; then an XRP order in RLUSD, then in XRP.',
    expects: ['state wrong_asset, shortfall is the full request, amount_paid the delivered asset', 'merchant sees the incomplete state', 'the quoted asset settles', 'the same across the asset class (core 0.8.1)'], nightlyOnly: true },
  { id: 'PS-05', pays: true, title: 'Settled', asset: 'XRP', summary: 'Send exactly the displayed amount on a small order.',
    expects: ['state settled with redirect', 'exactly one transition to paid', 'one payment record with the hash'] },
  { id: 'PS-06', title: 'Guest, key knowledge instead of login', asset: 'XRP', summary: 'Open page and status endpoint without a session.',
    expects: ['payment page loads', 'status endpoint answers 200'] },
  { id: 'PS-07', title: 'Wrong key is refused without a hint', asset: 'XRP', summary: 'Call the status endpoint with a wrong secret.',
    expects: ['403 or redirect', 'no indication whether the order exists'] },
  { id: 'PS-08', title: 'Throttling', asset: 'XRP', summary: 'Two status calls inside 5 s.',
    expects: ['one node request', 'both payloads of the same shape'] },
  { id: 'PS-09', pays: true, title: 'Safety net without a browser', asset: 'XRP', summary: 'Pay with the page closed, trigger cron / scheduled task.',
    expects: ['order settles without a poll'] },
  { id: 'PS-10', pays: true, title: 'Late return after the checkout session is gone', asset: 'XRP', summary: 'Pay 35 minutes after checkout.',
    expects: ['status endpoint settles', 'redirect goes to an order page, not an expired return URL'], nightlyOnly: true, longWait: true },
  { id: 'PS-11', pays: true, title: 'Closed by the merchant', asset: 'XRP', summary: 'Merchant cancels, customer pays anyway, the safety net runs.',
    expects: ['redirect present', 'no state change back to open', 'after the safety net the payment is on record for the merchant'] },
  { id: 'PS-12', pays: true, title: 'Headless: quote and status over the Store API', asset: 'XRP', summary: 'Order placed, then as a guest without a session: quote with the deepLinkCode, status over the Store API with the access key, pay, redirect; a wrong code refused like an unknown order.',
    expects: ['quote answers 200 with page.schema_version 1 and the values the payment page shows: account, identifier, amount, payment request', 'status over the Store API answers the contract', 'a wrong code and an unknown order are refused alike, on quote and status', 'paid: status redirects to an absolute URL and names the transaction hash', 'quote refuses an order that no longer waits (410)'], targets: ['shopware'] },
  { id: 'PS-13', title: 'Receiving account without trust lines', asset: 'USDC', needsIssuedAssets: 1, needsDriver: ['offeredAssets', 'accountFindings'],
    summary: 'Point the shop at an activated account without trust lines; read the checkout and the configuration.',
    expects: ['the checkout offers the native asset and no issued asset', 'the configuration names the missing trust line for each issued asset, as blocking'] },
  { id: 'PS-14', title: 'Receiving account not activated', asset: 'XRP', needsDriver: ['offeredAssets', 'accountFindings'], needsLedger: ['unfundedAddress'],
    summary: 'Point the shop at an address nobody funded; read the checkout and the configuration.',
    expects: ['XRPL/Xahau: the checkout offers the native asset only (a payment from the base reserve up activates the account)', 'Stellar: the checkout offers nothing (a payment never creates its destination)', 'the configuration says the account is missing'] },
  { id: 'PS-15', title: 'Deposit authorization on the receiving account', asset: 'XRP', needsDriver: ['offeredAssets', 'accountFindings'], needsLedger: ['requireDepositAuth'],
    summary: 'Point the shop at an account with trust lines and deposit authorization set; read the checkout and the configuration.',
    expects: ['the checkout offers every asset (pre-authorized senders may pay)', 'the configuration warns about deposit authorization, not blocking'] },
  /*
   * Refunds (core docs/manual-tests/refund.md). LedgerDirect never sends: "the merchant pays"
   * means the harness signs the refund's own payment request from the shop's receiving account.
   */
  { id: 'RF-01', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'A whole payment goes back', asset: 'XRP',
    summary: 'Pay an order in full, refund everything to the sender with the confirmation, the merchant pays the request.',
    expects: ['the request names the sender, the exact amount, an invoiceid and no dt', 'executed with the payment\'s hash, matched by reference, no deviation', 'booked once', 'the order shows as refunded'] },
  { id: 'RF-02', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'Two partial refunds, and no third beyond the rest', asset: 'XRP',
    summary: 'Refund a part and then the rest of a payment, paying each; then ask for the smallest unit more.',
    expects: ['both are executed', 'after the first the platform shows a partial refund, after the second a full one', 'a third is refused with amount_exceeds_refundable'] },
  { id: 'RF-03', pays: true, needsMerchant: true, needsDriver: [...REFUND, 'refundPreview'], title: 'What was paid in excess goes back', asset: 'XRP',
    summary: 'Pay more than the order asks, return the surplus.',
    expects: ['the amount is exactly the excess', 'more is refused with amount_exceeds_surplus', 'once executed the order is still paid'] },
  { id: 'RF-04', pays: true, needsMerchant: true, needsIssuedAssets: 1, needsDriver: [...REFUND, 'refundPreview'], title: 'A payment in the wrong asset goes back as it came', asset: 'RLUSD',
    summary: 'Pay an order quoted in a token with the native asset, return that payment.',
    expects: ['the refund is in the delivered asset, purpose wrong_asset_return', 'an order refund of that payment is refused with purpose_not_allowed', 'the order\'s state does not change'] },
  { id: 'RF-05', pays: true, needsIssuedAssets: 1, needsDriver: ['receivedPayments', 'refundPreview'], needsLedger: ['removeTrustline'], title: 'The customer no longer holds the trust line', asset: 'RLUSD',
    summary: 'Pay an order in a token from an account of the case\'s own, remove its trust line, preview a refund.',
    expects: ['refused with trustline_missing, naming currency and issuer', 'nothing is created'] },
  { id: 'RF-06', pays: true, needsDriver: ['receivedPayments', 'refundPreview'], needsLedger: ['requireDestinationTag'], title: 'The sender requires a destination tag', asset: 'XRP',
    summary: 'Pay from an account of the case\'s own, set RequireDest on it, preview a refund to the sender without the confirmation and with it.',
    expects: ['refused with sender_may_be_shared, reason requires_tag', 'the confirmation does not help'] },
  { id: 'RF-07', pays: true, needsMerchant: true, needsDriver: [...REFUND, 'attachRefundHash'], title: 'Another amount is paid', asset: 'XRP',
    summary: 'Create a refund, pay a little less to the same destination, then name that transaction on the refund.',
    expects: ['before: the refund stays open with the finding amount_mismatch', 'after: executed, matched by attached, deviation amount', 'requested and delivered amount both show'] },
  { id: 'RF-08', pays: true, needsDriver: ['receivedPayments', 'createRefund', 'refundStatus', 'cancelRefund'], title: 'The same refund twice', asset: 'XRP',
    summary: 'Create a refund; create a second one to the same destination, tag, asset and amount; withdraw the first.',
    expects: ['the second is refused with duplicate_open_refund'] },
  { id: 'RF-09', pays: true, needsMerchant: true, needsDriver: REFUND, chains: ['XAHAU'], title: 'Xahau', asset: 'XAH',
    summary: 'RF-01 on the Xahau testnet in XAH.',
    expects: ['the request ends in network=XAHAUTESTNET', 'executed and booked as RF-01'] },
  { id: 'RF-10', pays: true, needsDriver: ['receivedPayments', 'refundPreview'], title: 'The payment carried a source tag', asset: 'XRP',
    summary: 'Pay with a SourceTag, preview a refund to the sender with the confirmation.',
    expects: ['refused with sender_may_be_shared, reason source_tag', 'the tag is shown as a question to ask, and filled in nowhere'] },
  { id: 'RF-11', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'Address and tag', asset: 'XRP',
    summary: 'Create a refund to another address with a tag typed twice; the merchant pays the request.',
    expects: ['the request carries dt', 'executed only by a payment with that tag', 'no confirmation is asked for'] },
  { id: 'RF-12', pays: true, needsMerchant: true, needsDriver: [...REFUND, 'cancelRefund'], title: 'The tag is left out when paying', asset: 'XRP',
    summary: 'As RF-11, but pay the amount to the address without the tag; withdraw the refund once the finding shows.',
    expects: ['the refund stays awaiting_execution with the finding tag_mismatch', 'nothing is booked'] },
  { id: 'RF-13', pays: true, needsMerchant: true, needsDriver: [...REFUND, 'cancelRefund', 'attachRefundHash'], title: 'Paid after cancelling', asset: 'XRP',
    summary: 'Create a refund, cancel it, pay its request; then name the transaction on the refund.',
    expects: ['the finding after_cancel', 'after naming it: executed with the deviation after_cancel, and booked'] },
  { id: 'RF-14', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'Paid twice', asset: 'XRP',
    summary: 'Create a refund and pay its request twice.',
    expects: ['executed by the first payment', 'the second is the finding duplicate', 'booked once'] },
  { id: 'RF-15', pays: true, needsMerchant: true, needsDriver: ['receivedPayments', 'createRefund'], title: 'Nobody is looking', asset: 'XRP',
    summary: 'Create a refund, pay the request, ask for nothing; run the scheduled task.',
    expects: ['executed and booked without any page being open'] },
  { id: 'RF-16', pays: true, needsMerchant: true, needsDriver: ['receivedPayments', 'createRefund', 'refundPreview', 'attachRefundHash'], title: 'Paid by hand before the refund existed', asset: 'XRP',
    summary: 'Send the amount to the customer by hand, preview a refund, create it and name the earlier transaction.',
    expects: ['the preview shows the earlier payment (paid_before)', 'after naming it: executed, matched by attached'] },
  { id: 'RF-17', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'Refunded, and the customer pays again', asset: 'XRP',
    summary: 'Pay part of an order, refund that payment and execute it, then pay the missing part with the request read before the refund; run the scheduled task.',
    expects: ['the status answers refund (executed), not settled, with what arrived as amount_paid', 'the order is not marked paid by itself', 'the new payment is listed among what the order received', 'the scheduled task records it once on the refund as the finding payment_after_refund'] },
  { id: 'RF-18', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'A cancelled order that was paid', asset: 'XRP',
    summary: 'Pay an order, cancel it, refund the payment. Where the platform cancels no paid order: cancel it first, then pay it with the request read before.',
    expects: ['the payment is listed and refundable although the order is cancelled'] },
  { id: 'RF-19', pays: true, needsIssuedAssets: 1, needsDriver: ['receivedPayments', 'refundPreview'], title: 'The customer paid through the ledger\'s exchange', asset: 'RLUSD',
    summary: 'Pay a token order by spending the native asset from an account without the trust line, preview a refund.',
    expects: ['refused with trustline_missing', 'the notice paid_across_assets names the asset spent and the asset received'] },
  { id: 'RF-20', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'A named address without a tag', asset: 'XRP',
    summary: 'Create a refund to another address without a tag, without the confirmation; then with it, and pay.',
    expects: ['the first is refused with confirmation_required', 'the second is created, its request has no dt, and it is executed'] },
  { id: 'RF-21', pays: true, needsMerchant: true, needsDriver: REFUND, title: 'The sender\'s own address, typed in', asset: 'XRP',
    summary: 'Pay with a SourceTag; refund to a named address that is the sender\'s without a tag, then with the source tag as its tag.',
    expects: ['the first is refused with sender_may_be_shared as in RF-10', 'the second is created and executed'] },
  { id: 'RF-22', pays: true, needsDriver: ['receivedPayments', 'createRefund', 'cancelRefund', 'refundNotice'], title: 'A refund is under way and the customer opens the payment page', asset: 'XRP',
    summary: 'Pay part of an order, create an order refund and leave it open, open the payment page; cancel the refund.',
    expects: ['the page shows that a refund is in progress instead of asking for the rest', 'the status answers refund (open), with what arrived as amount_paid, and sends an open page away', 'after the refund is cancelled the status is partial again and the page asks for payment again'] },
];

export function findCase(id: string): CaseSpec | undefined {
  return CASES.find((c) => c.id.toLowerCase() === id.toLowerCase());
}
