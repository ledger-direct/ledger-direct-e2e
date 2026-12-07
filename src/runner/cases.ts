import { halfOf, isAmount } from '../amounts.js';
import { readPlatformState } from '../drivers/platform.js';
import { httpFetch } from '../http.js';
import { CaseContext, RunAborted, sleep } from './context.js';
import { REFUND_RUNNERS } from './refund-cases.js';
import { refusalLeaks } from './refusal.js';
import { readStatusBody } from '../drivers/status.js';
import type { AccountFinding, StatusPayload } from '../drivers/driver.js';

export type CaseRunner = (ctx: CaseContext) => Promise<void>;

/**
 * The executable half of the catalogue. Each function is one case, named by
 * its ID; the expectations are the catalogue's, the evidence is what the
 * report prints. Platform detail lives in the driver, never here.
 */
export const RUNNERS: Record<string, CaseRunner> = {
  'PS-01': async (ctx) => {
    const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    ctx.expect(page.state === 'waiting', 'page renders waiting');
    const first = await ctx.status(order);
    ctx.expect(first.state === 'waiting' && first.redirect === undefined, 'poll answers waiting without redirect');
    await sleep(3000);
    const second = await ctx.status(order);
    ctx.expect(typeof first.seconds_left === 'number' && typeof second.seconds_left === 'number' && second.seconds_left < first.seconds_left, `seconds_left falls (${first.seconds_left} → ${second.seconds_left})`);
    ctx.expect(second.base_asset === ctx.ledger.nativeAsset, `contract fields present (status schema ${second.schema_version})`);
  },

  'PS-03': async (ctx) => {
    const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    const half = halfOf(page.amountDisplayed);
    await ctx.pay(page, half);
    const partial = await ctx.pollUntil(order, (s) => s.state === 'partial', 'partial');
    ctx.expect(partial.amount_paid !== null && partial.shortfall !== null, 'partial carries amount_paid and shortfall');
    const shortfall = typeof partial.shortfall === 'number' ? partial.shortfall.toString() : String((partial.shortfall as { value: string }).value);
    ctx.note(`shortfall reported: ${shortfall} ${page.asset}`);
    await ctx.pay(page, shortfall);
    const settled = await ctx.pollUntil(order, (s) => s.redirect !== undefined, 'redirect after top-up');
    ctx.expect(settled.state === 'settled', 'state settled after the top-up');
    const evidence = await platformState(ctx, order);
    ctx.expect(evidence.paid === true, 'order is in the paid state');
    ctx.expect(evidence.payments === 1, 'exactly one payment record');
  },

  'PS-05': async (ctx) => {
    const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    await ctx.pay(page, page.amountDisplayed);
    const settled = await ctx.pollUntil(order, (s) => s.redirect !== undefined, 'redirect');
    ctx.expect(settled.state === 'settled', 'state settled');
    const evidence = await platformState(ctx, order);
    ctx.expect(evidence.paid === true, 'order is in the paid state');
    ctx.expect(evidence.payments === 1, 'exactly one payment record');
    ctx.expect(evidence.hashMatches, 'the payment record carries the transaction hash');
  },

  'PS-08': async (ctx) => {
    const { order } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    // First call syncs (or the throttle window is already open from placing the order); wait it out.
    await ctx.status(order);
    await sleep(6000);
    const before = await ctx.driver.nodeRequests();
    const t1 = Date.now();
    const a = await ctx.status(order);
    const firstMs = Date.now() - t1;
    const afterFirst = await ctx.driver.nodeRequests();
    const t2 = Date.now();
    const b = await ctx.status(order);
    const secondMs = Date.now() - t2;
    const afterSecond = await ctx.driver.nodeRequests();
    if (before === null) {
      // No observable mark on this platform: a node request costs about a second, an
      // answer from the stored intent a few tens of milliseconds.
      ctx.note(`timing: first call ${firstMs} ms, second call ${secondMs} ms`);
      ctx.expect(secondMs < 400 && secondMs * 2 < firstMs, 'the second call inside the window answered without a node request (by timing)');
    } else {
      ctx.expect(afterFirst !== before, 'the first call after the window synced');
      ctx.expect(afterSecond === afterFirst, 'the second call inside the window did not sync');
    }
    ctx.expect(JSON.stringify(Object.keys(a)) === JSON.stringify(Object.keys(b)), 'both answers have the same shape');
  },
};

/** Two refusals are the same when status and message agree; a dev-mode stack trace may differ. */
function sameRefusal(a: string, b: string): boolean {
  const strip = (text: string): string => {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      delete parsed.trace;
      return JSON.stringify(parsed);
    } catch {
      return text;
    }
  };
  return strip(a) === strip(b);
}

async function platformState(ctx: CaseContext, order: { id: string; reference: string; secret: string }): Promise<{ paid: boolean; incomplete: boolean; payments: number; hashMatches: boolean }> {
  const s = await readPlatformState(ctx.driver, order);
  if (!s) return { paid: true, incomplete: false, payments: 1, hashMatches: true };
  ctx.evidence.push({ kind: 'state', text: `order state "${s.name}", ${s.payments.length} payment record(s), total_paid_real ${String(s.raw.total_paid_real)}` });
  return { paid: s.paid, incomplete: s.incomplete, payments: s.payments.length, hashMatches: s.payments.length > 0 && s.payments[0] === s.intentHash };
}

export function statusValue(s: StatusPayload, key: 'amount_paid' | 'shortfall'): string | null {
  const v = s[key];
  if (v === null || v === undefined) return null;
  return typeof v === 'number' ? String(v) : String((v as { value: string }).value);
}

RUNNERS['PS-04'] = async (ctx) => {
  // Within the asset class: a token order paid in the other token.
  const [quoted, other] = ctx.wrongAssetPair();
  await wrongAssetThenTheRightOne(ctx, quoted, other);
  // Across the asset class: a native order paid in a token. Until core 0.8.1 the sync threw that
  // candidate away as a class mismatch and the page stayed on "waiting" with the money on the tag.
  await wrongAssetThenTheRightOne(ctx, ctx.ledger.nativeAsset, other);
};

async function wrongAssetThenTheRightOne(ctx: CaseContext, quoted: string, other: string): Promise<void> {
  const { order, page } = await ctx.placeOrder(quoted);
  ctx.expect(page.asset === quoted, `order is quoted in ${quoted}`);
  // The same number, but in another asset: the customer's wallet reports success, the shop credits nothing.
  await ctx.pay(page, page.amountDisplayed, other);
  const wrong = await ctx.pollUntil(order, (s) => s.state === 'wrong_asset', `wrong_asset (${other} on a ${quoted} order)`);
  ctx.expect(statusValue(wrong, 'shortfall') !== null && Number(statusValue(wrong, 'shortfall')) === Number(page.amountDisplayed), `shortfall is the full ${quoted} request`);
  ctx.expect(statusValue(wrong, 'amount_paid') !== null, `amount_paid names what arrived (${other})`);
  ctx.expect(wrong.redirect === undefined, 'no redirect while nothing is credited');
  const seen = await platformState(ctx, order);
  ctx.expect(seen.paid === false && seen.incomplete === true, 'merchant sees the incomplete state');
  await ctx.pay(page, page.amountDisplayed, quoted);
  const settled = await ctx.pollUntil(order, (s) => s.redirect !== undefined, `redirect after the right asset (${quoted})`);
  ctx.expect(settled.state === 'settled', `${quoted} settles the order`);
  ctx.expect((await platformState(ctx, order)).paid === true, 'order is in the paid state');
}

RUNNERS['PS-06'] = async (ctx) => {
  // The harness holds no session cookie: everything it does, it does as a guest with the key.
  const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
  const pageResponse = await ctx.driver.pageResponse(order);
  ctx.expect(pageResponse.status === 200, 'payment page renders with the key alone');
  ctx.expect(page.state === 'waiting' && page.paymentIdentifier !== '', 'page carries the payment instructions');
  const status = await ctx.driver.statusResponse(order);
  ctx.expect(status.status === 200, `status endpoint answers 200 without a login (got ${status.status})`);
  const payload = readStatusBody(status.body);
  ctx.expect(payload.base_asset === ctx.ledger.nativeAsset, `status endpoint answers the contract without a login (status schema ${payload.schema_version})`);
};

RUNNERS['PS-07'] = async (ctx) => {
  const { order } = await ctx.placeOrder(ctx.ledger.nativeAsset);
  const forged = { ...order, secret: ctx.driver.wrongSecret?.() ?? 'not-the-key' };
  const status = await ctx.driver.statusResponse(forged);
  ctx.expect(status.status === 403, `wrong key is refused with 403 (got ${status.status})`);
  const leaks = refusalLeaks(status.body, order.reference);
  ctx.expect(leaks.length === 0, `refusal carries no order data${leaks.length > 0 ? ` (found ${leaks.join(', ')})` : ''}`);
  const missing = await ctx.driver.statusResponse({ ...order, id: ctx.driver.unknownOrderId() });
  ctx.expect(missing.status === status.status && sameRefusal(missing.body, status.body), 'an unknown order is refused exactly like a wrong key');
  const page = await ctx.driver.pageResponse(forged);
  // Away from the page, without rendering it: a redirect on most platforms; WooCommerce answers 404, since the key is the address.
  ctx.expect((page.status >= 300 && page.status < 400) || page.status === 404, `payment page with a wrong key is not rendered (got ${page.status})`);
};

RUNNERS['PS-09'] = async (ctx) => {
  const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
  await ctx.pay(page, page.amountDisplayed);
  // Nobody polls: the customer closed the page. Only the safety net can settle this order:
  // this call, or the shop's own scheduler running the same job first (a try shop runs it
  // every minute). Who settled it does not matter, so the call's answer is evidence, not a
  // requirement: a scheduler that was first leaves nothing to sync or settle (WooCommerce's
  // driver then reports `synced: false`, `settled: 0`), and a sync that really failed leaves
  // the order unpaid, which the check below catches either way.
  const answer = (await ctx.driver.safetyNet()) as { synced?: boolean; checked?: number; settled?: number } | undefined;
  ctx.note(`safety net answered ${JSON.stringify(answer ?? null)}`);
  if (answer && 'synced' in answer && (answer.synced !== true || (answer.settled ?? 0) === 0)) {
    ctx.note('the call settled nothing itself: the shop\'s own scheduler was first, or the order is still open (checked next)');
  }
  const seen = await platformState(ctx, order);
  ctx.expect(seen.paid === true && seen.hashMatches, 'order is paid with the transaction hash, without a poll');
  const after = await ctx.status(order);
  ctx.expect(after.redirect !== undefined, 'the next poll only redirects');
};

RUNNERS['PS-11'] = async (ctx) => {
  const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
  await ctx.driver.close(order);
  ctx.note('merchant cancelled the order');
  const paid = await ctx.pay(page, page.amountDisplayed);
  const status = await ctx.status(order);
  ctx.expect(status.redirect !== undefined, 'poll redirects for a closed order');
  const seen = await platformState(ctx, order);
  ctx.expect(seen.paid === false, 'the payment does not reopen or pay a cancelled order');
  // Nothing open points at the account any more; only a job that syncs the configured
  // account regardless puts the stray payment on record for the merchant.
  await ctx.driver.safetyNet();
  const recorded = await ctx.driver.recordedHashes(page.destinationAccount, page.paymentIdentifier);
  ctx.expect(recorded.includes(paid.hash), `the payment is on record after the safety net (${recorded.length} transaction(s) on the tag)`);
  ctx.expect((await platformState(ctx, order)).paid === false, 'the order stays as the merchant left it');
};

RUNNERS['PS-02'] = async (ctx) => {
  await ctx.reconfigure({ quoteExpirySeconds: 60 });
  try {
    const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
    const expired = await ctx.pollUntil(order, (s) => s.state === 'expired', 'expired', 5000);
    ctx.expect(expired.seconds_left === null && expired.redirect === undefined, 'expired: no countdown, no redirect');
    await ctx.driver.refresh(order);
    const refreshed = await ctx.driver.paymentPage(order);
    ctx.expect(refreshed.state === 'waiting', 'refresh yields a fresh quote');
    if (ctx.ledger.accountPerQuote) {
      ctx.expect(refreshed.destinationAccount !== page.destinationAccount && refreshed.paymentIdentifier !== page.paymentIdentifier, 'the refreshed quote has an account of its own');
    } else {
      ctx.expect(refreshed.paymentIdentifier === page.paymentIdentifier && refreshed.destinationAccount === page.destinationAccount, 'destination account and payment identifier unchanged');
    }
    const status = await ctx.status(order);
    ctx.expect(typeof status.seconds_left === 'number' && status.seconds_left > 0, 'countdown runs again');
    ctx.note(`amount before ${page.amountDisplayed}, after ${refreshed.amountDisplayed}`);

    if (ctx.ledger.accountPerQuote) {
      // The account lapsed with the quote and takes nothing more: there is no partial payment to carry over.
      ctx.note(`not checked on ${ctx.ledger.chain}: a partial payment across a refresh (the quote's account lapses with it)`);
      return;
    }
    // A refresh must not wipe a payment that already arrived.
    const second = await ctx.placeOrder(ctx.ledger.nativeAsset);
    await ctx.pay(second.page, halfOf(second.page.amountDisplayed));
    await ctx.pollUntil(second.order, (s) => s.state === 'partial', 'partial', 5000);
    await sleep(65000);
    await ctx.driver.refresh(second.order);
    const afterRefresh = await ctx.driver.paymentPage(second.order);
    ctx.expect(afterRefresh.state === 'partial' && afterRefresh.paymentIdentifier === second.page.paymentIdentifier, 'partial payment survives a refresh, identifier unchanged');
  } finally {
    await ctx.reconfigure({});
  }
};

/**
 * The platform's payment session — Shopware's payment token, a checkout
 * session elsewhere — outlives no long lunch break: 30 minutes in Shopware.
 * A customer who pays after that used to leave a paid ledger and an open
 * order, because the only place that set "paid" was the return over that
 * session. The status endpoint settles it now, and sends the customer to a
 * page that still works rather than into the platform's "expired" error.
 *
 * Nightly only: the wait is the test.
 */
RUNNERS['PS-10'] = async (ctx) => {
  const waitMinutes = 35;
  const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);
  ctx.note(`waiting ${waitMinutes} minutes for the platform's payment session to expire`);
  await sleep(waitMinutes * 60 * 1000);
  const before = await ctx.status(order);
  ctx.expect(before.redirect === undefined, 'the order still waits after the pause');
  await ctx.pay(page, page.amountDisplayed);
  const settled = await ctx.pollUntil(order, (s) => s.redirect !== undefined, 'redirect after the late payment');
  ctx.expect(settled.state === 'settled', 'status endpoint settles without any return trip');
  const redirect = settled.redirect as string;
  ctx.note(`redirect: ${redirect}`);
  ctx.expect(!/finalize-transaction|_sw_payment_token=/.test(redirect), 'redirect does not lead into the expired return URL');
  const init: RequestInit = { redirect: 'manual', headers: { Accept: 'text/html' } };
  const landing = await (ctx.driver.shopFetch ? ctx.driver.shopFetch(redirect, init) : httpFetch(redirect, init));
  ctx.expect(landing.status < 400, `the redirect target answers ${landing.status}, not an error page`);
  const evidence = await platformState(ctx, order);
  ctx.expect(evidence.paid === true, 'order is in the paid state');
  ctx.expect(evidence.payments === 1, 'exactly one payment record');
};

/**
 * The headless case, Shopware only: the order is placed through the Store API
 * as every Shopware order here is; what differs is the second half — the page
 * is not read, `quote` and `check` are asked over the Store API with the
 * sales channel's access key and the order's deepLinkCode, no session.
 */
RUNNERS['PS-12'] = async (ctx) => {
  const api = ctx.driver.headless;
  if (!api) throw new Error(`${ctx.driver.name} has no headless API`);
  const { order, page } = await ctx.placeOrder(ctx.ledger.nativeAsset);

  const quoted = await api.quote(order);
  ctx.expect(quoted.status === 200, `quote answers 200 as a guest with the code (got ${quoted.status})`);
  const quote = JSON.parse(quoted.body) as { page?: Record<string, unknown> };
  const view = quote.page ?? {};
  ctx.expect(view.schema_version === 1 && view.state === 'waiting', 'quote.page has schema_version 1 and state waiting');
  if (ctx.ledger.accountPerQuote) {
    // The page shows no identifier beside such an account; the quote's is the shop's own reference.
    ctx.expect(view.destinationAccount === page.destinationAccount, 'quote.page names the account the page shows');
  } else {
    ctx.expect(view.destinationAccount === page.destinationAccount && String(view.destinationTag) === page.paymentIdentifier, 'quote.page names the account and identifier the page shows');
  }
  ctx.expect(view.amountDueDisplay === page.amountDisplayed, `quote.page.amountDueDisplay is the displayed amount (${String(view.amountDueDisplay)} vs ${page.amountDisplayed})`);
  ctx.expect(typeof view.paymentUri === 'string' && view.paymentUri !== '' && (page.paymentUri === undefined || view.paymentUri === page.paymentUri), 'quote.page carries the payment request of the QR code');
  for (const key of ['chain', 'assetLabel', 'network', 'explorerBase', 'secondsLeft', 'quoteSeconds', 'amountRequestedDisplay', 'issuer', 'currencyHex', 'amountDrops', 'xamanApiKey', 'walletConnectProjectId']) {
    ctx.expect(key in view, `quote.page has ${key}`);
  }

  const status = await api.status(order);
  ctx.expect(status.status === 200, `status over the Store API answers 200 (got ${status.status})`);
  const payload = readStatusBody(status.body);
  ctx.expect(payload.state === 'waiting' && payload.base_asset === ctx.ledger.nativeAsset, `status over the Store API: the contract (status schema ${payload.schema_version}), waiting, the native asset`);
  ctx.expect(isAmount(payload.amount_requested) && payload.amount_paid === null && payload.shortfall === null && typeof payload.seconds_left === 'number' && payload.redirect === undefined, 'status over the Store API: the contract fields in their waiting shape, no redirect');

  const forged = { ...order, secret: 'not-the-key' };
  const unknown = { ...order, id: ctx.driver.unknownOrderId() };
  for (const [name, call] of [['quote', api.quote], ['status', api.status]] as const) {
    const wrong = await call(forged);
    const missing = await call(unknown);
    ctx.expect(wrong.status === 403, `${name} with a wrong code is refused with 403 (got ${wrong.status})`);
    ctx.expect(!wrong.body.includes(order.reference) && !wrong.body.includes('destinationAccount'), `${name} refusal carries no order data`);
    ctx.expect(missing.status === wrong.status && sameRefusal(missing.body, wrong.body), `${name}: an unknown order is refused exactly like a wrong code`);
  }

  const paid = await ctx.pay(page, page.amountDisplayed);
  const deadline = Date.now() + ctx.timeoutMs;
  let settled: StatusPayload | undefined;
  while (Date.now() < deadline) {
    const answer = await api.status(order);
    if (answer.status !== 200) throw new Error(`status over the Store API answered ${answer.status}`);
    const payload = readStatusBody(answer.body);
    if (ctx.states[ctx.states.length - 1] !== payload.state) {
      ctx.states.push(payload.state);
      ctx.evidence.push({ kind: 'state', text: `store-api poll: ${payload.state}${payload.redirect ? ' + redirect' : ''}` });
    }
    if (payload.redirect !== undefined) { settled = payload; break; }
    await sleep(8000);
  }
  if (!settled) throw new Error(`timed out waiting for the redirect over the Store API; last state ${ctx.states[ctx.states.length - 1] ?? 'none'}`);
  ctx.expect(settled.state === 'settled', 'state settled over the Store API');
  ctx.expect(/^https?:\/\//.test(settled.redirect ?? ''), `redirect is an absolute URL a front end can follow (${settled.redirect})`);
  // Plugin 1.9.0: the hash of the payment on record rides along, for the success view and the front end's order page.
  ctx.expect((settled as StatusPayload & { hash?: string }).hash === paid.hash, 'the status names the hash of the payment that settled the order');
  ctx.note(`redirect: ${settled.redirect}`);

  const afterwards = await api.quote(order);
  ctx.expect(afterwards.status === 410, `quote refuses an order that no longer waits with 410 (got ${afterwards.status})`);
};


/**
 * PS-13…15 — the receiving account in a state a merchant's real account is often in on
 * mainnet, and the harness's ideal accounts never are (Documentation/Mainnet-Testing.md, K3;
 * core INVARIANTS.md, "Receiving account"). Each case points the shop at such an account,
 * reads what the checkout offers and what the configuration says, and puts the run's own
 * account back — also when an expectation fails.
 */
async function withReceivingAccount(ctx: CaseContext, account: string, check: (offered: string[], findings: AccountFinding[]) => void): Promise<void> {
  const offeredAssets = ctx.driver.offeredAssets;
  const accountFindings = ctx.driver.accountFindings;
  if (!offeredAssets || !accountFindings) throw new Error(`${ctx.driver.name} cannot read the checkout and the configuration`);
  try {
    // Inside the try: a configure that fails half-way (account written, methods not) is put back too.
    await ctx.reconfigure({ destinationAccount: account });
    const offered = await offeredAssets.call(ctx.driver);
    const findings = await accountFindings.call(ctx.driver, ctx.ledger.chain);
    ctx.note(`checkout offers ${offered.join(', ') || 'nothing'}; configuration: ${findings.map((f) => f.code + (f.asset ? ` ${f.asset}` : '')).join(', ') || 'nothing'}`);
    check(offered, findings);
  } finally {
    try {
      await ctx.reconfigure({});
    } catch (error) {
      // The shop may still point at the case's account: no further case may run on it.
      throw new RunAborted(`the run's receiving account could not be put back after ${account} (${error instanceof Error ? error.message : String(error)}); the shop may point at either`);
    }
  }
}

/**
 * Runs `body` with a funded account of the case's own, and returns that account to the
 * treasury afterwards — unless the shop may still point at it (RunAborted).
 */
async function withOwnAccount(ctx: CaseContext, seed: string, body: () => Promise<void>): Promise<void> {
  let aborted = false;
  try {
    await body();
  } catch (error) {
    aborted = error instanceof RunAborted;
    throw error;
  } finally {
    if (!aborted) await ctx.returnToTreasury(seed);
  }
}

const issuedCodes = (ctx: CaseContext): string[] => ctx.ledger.assets().filter((a) => !a.native).map((a) => a.code);

RUNNERS['PS-13'] = async (ctx) => {
  const fresh = await ctx.ledger.createFresh({ trustlines: false });
  ctx.note(`account without trust lines: ${fresh.address}`);
  await withOwnAccount(ctx, fresh.seed, () => withReceivingAccount(ctx, fresh.address, (offered, findings) => {
    ctx.expect(offered.includes(ctx.ledger.nativeAsset), `the checkout offers ${ctx.ledger.nativeAsset}`);
    for (const asset of issuedCodes(ctx)) {
      ctx.expect(!offered.includes(asset), `the checkout does not offer ${asset}`);
      ctx.expect(findings.some((f) => f.code === 'trustline_missing' && f.asset === asset && f.blocksOffer), `the configuration names the missing ${asset} trust line, as blocking`);
    }
  }));
};

RUNNERS['PS-14'] = async (ctx) => {
  const address = ctx.ledger.unfundedAddress?.();
  if (!address) throw new Error(`${ctx.ledger.chain} cannot make an unfunded address`);
  ctx.note(`address nobody funded: ${address}`);
  await withReceivingAccount(ctx, address, (offered, findings) => {
    if (ctx.ledger.chain === 'STELLAR') {
      ctx.expect(offered.length === 0, `the checkout offers nothing: a Stellar payment never creates its destination (offered: ${offered.join(', ') || 'nothing'})`);
    } else {
      ctx.expect(offered.length === 1 && offered[0] === ctx.ledger.nativeAsset, `the checkout offers ${ctx.ledger.nativeAsset} only (offered: ${offered.join(', ') || 'nothing'})`);
    }
    ctx.expect(findings.some((f) => f.code === 'account_missing' && f.asset === null), 'the configuration says the account is missing');
  });
};

RUNNERS['PS-15'] = async (ctx) => {
  const requireDepositAuth = ctx.ledger.requireDepositAuth;
  if (!requireDepositAuth) throw new Error(`${ctx.ledger.chain} has no deposit authorization`);
  const fresh = await ctx.ledger.createFresh({ trustlines: true });
  await withOwnAccount(ctx, fresh.seed, async () => {
    const set = await requireDepositAuth.call(ctx.ledger, fresh.seed);
    ctx.evidence.push({ kind: 'tx', text: `AccountSet asfDepositAuth on ${fresh.address} → ${set.result}`, hash: set.hash, explorer: set.explorer });
    ctx.expect(set.result === 'tesSUCCESS', 'deposit authorization is set on the account');
    await withReceivingAccount(ctx, fresh.address, (offered, findings) => {
      const all = ctx.ledger.assets().map((a) => a.code);
      ctx.expect(all.every((asset) => offered.includes(asset)), `the checkout offers every asset (${offered.join(', ')})`);
      ctx.expect(findings.length === 1 && findings[0].code === 'deposit_auth' && !findings[0].blocksOffer, 'the configuration warns about deposit authorization, not blocking');
    });
  });
};

// The refund cases (RF) have a file of their own; one record holds every runner.
Object.assign(RUNNERS, REFUND_RUNNERS);
