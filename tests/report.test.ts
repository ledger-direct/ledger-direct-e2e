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

/**
 * Only the section's own lines are the harness's to fill. A checklist line of another
 * section that starts with a case ID, a follow-up somebody noted, is theirs.
 */
describe('mergeIntoBody and the other sections', () => {
  const mixed: Report = {
    ...report,
    results: [
      { id: 'PS-05', title: 'Settled', target: 'shopware', outcome: 'pass', startedAt: '2026-12-06T09:00:00.000Z', durationMs: 1, states: [], evidence: [] },
      { id: 'RF-01', title: 'A whole payment goes back', target: 'shopware', outcome: 'pass', startedAt: '2026-12-06T09:00:00.000Z', durationMs: 1, states: [], evidence: [] },
      { id: 'PS-01', title: 'Waiting', target: 'shopware', outcome: 'skip', reason: 'not this time', startedAt: '2026-12-06T09:00:00.000Z', durationMs: 0, states: [], evidence: [] },
      { id: 'RF-13', title: 'Paid after cancelling', target: 'shopware', outcome: 'skip', reason: 'not automated yet', startedAt: '2026-12-06T09:00:00.000Z', durationMs: 0, states: [], evidence: [] },
    ],
  };
  const followUps = ['- [ ] PS-05', '- [ ] RF-01', '- [ ] PS-01', '- [ ] RF-13 Paid after cancelling'];
  const withFollowUps = `## Manual end-to-end tests

- [ ] PS-05 Settled
- [ ] RF-01 A whole payment goes back
- [ ] PS-01 Waiting
- [ ] RF-13 Paid after cancelling

## Follow-ups

${followUps.join('\n')}
`;

  it('fills and removes lines inside the section only, for payment and refund cases alike', () => {
    const merged = mergeIntoBody(withFollowUps, mixed);
    const [section, after] = merged.body.split('## Follow-ups');

    expect(section).toMatch(/- \[x\] PS-05 Settled — ld-e2e/);
    expect(section).toMatch(/- \[x\] RF-01 A whole payment goes back — ld-e2e/);
    expect(section).not.toContain('PS-01');
    expect(section).not.toContain('RF-13');
    expect(after.trim().split('\n')).toEqual(followUps);
    expect(merged.replaced).toEqual(['PS-05', 'RF-01']);
  });

  it('adds a case the section does not list, although another section names it', () => {
    const body = '## Manual end-to-end tests\n\n- [ ] Something by hand\n\n## Follow-ups\n\n- [ ] RF-01\n';
    const merged = mergeIntoBody(body, mixed);
    const [section, after] = merged.body.split('## Follow-ups');

    expect(merged.missing).toEqual(['PS-05', 'RF-01']);
    expect(section).toMatch(/- \[x\] RF-01 A whole payment goes back — ld-e2e/);
    expect(after.trim()).toBe('- [ ] RF-01');
  });

  it('fills the lines of a sub-section: a deeper heading does not end the section', () => {
    const body = `## Manual end-to-end tests

- [ ] PS-05 Settled
- [ ] PS-01 Waiting

### Refunds

- [ ] RF-01 A whole payment goes back
- [ ] RF-13 Paid after cancelling

## Follow-ups

- [ ] RF-01
`;
    const merged = mergeIntoBody(body, mixed);
    const [section, after] = merged.body.split('## Follow-ups');

    expect(merged.replaced).toEqual(['PS-05', 'RF-01']);
    expect(merged.missing).toEqual([]);
    expect(section.match(/RF-01/g)).toHaveLength(1);
    expect(section).toMatch(/### Refunds\n\n- \[x\] RF-01 A whole payment goes back — ld-e2e/);
    expect(section).not.toContain('RF-13');
    expect(after.trim()).toBe('- [ ] RF-01');
  });

  it('ends the section at a heading above its own level too, and reaches a line right before it', () => {
    const body = '### Manual end-to-end tests\n- [ ] PS-05 Settled\n# Notes\n- [ ] PS-05\n';
    const merged = mergeIntoBody(body, mixed);

    expect(merged.body).toMatch(/^### Manual end-to-end tests\n- \[x\] PS-05 Settled — ld-e2e/);
    expect(merged.body).toContain('# Notes\n- [ ] PS-05\n');
    expect(merged.replaced).toEqual(['PS-05']);
  });

  it('ends a deeper section at the next heading of its own level', () => {
    const body = '# Checks\n\n### Manual end-to-end tests\n\n- [ ] PS-05 Settled\n\n### By hand\n\n- [ ] PS-05\n';
    const merged = mergeIntoBody(body, mixed);

    expect(merged.body).toMatch(/### Manual end-to-end tests\n\n- \[x\] PS-05 Settled — ld-e2e/);
    expect(merged.body).toContain('### By hand\n\n- [ ] PS-05\n');
  });

  it('adds a missing case before a heading above the section\'s level, where the next run finds it again', () => {
    const body = '## Manual end-to-end tests\n\n- [ ] Something by hand\n\n# Notes\n\nfree text\n';
    const first = mergeIntoBody(body, mixed);
    const [section, notes] = first.body.split('# Notes');

    expect(first.missing).toEqual(['PS-05', 'RF-01']);
    expect(section).toMatch(/- \[x\] PS-05 Settled — ld-e2e/);
    expect(section).toMatch(/- \[x\] RF-01 A whole payment goes back — ld-e2e/);
    expect(notes).toBe('\n\nfree text\n');

    const second = mergeIntoBody(first.body, mixed);
    expect(second.missing).toEqual([]);
    expect(second.replaced).toEqual(['PS-05', 'RF-01']);
    expect(second.body).toBe(first.body);
  });

  it('adds a missing case to the section\'s own list, before its first sub-section', () => {
    const body = '## Manual end-to-end tests\n\n- [ ] Something by hand\n\n### Refunds\n\n- [ ] RF-01 A whole payment goes back\n\n## Follow-ups\n';
    const merged = mergeIntoBody(body, mixed);

    expect(merged.missing).toEqual(['PS-05']);
    expect(merged.body.indexOf('PS-05 Settled — ld-e2e')).toBeLessThan(merged.body.indexOf('### Refunds'));
    expect(merged.body.indexOf('PS-05 Settled — ld-e2e')).toBeGreaterThan(merged.body.indexOf('Something by hand'));
  });

  it('still reaches the last line of a section that ends the body without a line break', () => {
    const merged = mergeIntoBody('## Manual end-to-end tests\n\n- [ ] PS-05', mixed);

    expect(merged.replaced).toEqual(['PS-05']);
    expect(merged.body).toMatch(/- \[x\] PS-05 Settled — ld-e2e/);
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
