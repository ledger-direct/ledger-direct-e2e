import { describe, expect, it } from 'vitest';
import { mergeIntoBody } from '../src/report/pr.js';
import { markdownLines, type Report } from '../src/report/report.js';

const report: Report = {
  tool: 'ld-e2e', version: '0.1.0', target: 'prestashop', chain: 'XRPL', baseUrl: 'http://localhost:8080',
  receivingAccount: 'rRecv', network: 'testnet', startedAt: '2026-09-23T12:00:00.000Z',
  results: [
    { id: 'PS-05', title: 'Settled', target: 'prestashop', outcome: 'pass', startedAt: '2026-09-23T12:01:00.000Z', durationMs: 20000, states: ['settled'],
      evidence: [{ kind: 'order', text: 'order ABC (#12), page shows 0.5 XRP to rRecv tag 7, state waiting' }, { kind: 'tx', text: 'sent', hash: 'DEADBEEF01234567', explorer: 'https://testnet.xrpl.org/transactions/DEADBEEF01234567' }] },
    { id: 'PS-03', title: 'Partial, then topped up', target: 'prestashop', outcome: 'fail', reason: 'timed out', startedAt: '2026-09-23T12:02:00.000Z', durationMs: 1000, states: ['partial'], evidence: [] },
  ],
};

const body = `## What

Things.

## Manual end-to-end tests

- [ ] PS-05 Settled — send the exact amount
- [ ] PS-01 Waiting — nothing sent
- [ ] Guest order can poll (no ID, must stay)

## Notes

Keep me.`;

describe('mergeIntoBody and the refund cases', () => {
  const refundReport: Report = {
    ...report,
    results: [
      { id: 'RF-01', title: 'A whole payment goes back', target: 'shopware', outcome: 'pass', startedAt: '2026-12-06T09:00:00.000Z', durationMs: 20000, states: [],
        evidence: [{ kind: 'order', text: 'order 10042 (#abc), page shows 0.5 XRP to rRecv tag 7, state waiting' }, { kind: 'tx', text: 'merchant sent', hash: 'FEEDFACE01234567', explorer: 'https://testnet.xrpl.org/transactions/FEEDFACE01234567' }] },
      { id: 'RF-13', title: 'Paid after cancelling', target: 'shopware', outcome: 'skip', reason: 'not automated yet', startedAt: '2026-12-06T09:01:00.000Z', durationMs: 0, states: [], evidence: [] },
    ],
  };
  const refundBody = `## Manual end-to-end tests

- [ ] RF-01 A whole payment goes back — refund everything to the sender
- [ ] RF-13 Paid after cancelling
- [ ] RF-02 with a second partial refund the same day (a check of its own)
- [ ] PS-05 Settled
`;

  it('fills a refund case\'s placeholder like a payment case\'s', () => {
    const merged = mergeIntoBody(refundBody, refundReport);

    expect(merged.replaced).toEqual(['RF-01']);
    expect(merged.body).toMatch(/- \[x\] RF-01 A whole payment goes back — order 10042; tx \[`FEEDFACE…`\]/);
    expect(merged.body).not.toContain('refund everything to the sender');
  });

  it('removes the placeholder of a skipped refund case and keeps the lines that are not its own', () => {
    const merged = mergeIntoBody(refundBody, refundReport);

    expect(merged.body).not.toContain('RF-13');
    expect(merged.body).toContain('- [ ] RF-02 with a second partial refund the same day (a check of its own)');
    expect(merged.body).toContain('- [ ] PS-05 Settled');
  });

  it('is idempotent for refund rows too', () => {
    const once = mergeIntoBody(refundBody, refundReport).body;
    expect(mergeIntoBody(once, refundReport).body).toBe(once);
  });
});

describe('mergeIntoBody', () => {
  it('ticks passed cases, keeps failed ones open, leaves other lines alone', () => {
    const merged = mergeIntoBody(body, report);
    expect(merged.replaced).toEqual(['PS-05']);
    expect(merged.missing).toEqual(['PS-03']);
    expect(merged.body).toContain('- [x] PS-05 Settled — order ABC; tx [`DEADBEEF…`](https://testnet.xrpl.org/transactions/DEADBEEF01234567)');
    expect(merged.body).toContain('- [ ] PS-03 Partial, then topped up — states partial; **failed:** timed out');
    expect(merged.body).toContain('- [ ] PS-01 Waiting — nothing sent');
    expect(merged.body).toContain('- [ ] Guest order can poll (no ID, must stay)');
    expect(merged.body).toContain('## Notes\n\nKeep me.');
  });

  it('adds missing cases inside the section, before the next heading', () => {
    const merged = mergeIntoBody(body, report);
    const section = merged.body.slice(merged.body.indexOf('## Manual'), merged.body.indexOf('## Notes'));
    expect(section).toContain('PS-03');
  });

  it('is idempotent: a second merge replaces its own lines', () => {
    const once = mergeIntoBody(body, report).body;
    const twice = mergeIntoBody(once, report).body;
    expect(twice).toBe(once);
  });

  it('appends a section when the PR has none', () => {
    const merged = mergeIntoBody('## What\n\nThings.', report);
    expect(merged.body).toContain('## Manual end-to-end tests');
    expect(merged.body).toContain('- [x] PS-05');
  });

  it('never carries a seed into a line', () => {
    for (const line of markdownLines(report).values()) expect(line).not.toMatch(/\bs[1-9A-HJ-NP-Za-km-z]{25,35}\b/);
  });

  it('leaves a check of its own alone even when it starts with a case ID, and adds the result next to it', () => {
    const own = body.replace('- [ ] PS-01 Waiting — nothing sent', '- [ ] PS-05 below the base reserve: XRP not offered');
    const merged = mergeIntoBody(own, report);
    expect(merged.body).toContain('- [ ] PS-05 below the base reserve: XRP not offered');
    expect(merged.body).toContain('- [x] PS-05 Settled — order ABC');
  });

  it('leaves skipped cases out: a case that does not exist on the platform is no open item', () => {
    const withSkip: Report = { ...report, results: [...report.results, { id: 'PS-12', title: 'Headless: quote and status over the Store API', target: 'prestashop', outcome: 'skip', reason: 'not a case for prestashop', startedAt: '2026-09-23T12:03:00.000Z', durationMs: 0, states: [], evidence: [] }] };
    const merged = mergeIntoBody(body, withSkip);
    expect(merged.body).not.toContain('PS-12');
    expect(merged.missing).not.toContain('PS-12');
  });

  it('removes the placeholder of a skipped case, and keeps a check of its own for it', () => {
    const withSkip: Report = { ...report, results: [...report.results, { id: 'PS-12', title: 'Headless: quote and status over the Store API', target: 'prestashop', outcome: 'skip', reason: 'not a case for prestashop', startedAt: '2026-09-23T12:03:00.000Z', durationMs: 0, states: [], evidence: [] }] };
    const listed = body.replace('- [ ] PS-01 Waiting — nothing sent', '- [ ] PS-12\n- [ ] PS-12 by hand: the Store API answers in German too');
    const merged = mergeIntoBody(listed, withSkip);
    expect(merged.body).not.toMatch(/^- \[ \] PS-12$/m);
    expect(merged.body).toContain('- [ ] PS-12 by hand: the Store API answers in German too');
  });

  it('recognises its own earlier row for a case this catalogue does not know', () => {
    const later: Report = { ...report, results: [{ id: 'PS-98', title: 'A case from a newer harness', target: 'prestashop', outcome: 'pass', startedAt: '2026-09-24T09:00:00.000Z', durationMs: 1, states: [], evidence: [] }] };
    const earlier = body.replace('- [ ] PS-01 Waiting — nothing sent', '- [x] PS-98 A case from a newer harness — ld-e2e 0.1.0 on prestashop/XRPL, 2026-09-23 12:00 UTC');
    const merged = mergeIntoBody(earlier, later);
    expect(merged.body.match(/PS-98/g)).toHaveLength(1);
    expect(merged.body).toContain('2026-09-24 09:00 UTC');
  });
});
