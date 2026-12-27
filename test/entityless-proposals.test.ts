import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import { produceEntitylessFactProposals } from '../src/core/cycle/entityless-proposals.ts';
import { assertEntitylessProposalCurrent } from '../src/core/persistence/entityless-proposal-evidence.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { stableJson } from '../src/core/persistence/digest.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const testHome = mkdtempSync(join(tmpdir(), 'gbrain-entityless-proposals-home-'));

beforeAll(async () => {
  await withEnv({ HOME: testHome, GBRAIN_HOME: testHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });
});

afterAll(async () => {
  await withEnv({ HOME: testHome, GBRAIN_HOME: testHome }, async () => {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  });
  rmSync(testHome, { recursive: true, force: true });
});

async function isolated<T>(run: () => Promise<T>): Promise<T> {
  return withEnv({ HOME: testHome, GBRAIN_HOME: testHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    await resetPgliteState(engine);
    try { return await run(); }
    finally { await disposePersistenceConsumer(engine); }
  });
}

const oldTimestamp = () => new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString();
const recentTimestamp = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

function unitVector(component = 0): string {
  const vector = new Float32Array(1536);
  vector[component] = 1;
  return `[${Array.from(vector).join(',')}]`;
}

async function seedTarget(slug: string, visibility: 'world' | 'private' = 'world'): Promise<{ id: number; revision: string }> {
  await engine.putPage(slug, {
    type: 'note', title: 'Review target', compiled_truth: 'Target page body.',
    frontmatter: visibility === 'private' ? { visibility: 'private' } : {},
  }, { sourceId: 'default' });
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  if (!snapshot) throw new Error('test target was not created');
  return { id: Number(snapshot.page.id), revision: snapshot.revision };
}

async function seedFact(options: { sourceId?: string; text: string; visibility?: 'world' | 'private'; validFrom?: string;
  session?: string; embedding?: string | null; vectorComponent?: number; pageSlug?: string }): Promise<number> {
  const sourceId = options.sourceId ?? 'default';
  const rows = await engine.executeRaw<{ id: number }>(`INSERT INTO facts
      (source_id,entity_slug,fact,kind,visibility,notability,valid_from,source,source_session,confidence,
       embedding,embedded_at,embedding_model,embedded_text_hash,source_markdown_slug)
    VALUES ($1,NULL,$2,'fact',$3,'medium',$4::timestamptz,'entityless-test',$5,0.8,$6::vector,$4::timestamptz,
      'openai:text-embedding-3-large',md5($2),$7) RETURNING id`,
  [sourceId, options.text, options.visibility ?? 'world', options.validFrom ?? oldTimestamp(),
    options.session ?? `session-${options.text}`, options.embedding === undefined ? unitVector(options.vectorComponent) : options.embedding,
    options.pageSlug ?? null]);
  return Number(rows[0]!.id);
}

async function factBytes(sourceId = 'default') {
  const rows = await engine.executeRaw(`SELECT id,source_id,entity_slug,fact,kind,visibility,notability,context,valid_from,valid_until,
      expired_at,superseded_by,consolidated_at,consolidated_into,source,source_session,confidence,embedding::text AS embedding,
      embedded_at,embedding_model,embedded_text_hash,source_markdown_slug,row_num,claim_metric,claim_value,claim_unit,
      claim_period,event_type,dimension,value,dim_status
    FROM facts WHERE source_id=$1 ORDER BY id`, [sourceId]);
  return stableJson(rows);
}

async function recallFacts() {
  const response = await dispatchToolCall(engine, 'recall', { source_id: 'default' }, { remote: false, sourceId: 'default' });
  expect(response.isError).toBeFalsy();
  return (JSON.parse(response.content[0]!.text) as { facts: Array<{ fact: string }> }).facts.map(row => row.fact).sort();
}

function readEvidence(value: unknown): Record<string, unknown> {
  return (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown>;
}

test('entityless review stays source-scoped, visibility-separated and outside normal takes or recall', async () => isolated(async () => {
  await engine.executeRaw("INSERT INTO sources (id,name) VALUES ('other-source-example','Other Source Example')");
  await seedTarget('notes/entityless-target');
  const sourceFacts: number[] = [];
  for (const visibility of ['world', 'private'] as const) {
    for (let index = 0; index < 3; index++) {
      sourceFacts.push(await seedFact({ text: `${visibility} synthetic claim ${index}`, visibility, session: `${visibility}-session-${index}` }));
    }
  }
  const otherIds: number[] = [];
  for (let index = 0; index < 3; index++) {
    otherIds.push(await seedFact({ sourceId: 'other-source-example', text: `world synthetic claim ${index}`, session: `other-session-${index}` }));
  }

  const beforeFacts = await factBytes();
  const beforeRecall = await recallFacts();
  const beforeTarget = await engine.readPageSnapshot('notes/entityless-target', { sourceId: 'default' });
  const first = await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/entityless-target' });
  expect(first.details.entityless_proposals_created).toBe(2);
  expect(await factBytes()).toBe(beforeFacts);

  const proposals = await engine.executeRaw<{ id: number; source_id: string; status: string; claim_text: string; evidence: unknown }>(
    "SELECT id,source_id,status,claim_text,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(proposals).toHaveLength(2);
  const evidence = proposals.map(row => readEvidence(row.evidence));
  expect(new Set(evidence.map(row => row.visibility))).toEqual(new Set(['world', 'private']));
  for (const proposal of proposals) {
    expect(proposal.source_id).toBe('default');
    expect(proposal.status).toBe('evidence_pending');
    const record = readEvidence(proposal.evidence);
    expect(record.reason).toBe('subject_unknown');
    expect(record.contradictions).toBe('unverified');
    expect(record.source_incarnation).toBeTruthy();
    expect((record.target as Record<string, unknown>).revision).toBe(beforeTarget?.revision);
    const facts = record.facts as Array<Record<string, unknown>>;
    expect(facts.length).toBe(3);
    expect(facts.every(fact => fact.source_id === 'default' && fact.entity_slug === null && fact.visibility === record.visibility)).toBe(true);
    expect(facts.map(fact => Number(fact.id)).some(id => otherIds.includes(id))).toBe(false);
    expect(facts.every(fact => sourceFacts.includes(Number(fact.id)))).toBe(true);
    expect(facts.every(fact => typeof fact.source_session === 'string' && typeof fact.source === 'string')).toBe(true);
  }

  expect(await engine.listTakes({ page_slug: 'notes/entityless-target' })).toHaveLength(0);
  const page = await engine.getPage('notes/entityless-target', { sourceId: 'default' });
  expect(page?.compiled_truth).toBe('Target page body.');
  expect(await engine.executeRaw('SELECT id FROM content_chunks WHERE page_id=$1', [beforeTarget!.page.id])).toHaveLength(0);
  expect(await recallFacts()).toEqual(beforeRecall);

  const rerun = await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/entityless-target' });
  expect(rerun.details.entityless_proposals_created).toBe(0);
  expect(await engine.executeRaw("SELECT id FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'")).toHaveLength(2);
  expect(await factBytes()).toBe(beforeFacts);
}));

test('entityless candidates enforce age and balance evidence groups above the 100-fact bound', async () => isolated(async () => {
  for (let index = 0; index < 3; index++) {
    await seedFact({ text: `recent synthetic fact ${index}`, validFrom: recentTimestamp() });
  }
  const young = await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/missing-target' });
  expect(young.details.entityless_proposals_created).toBe(0);

  await resetPgliteState(engine);
  for (let index = 0; index < 103; index++) {
    await seedFact({ text: `bounded synthetic fact ${index}` });
  }
  const bounded = await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/missing-target' });
  expect(bounded.details.entityless_proposals_created).toBe(2);
  const proposals = await engine.executeRaw<{ id: number; evidence: unknown }>(
    "SELECT id,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(proposals).toHaveLength(2);
  const evidenceGroups = proposals.map(proposal => readEvidence(proposal.evidence));
  expect(evidenceGroups.map(evidence => (evidence.facts as unknown[]).length)).toEqual([52, 51]);
  expect(evidenceGroups.every(evidence => (evidence.target as Record<string, unknown>).revision === null)).toBe(true);
  const proposedIds = evidenceGroups.flatMap(evidence =>
    (evidence.facts as Array<Record<string, unknown>>).map(fact => Number(fact.id))).sort((a, b) => a - b);
  const allFactIds = (await engine.executeRaw<{ id: number }>('SELECT id FROM facts ORDER BY id')).map(fact => Number(fact.id));
  expect(proposedIds).toEqual(allFactIds);
  expect(await engine.executeRaw("SELECT id FROM pages WHERE source_id='default' AND slug='notes/missing-target'")).toHaveLength(0);

  const complete = await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug: 'notes/missing-target' });
  expect(complete).toEqual({ scanned: 0, inserted: 0, clusters: 0 });
  expect(await engine.executeRaw("SELECT id FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'")).toHaveLength(2);
}));

test('keyset batches keep 99 singleton plus 3 similar facts together across the boundary', async () => isolated(async () => {
  for (const singletonCount of [99, 100]) {
    if (singletonCount > 99) await resetPgliteState(engine);
    const singletonIds: number[] = [];
    for (let index = 0; index < singletonCount; index++) {
      singletonIds.push(await seedFact({ text: `unembedded singleton ${singletonCount}-${index}`, embedding: null }));
    }
    const clusterIds: number[] = [];
    for (let index = 0; index < 3; index++) {
      clusterIds.push(await seedFact({ text: `later embedded cluster ${singletonCount}-${index}` }));
    }

    const result = await produceEntitylessFactProposals(engine, {
      sourceId: 'default', targetSlug: `notes/later-group-${singletonCount}`,
    });
    expect(result).toEqual({ scanned: singletonCount + 3, inserted: 1, clusters: 1 });
    const [proposal] = await engine.executeRaw<{ evidence: unknown }>(
      "SELECT evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'");
    const evidence = readEvidence(proposal!.evidence);
    const proposedIds = (evidence.facts as Array<Record<string, unknown>>).map(fact => Number(fact.id));
    expect(proposedIds).toEqual(clusterIds);
    expect(proposedIds.some(id => singletonIds.includes(id))).toBe(false);
  }
}));

test('a 101-fact candidate cluster is fully covered by balanced evidence groups', async () => isolated(async () => {
  for (let index = 0; index < 101; index++) await seedFact({ text: `101-fact synthetic claim ${index}` });

  const result = await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug: 'notes/101-facts' });
  expect(result).toEqual({ scanned: 101, inserted: 2, clusters: 2 });
  const proposals = await engine.executeRaw<{ evidence: unknown }>(
    "SELECT evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(proposals).toHaveLength(2);
  const evidenceGroups = proposals.map(proposal => readEvidence(proposal.evidence));
  expect(evidenceGroups.map(evidence => (evidence.facts as unknown[]).length)).toEqual([51, 50]);
  const proposedIds = evidenceGroups.flatMap(evidence =>
    (evidence.facts as Array<Record<string, unknown>>).map(fact => Number(fact.id))).sort((a, b) => a - b);
  const allFactIds = (await engine.executeRaw<{ id: number }>('SELECT id FROM facts ORDER BY id')).map(fact => Number(fact.id));
  expect(proposedIds).toEqual(allFactIds);

  expect(await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug: 'notes/101-facts' }))
    .toEqual({ scanned: 0, inserted: 0, clusters: 0 });
}));

test('the three-fact initial gate permits only previously reviewed two-fact groups to refresh', async () => isolated(async () => {
  const targetSlug = 'notes/reviewed-pairs';
  await seedTarget(targetSlug);
  const groupAIds = [
    await seedFact({ text: 'review group A synthetic fact 0', vectorComponent: 0 }),
    await seedFact({ text: 'review group A synthetic fact 1', vectorComponent: 0 }),
  ];
  expect((await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug })).inserted).toBe(0);

  const groupBIds = [
    await seedFact({ text: 'review group B synthetic fact 0', vectorComponent: 1 }),
    await seedFact({ text: 'review group B synthetic fact 1', vectorComponent: 1 }),
  ];
  const first = await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug });
  expect(first).toEqual({ scanned: 4, inserted: 2, clusters: 2 });
  const original = await engine.executeRaw<{ id: number; status: string; evidence: unknown }>(
    "SELECT id,status,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(original).toHaveLength(2);
  const groupA = original.find(row => (readEvidence(row.evidence).facts as Array<Record<string, unknown>>)
    .every(fact => groupAIds.includes(Number(fact.id))));
  const groupB = original.find(row => (readEvidence(row.evidence).facts as Array<Record<string, unknown>>)
    .every(fact => groupBIds.includes(Number(fact.id))));
  expect(groupA).toBeTruthy();
  expect(groupB).toBeTruthy();

  await engine.executeRaw("UPDATE take_proposals SET status='evidence_accepted' WHERE id=$1", [groupA!.id]);
  await engine.putPage(targetSlug, {
    type: 'note', title: 'Review target', compiled_truth: 'Target page revised after group A review.', frontmatter: {},
  }, { sourceId: 'default' });
  await engine.executeRaw('UPDATE facts SET confidence=confidence-0.01 WHERE id=$1', [groupBIds[1]!]);
  const revisedTarget = await engine.readPageSnapshot(targetSlug, { sourceId: 'default' });
  const beforeRefresh = await factBytes();
  const refreshed = await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug });
  expect(refreshed).toEqual({ scanned: 2, inserted: 1, clusters: 1 });
  const after = await engine.executeRaw<{ id: number; status: string; evidence: unknown }>(
    "SELECT id,status,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(after).toHaveLength(3);
  expect(after.find(row => Number(row.id) === Number(groupB!.id))?.status).toBe('evidence_pending');
  const newGroupB = after.find(row => Number(row.id) !== Number(groupB!.id)
    && (readEvidence(row.evidence).facts as Array<Record<string, unknown>>).map(fact => Number(fact.id)).sort((a, b) => a - b)
      .join(',') === [...groupBIds].sort((a, b) => a - b).join(','));
  expect(newGroupB?.status).toBe('evidence_pending');
  expect((readEvidence(newGroupB!.evidence).target as Record<string, unknown>).revision).toBe(revisedTarget!.revision);
  expect(await factBytes()).toBe(beforeRefresh);
}));

test('unchanged rejected and accepted evidence stays covered while a changed fact regenerates its original group', async () => isolated(async () => {
  for (let index = 0; index < 3; index++) await seedFact({ text: `reviewed synthetic fact ${index}` });
  const first = await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/review-target' });
  expect(first.details.entityless_proposals_created).toBe(1);
  const [original] = await engine.executeRaw<{ id: number; evidence: unknown }>(
    "SELECT id,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'");
  await engine.executeRaw("UPDATE take_proposals SET status='evidence_rejected' WHERE id=$1", [original!.id]);
  expect((await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/review-target' }))
    .details.entityless_proposals_created).toBe(0);
  await seedTarget('notes/review-target');
  expect((await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/review-target' }))
    .details.entityless_proposals_created).toBe(0);

  const originalEvidence = readEvidence(original!.evidence);
  const originalFacts = originalEvidence.facts as Array<Record<string, unknown>>;
  await engine.executeRaw('UPDATE facts SET confidence=confidence-0.01 WHERE id=$1', [Number(originalFacts[1]!.id)]);
  expect((await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/review-target' }))
    .details.entityless_proposals_created).toBe(1);
  const afterChange = await engine.executeRaw<{ id: number; evidence: unknown; status: string }>(
    "SELECT id,evidence,status FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(afterChange).toHaveLength(2);
  expect(afterChange[0]!.status).toBe('evidence_rejected');
  expect((readEvidence(afterChange[1]!.evidence).facts as Array<Record<string, unknown>>).map(fact => Number(fact.id)))
    .toEqual(originalFacts.map(fact => Number(fact.id)));
  await engine.executeRaw("UPDATE take_proposals SET status='evidence_accepted' WHERE id=$1", [afterChange[1]!.id]);
  await engine.putPage('notes/review-target', {
    type: 'note', title: 'Review target', compiled_truth: 'Target page body revised.', frontmatter: {},
  }, { sourceId: 'default' });
  expect((await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/review-target' }))
    .details.entityless_proposals_created).toBe(0);
  expect(await engine.executeRaw("SELECT id FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'")).toHaveLength(2);
}));

test('target readiness and later target revisions regenerate the full changed fact group', async () => isolated(async () => {
  for (let index = 0; index < 3; index++) await seedFact({ text: `target revision synthetic fact ${index}` });
  await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/late-target' });
  const [original] = await engine.executeRaw<{ evidence: unknown }>(
    "SELECT evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'");
  const originalEvidence = readEvidence(original!.evidence);
  const originalFacts = originalEvidence.facts as Array<Record<string, unknown>>;
  await engine.executeRaw('UPDATE facts SET confidence=confidence-0.01 WHERE id=$1', [Number(originalFacts[1]!.id)]);
  await seedTarget('notes/late-target');
  const factsAfterEdit = await factBytes();

  expect((await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/late-target' }))
    .details.entityless_proposals_created).toBe(1);
  let proposals = await engine.executeRaw<{ evidence: unknown }>(
    "SELECT evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(proposals).toHaveLength(2);
  const readyEvidence = readEvidence(proposals[1]!.evidence);
  expect((readyEvidence.target as Record<string, unknown>).revision).toBeTruthy();
  expect((readyEvidence.facts as Array<Record<string, unknown>>).map(fact => Number(fact.id)))
    .toEqual(originalFacts.map(fact => Number(fact.id)));
  expect((readyEvidence.facts as Array<Record<string, unknown>>).find(fact => Number(fact.id) === Number(originalFacts[1]!.id))?.confidence)
    .toBe(Number(originalFacts[1]!.confidence) - 0.01);
  expect(await factBytes()).toBe(factsAfterEdit);

  await engine.putPage('notes/late-target', {
    type: 'note', title: 'Review target', compiled_truth: 'Target page body revised.', frontmatter: {},
  }, { sourceId: 'default' });
  const revisedTarget = await engine.readPageSnapshot('notes/late-target', { sourceId: 'default' });
  expect(revisedTarget).toBeTruthy();
  expect((await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/late-target' }))
    .details.entityless_proposals_created).toBe(1);
  proposals = await engine.executeRaw<{ evidence: unknown }>(
    "SELECT evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(proposals).toHaveLength(3);
  const revisedEvidence = readEvidence(proposals[2]!.evidence);
  expect((revisedEvidence.target as Record<string, unknown>).revision).toBe(revisedTarget!.revision);
  expect((revisedEvidence.facts as Array<Record<string, unknown>>).map(fact => Number(fact.id)))
    .toEqual(originalFacts.map(fact => Number(fact.id)));
  expect(await factBytes()).toBe(factsAfterEdit);
}));

test('legacy producer identity keeps NULL evidence beside the versioned review evidence row', async () => isolated(async () => {
  for (let index = 0; index < 3; index++) await seedFact({ text: `collision synthetic fact ${index}` });
  await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/collision-target' });
  const [review] = await engine.executeRaw<{ source_id: string; page_slug: string; content_hash: string; claim_text: string; evidence: unknown }>(
    "SELECT source_id,page_slug,content_hash,claim_text,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'");
  await engine.executeRaw(`INSERT INTO take_proposals
      (source_id,page_slug,content_hash,prompt_version,proposal_run_id,status,claim_text,kind,holder,weight,domain,model_id)
    VALUES ($1,$2,$3,'legacy-entityless-producer-v0','legacy-entityless-run','pending',$4,'fact','self',0.8,
      'entityless-review','deterministic:legacy-fixture')`,
  [review!.source_id, review!.page_slug, review!.content_hash, review!.claim_text]);
  await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/collision-target' });
  const rows = await engine.executeRaw<{ prompt_version: string; status: string; evidence: unknown }>(`SELECT prompt_version,status,evidence
    FROM take_proposals WHERE source_id=$1 AND page_slug=$2 AND content_hash=$3 AND claim_text=$4 ORDER BY prompt_version`,
  [review!.source_id, review!.page_slug, review!.content_hash, review!.claim_text]);
  expect(rows).toHaveLength(2);
  const legacy = rows.find(row => row.prompt_version === 'legacy-entityless-producer-v0');
  const versioned = rows.find(row => row.prompt_version === 'entityless-fact-review-v1');
  expect(legacy?.status).toBe('pending');
  expect(legacy?.evidence).toBeNull();
  expect(versioned?.status).toBe('evidence_pending');
  expect(readEvidence(versioned!.evidence).version).toBe(1);
}));

test('the internal opt-in requires a concrete source and a nonblank explicit target', async () => isolated(async () => {
  const missingSource = await runPhaseConsolidate(engine, { entitylessProposalTargetSlug: 'notes/target' });
  const missingTarget = await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: '   ' });
  expect(missingSource.error?.code).toBe('entityless_proposal_scope_required');
  expect(missingTarget.error?.code).toBe('entityless_proposal_scope_required');
  expect(await engine.executeRaw("SELECT id FROM take_proposals WHERE prompt_version='entityless-fact-review-v1'")).toHaveLength(0);
}));

test('facts only another member can read never enter entityless proposals or their evidence', async () => isolated(async () => {
  await engine.putPage('memory/members/bob-example', {
    type: 'note', title: 'Bob member page', compiled_truth: 'Only bob reads this member page.',
    frontmatter: { readable_by: ['member:bob-example'] },
  }, { sourceId: 'default' });
  await engine.putPage('notes/bob-only', {
    type: 'note', title: 'Reader-named page', compiled_truth: 'Only bob reads this page.',
    frontmatter: { readable_by: ['member:bob-example'] },
  }, { sourceId: 'default' });
  await engine.putPage('notes/private-origin', {
    type: 'note', title: 'Private origin page', compiled_truth: 'A private page a world fact came from.',
    frontmatter: { visibility: 'private' },
  }, { sourceId: 'default' });
  const target = await seedTarget('notes/reader-scope-target');
  expect(target.revision).toBeTruthy();

  const memberPageIds: number[] = [];
  for (let index = 0; index < 3; index++) {
    memberPageIds.push(await seedFact({ text: `member page synthetic fact ${index}`, pageSlug: 'memory/members/bob-example' }));
  }
  const readerPageIds: number[] = [];
  for (let index = 0; index < 3; index++) {
    readerPageIds.push(await seedFact({ text: `reader page synthetic fact ${index}`, pageSlug: 'notes/bob-only' }));
  }
  const privateOriginIds: number[] = [];
  for (let index = 0; index < 3; index++) {
    privateOriginIds.push(await seedFact({ text: `private origin synthetic fact ${index}`, pageSlug: 'notes/private-origin' }));
  }
  const eligibleIds: number[] = [];
  for (let index = 0; index < 3; index++) {
    eligibleIds.push(await seedFact({ text: `eligible synthetic fact ${index}` }));
  }

  const result = await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug: 'notes/reader-scope-target' });
  expect(result.inserted).toBe(1);
  const proposals = await engine.executeRaw<{ id: number; evidence: unknown }>(
    "SELECT id,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(proposals).toHaveLength(1);
  const evidence = readEvidence(proposals[0]!.evidence);
  const proposedIds = (evidence.facts as Array<Record<string, unknown>>).map(fact => Number(fact.id)).sort((a, b) => a - b);
  expect(proposedIds).toEqual([...eligibleIds].sort((a, b) => a - b));
  expect(proposedIds.some(id => memberPageIds.includes(id))).toBe(false);
  expect(proposedIds.some(id => readerPageIds.includes(id))).toBe(false);
  expect(proposedIds.some(id => privateOriginIds.includes(id))).toBe(false);
  const phase = await runPhaseConsolidate(engine, { sourceId: 'default', entitylessProposalTargetSlug: 'notes/reader-scope-target' });
  expect(phase.details.entityless_proposals_created).toBe(0);
}));

test('an existing proposal whose facts a reader-named page now holds fails its evidence recheck', async () => isolated(async () => {
  await seedTarget('notes/gained-readers-target');
  const factIds: number[] = [];
  for (let index = 0; index < 3; index++) {
    factIds.push(await seedFact({ text: `gained readers synthetic fact ${index}`, pageSlug: 'notes/gained-readers' }));
  }
  const first = await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug: 'notes/gained-readers-target' });
  expect(first.inserted).toBe(1);
  const [record] = await engine.executeRaw<{ id: number; source_id: string; page_slug: string; claim_text: string;
    kind: string; holder: string; weight: number; status: string; evidence: unknown }>(
    "SELECT id,source_id,page_slug,claim_text,kind,holder,weight,status,evidence FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id");
  expect(record).toBeTruthy();
  expect((readEvidence(record!.evidence).facts as Array<Record<string, unknown>>).map(fact => Number(fact.id)).sort((a, b) => a - b))
    .toEqual([...factIds].sort((a, b) => a - b));

  // The origin page appears and names a single other reader: the facts are unchanged
  // bytes, but they now sit where only that member can read them.
  await engine.putPage('notes/gained-readers', {
    type: 'note', title: 'Gained readers', compiled_truth: 'Only bob reads this page.',
    frontmatter: { readable_by: ['member:bob-example'] },
  }, { sourceId: 'default' });

  await expect(assertEntitylessProposalCurrent(engine, record!)).rejects.toThrow('The source facts changed after review');
  // The producer no longer covers them either, so no fresh proposal regenerates.
  expect((await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug: 'notes/gained-readers-target' })).inserted).toBe(0);
  expect((await engine.executeRaw<{ id: number }>(
    "SELECT id FROM take_proposals WHERE prompt_version='entityless-fact-review-v1' ORDER BY id")).map(row => Number(row.id)))
    .toEqual([Number(record!.id)]);
}));
