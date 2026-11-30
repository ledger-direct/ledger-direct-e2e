/**
 * Stellar testnet: endpoints and the assets the harness can handle today.
 *
 * Issued assets are deliberately not listed yet. The core's
 * `Stellar\StablecoinRegistry` (USDC, EURC; USDT0 mainnet only) is the single
 * source for issuer addresses, and copying values before it exists would be
 * exactly the hand-transcription INVARIANTS.md forbids. Until then the
 * harness issues its own test asset for the wrong-asset case — see
 * `issueTestAsset()` in ledger.ts.
 */
export const TESTNET_HORIZON = 'https://horizon-testnet.stellar.org';
export const TESTNET_FRIENDBOT = 'https://friendbot.stellar.org';
export const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
export const TESTNET_EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';

/** Classic assets known on the testnet: filled from the core registry once it ships. */
export const TESTNET_ISSUED: Readonly<Record<string, { code: string; issuer: string }>> = {};

export const NATIVE = 'XLM';

/**
 * The testnet issuers of the core's `Stellar\StablecoinRegistry`
 * (hardcastle/ledger-direct-core, src/Stellar/StablecoinRegistry.php, master 4341dcc),
 * copied from that file on 2026-11-30, never typed. `tests/stellar-registry.test.ts`
 * compares them with the core checkout when one is present, and `sep7 codes` checks
 * on Horizon that each asset exists under exactly this issuer.
 *
 * Deliberately not part of TESTNET_ISSUED: that map decides which trust lines a run's
 * fresh receiving account gets and which assets the Stellar cases use; adding the
 * stablecoins there is a change to the catalogue runs, not to the SEP-7 test codes.
 */
export const TESTNET_REGISTRY: Readonly<Record<'USDC' | 'EURC', { code: string; issuer: string }>> = {
  USDC: { code: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' },
  EURC: { code: 'EURC', issuer: 'GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO' },
};

export const TESTNET_EXPLORER_ACCOUNT = 'https://stellar.expert/explorer/testnet/account/';

/**
 * The public network, for exactly two things: the passphrase SEP-7 code T4 carries on
 * purpose ("a code for another network"), and a read of its Horizon proving that T4's
 * destination does not exist there. Nothing in this harness signs for it.
 */
export const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015';
export const PUBLIC_HORIZON = 'https://horizon.stellar.org';
