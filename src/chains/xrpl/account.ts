import { AccountSetAsfFlags, TrustSetFlags, type AccountSet, type TrustSet } from 'xrpl';
import type { XrplProfile } from './profile.js';

/**
 * Transactions that change an account rather than pay from it, built without the network so
 * their fields can be checked: the refund cases need a sender that requires a destination
 * tag (RF-06) and a customer who has dropped a trust line (RF-05).
 *
 * Both are for a case's own throwaway account. The treasury pays for every run of every
 * plugin; a flag set on it would change what all of them see.
 */

/** `RequireDest`: from then on the ledger refuses a payment to the account without a destination tag. */
export function requireDestinationTagTransaction(account: string): AccountSet {
  return { TransactionType: 'AccountSet', Account: account, SetFlag: AccountSetAsfFlags.asfRequireDest };
}

/**
 * Gives a trust line up: limit zero, with the flag the harness set when it made the line
 * (wallets.ts, tfSetNoRipple). The ledger deletes a line once it is in its default state,
 * so the balance has to be zero before; a line that still holds tokens stays, with a limit
 * of zero, and the caller sees it in the account's balances.
 */
export function trustlineRemovalTransaction(account: string, asset: string, profile: XrplProfile): TrustSet {
  const issued = profile.issued[asset];
  if (!issued) throw new Error(`${profile.chain}: ${asset} is no issued asset, there is no trust line to remove`);
  return {
    TransactionType: 'TrustSet',
    Account: account,
    LimitAmount: { currency: issued.currency, issuer: issued.issuer, value: '0' },
    Flags: TrustSetFlags.tfSetNoRipple,
  };
}
