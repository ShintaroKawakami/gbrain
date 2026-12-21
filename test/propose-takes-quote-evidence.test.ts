import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  runPhaseProposeTakes,
  parseExtractorOutput,
  buildTakeQuoteEvidence,
  locateQuote,
  proposalKey,
  type ProposeTakesExtractor,
} from '../src/core/cycle/propose-takes.ts';
import { formatTakeQuoteEvidence } from '../src/commands/takes.ts';
import type { OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

function context(): OperationContext {
  return {
    engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never,
    dryRun: false, remote: false, sourceId: 'default',
  };
}

describe('quote parsing', () => {
  test('keeps a valid quote and drops an over-long one', () => {
    const long = 'x'.repeat(401);
    const out = parseExtractorOutput(JSON.stringify([
      { claim_text: 'A', kind: 'take', holder: 'brain', weight: 0.5, quote: '  DTC is coming back  ' },
      { claim_text: 'B', kind: 'take', holder: 'brain', weight: 0.5, quote: long },
      { claim_text: 'C', kind: 'take', holder: 'brain', weight: 0.5, quote: '' },
    ]));
    expect(out[0]!.quote).toBe('DTC is coming back');
    expect(out[1]!.quote).toBeUndefined();
    expect(out[2]!.quote).toBeUndefined();
  });
});

describe('evidence builder', () => {
  const body = 'Intro line.\nI think   DTC is\n quietly coming back.\nEnd.';
  test('whitespace-normalized match yields evidence with span', () => {
    const ev = buildTakeQuoteEvidence(body, 'DTC is quietly coming back', 'h1')!;
    expect(ev.type).toBe('take_proposal_quote');
    expect(ev.version).toBe(1);
    expect(ev.content_hash).toBe('h1');
    expect(body.slice(ev.start as number, ev.end as number).replace(/\s+/g, ' ')).toBe('DTC is quietly coming back');
    expect('reason' in ev).toBe(false);
  });
  test('non-substring quote yields null', () => {
    expect(buildTakeQuoteEvidence(body, 'not on the page', 'h1')).toBeNull();
    expect(locateQuote(body, undefined)).toBeNull();
  });
});

describe('insert path', () => {
  test('stores evidence only for verified quotes', async () => {
    await engine.putPage('wiki/essays/q', {
      title: 'q', type: 'analysis' as never,
      compiled_truth: 'I bet alice wins the round.', frontmatter: {}, timeline: '',
    });
    const extractor: ProposeTakesExtractor = async () => [
      { claim_text: 'Alice wins', kind: 'bet', holder: 'brain', weight: 0.7, quote: 'I bet alice wins the round.' },
      { claim_text: 'Bob loses', kind: 'take', holder: 'brain', weight: 0.5, quote: 'invented text' },
    ];
    await runPhaseProposeTakes(context(), { extractor });
    const rows = await engine.executeRaw<{ claim_text: string; status: string; evidence: unknown }>(
      `SELECT claim_text, status, evidence FROM take_proposals WHERE page_slug = 'wiki/essays/q' ORDER BY claim_text`,
    );
    const alice = rows.find(r => r.claim_text === 'Alice wins')!;
    const bob = rows.find(r => r.claim_text === 'Bob loses')!;
    const ev = (typeof alice.evidence === 'string' ? JSON.parse(alice.evidence) : alice.evidence) as Record<string, unknown>;
    expect(alice.status).toBe('pending');
    expect(ev.type).toBe('take_proposal_quote');
    expect(ev.quote).toBe('I bet alice wins the round.');
    expect(ev.content_hash).toBe(proposalKey('I bet alice wins the round.'));
    expect(bob.evidence).toBeNull();
  });
});

describe('CLI display', () => {
  const ev = { version: 1, type: 'take_proposal_quote', quote: 'Some excerpt', content_hash: 'h1', start: 0, end: 12 };
  test('shows the quote without a stale marker when hash matches', () => {
    const out = formatTakeQuoteEvidence(ev, 'h1');
    expect(out).toContain('Evidence: "Some excerpt"');
    expect(out).not.toContain('page changed');
  });
  test('flags a changed or missing page', () => {
    expect(formatTakeQuoteEvidence(ev, 'h2')).toContain('page changed since this proposal');
    expect(formatTakeQuoteEvidence(JSON.stringify(ev), undefined)).toContain('page changed since this proposal');
  });
  test('truncates long quotes and ignores other evidence types', () => {
    const long = { ...ev, quote: 'y'.repeat(300) };
    expect(formatTakeQuoteEvidence(long, 'h1')).toContain('y'.repeat(240) + '…');
    expect(formatTakeQuoteEvidence({ reason: 'subject_unknown' }, 'h1')).toBe('');
    expect(formatTakeQuoteEvidence(null, 'h1')).toBe('');
  });
});
