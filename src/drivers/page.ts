import { STATES, type State } from '../cases/catalogue.js';

/**
 * Reads a payment page through the markup contract of `@ledger-direct/payment-ui`
 * (its `src/README.md`): `data-ld-state`, `data-ld-amount-requested` and
 * `data-ld-asset` on the root, `[data-ld-account]` and `[data-ld-tag]` by their
 * `data-value` (no tag where the account is a URL: an Interledger page), `data-ld-poll-url` for the status endpoint; `data-ld-payment-uri`,
 * `data-ld-network` and `data-ld-issuer` when present (the lab shows them). No driver parses
 * platform ids or labels; a platform that renders the contract is readable.
 * Since 2026-09-28 all four plugins do (Shopware 1.4.2, PrestaShop 0.5.0,
 * Magento 1.1.0, WooCommerce 1.3.0); the reader for their earlier pages is gone.
 * `data-ld-state` is one of the status's states (catalogue STATES), `refund` of schema 2
 * included; a page that names no known state is not read.
 */
export interface PaymentPageFields {
  state: State;
  /** Exactly as the page states it — never recomputed. */
  amountDisplayed: string;
  /** From `data-ld-asset`; the pre-contract pages do not name it. */
  asset?: string;
  destinationAccount: string;
  paymentIdentifier: string;
  /** `data-ld-poll-url`, entity-decoded; absent when the page does not poll. */
  pollUrl?: string;
  /** `data-ld-payment-uri`: what the page's QR code encodes, built by the shop's server. */
  paymentUri?: string;
  /** `data-ld-network`: `testnet` or `mainnet`, as the page states it. */
  network?: string;
  /** `data-ld-issuer`: tokens only, the issuer the quote names. */
  issuer?: string;
}

/**
 * What a payment page shows in place of the payment request while a refund holds the order:
 * the element `data-ld-refund-notice`, with `open` (a refund is being processed) or `executed`
 * (one was paid out). Null for any other page.
 *
 * Such a page is not a payment page of the contract: it must not carry `data-ld-page`, or the
 * script would start and poll from a page it would be sent back to. A page that has both is
 * read as no notice, so a case that expects one fails on it.
 */
export function readRefundNotice(html: string): 'open' | 'executed' | null {
  const notice = attr(html, 'data-ld-refund-notice');
  if (notice !== 'open' && notice !== 'executed') return null;
  return /\sdata-ld-page(=|\s|>)/.test(html) ? null : notice;
}

export function readPaymentPage(html: string): PaymentPageFields | undefined {
  const state = attr(html, 'data-ld-state');
  if (!state || !isState(state)) return undefined;
  return readContractPage(html, state);
}

function readContractPage(html: string, state: State): PaymentPageFields | undefined {
  const amount = attr(html, 'data-ld-amount-requested') ?? textOf(element(html, 'data-ld-amount'));
  const account = valueOf(element(html, 'data-ld-account'));
  const tag = valueOf(element(html, 'data-ld-tag'));
  if (tag !== undefined && !/^\d+$/.test(tag)) return undefined;
  // An account that is a URL names the payment by itself (Interledger: an incoming payment's
  // URL), and the page shows no identifier beside it. The payment's id there stands in.
  const identifier = tag ?? (account !== undefined ? urlAccountId(account) : undefined);
  if (!amount || !account || !identifier) return undefined;
  const optional = {
    pollUrl: attr(html, 'data-ld-poll-url'),
    paymentUri: attr(html, 'data-ld-payment-uri'),
    network: attr(html, 'data-ld-network'),
    issuer: attr(html, 'data-ld-issuer'),
  };
  return {
    state,
    amountDisplayed: amount,
    asset: attr(html, 'data-ld-asset') || undefined,
    destinationAccount: account,
    paymentIdentifier: identifier,
    ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v)),
  };
}

/** The last path segment of an https account, undefined for any other account. */
function urlAccountId(account: string): string | undefined {
  if (!/^https:\/\//.test(account)) return undefined;
  try {
    return new URL(account).pathname.split('/').filter(Boolean).pop();
  } catch {
    return undefined;
  }
}

/** The value of a root attribute, entity-decoded; undefined when absent. */
function attr(html: string, name: string): string | undefined {
  const m = html.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? decode(m[1]).trim() : undefined;
}

/** The first start tag carrying the boolean attribute `name`, with its text up to the next tag. */
function element(html: string, name: string): { tag: string; text: string } | undefined {
  const m = html.match(new RegExp(`<[a-zA-Z][^>]*\\s${name}(?=[\\s>=])[^>]*>([^<]*)`));
  return m ? { tag: m[0], text: m[1] } : undefined;
}

/** `data-value` if the element has one, otherwise its text. */
function valueOf(el: { tag: string; text: string } | undefined): string | undefined {
  if (!el) return undefined;
  const value = el.tag.match(/\sdata-value="([^"]*)"/);
  const out = decode(value ? value[1] : el.text).trim();
  return out || undefined;
}

function textOf(el: { tag: string; text: string } | undefined): string | undefined {
  const out = el ? decode(el.text).trim() : '';
  return out || undefined;
}

function isState(value: string): value is State {
  return (STATES as readonly string[]).includes(value);
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', '#39': "'", '#039': "'", lt: '<', gt: '>' };

/**
 * The entities the platforms' escaping produces, decoded in one pass: each is decoded exactly
 * once, so an escaped entity (`&amp;lt;`) stays an entity (`&lt;`) instead of becoming `<`.
 */
function decode(value: string): string {
  return value.replace(/&(amp|quot|#0?39|lt|gt);/g, (_, name: string) => ENTITIES[name]);
}
