/** Who can see entityless review evidence, and which facts may reach a published take. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadConfig, type GBrainConfig } from '../src/core/config.ts';
import { produceEntitylessFactProposals } from '../src/core/cycle/entityless-proposals.ts';
import { acceptProposal } from '../src/core/take-proposals.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const testHome = mkdtempSync(join(tmpdir(), 'gbrain-entityless-access-home-'));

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

const config = (): GBrainConfig => loadConfig() ?? { engine: 'pglite' } as GBrainConfig;

async function seedPage(slug: string, sourceId = 'default', frontmatter: Record<string, unknown> = {}): Promise<void> {
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Synthetic body.', frontmatter }, { sourceId });
}

async function seedFacts(prefix: string, options: { sourceId?: string; pageSlug?: string } = {}): Promise<number[]> {
  const vector = `[${[1, ...new Array(1535).fill(0)].join(',')}]`;
  const ids: number[] = [];
  for (let index = 0; index < 3; index++) {
    const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts
        (source_id,entity_slug,fact,kind,visibility,notability,valid_from,source,source_session,confidence,
         embedding,embedded_at,embedding_model,embedded_text_hash,source_markdown_slug)
      VALUES ($1,NULL,$2,'fact','world','medium',now()-interval '30 hours','entityless-access','s',0.8,$3::vector,now(),
        'openai:text-embedding-3-large',md5($2),$4) RETURNING id`,
    [options.sourceId ?? 'default', `${prefix} ${index}`, vector, options.pageSlug ?? null]);
    ids.push(Number(row!.id));
  }
  return ids;
}

async function proposals(sourceId = 'default') {
  return engine.executeRaw<{ id: number; status: string; claim_text: string; evidence: string }>(
    'SELECT id,status,claim_text,evidence::text AS evidence FROM take_proposals WHERE source_id=$1 ORDER BY id', [sourceId]);
}

test('origins under a folder rule or a purged member page never become evidence, with or without a target page', async () => isolated(async () => {
  await engine.executeRaw("INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING");
  await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision)
    VALUES('default','r1','partners/',ARRAY['member:alice-example'],1)`);
  await seedPage('partners/deal');
  await seedPage('notes/folder-target');
  await seedFacts('folder rule claim', { pageSlug: 'partners/deal' });
  await seedFacts('purged folder claim', { pageSlug: 'partners/gone' });
  await seedFacts('purged member claim', { pageSlug: 'memory/members/bob-example' });

  for (const targetSlug of ['notes/folder-target', 'notes/not-yet-there']) {
    expect((await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug })).inserted).toBe(0);
  }
  expect(await proposals()).toHaveLength(0);
}));

test('an origin that becomes reader-limited after review refuses local acceptance and writes no take', async () => isolated(async () => {
  await engine.setConfig('sync.write_through', 'false');
  await seedPage('notes/open-origin');
  await seedPage('notes/late-target');
  await seedFacts('late restriction claim', { pageSlug: 'notes/open-origin' });
  expect((await produceEntitylessFactProposals(engine, { sourceId: 'default', targetSlug: 'notes/late-target' })).inserted).toBe(1);
  const [row] = await proposals();
  await seedPage('notes/open-origin', 'default', { readable_by: ['member:bob-example'] });

  await expect(acceptProposal({ engine, sourceId: 'default', config: config() }, Number(row!.id))).rejects.toThrow('source facts changed');
  expect(await engine.listTakes({ page_slug: 'notes/late-target' })).toHaveLength(0);
  expect((await proposals())[0]!.status).toBe('evidence_pending');
}));

test('a remote caller never reads a pending claim from an owner-only source', async () => isolated(async () => {
  await engine.executeRaw(`INSERT INTO sources (id,name,config) VALUES ('vault-example','vault-example','{"owner_only":true}')`);
  await seedPage('notes/vault-target', 'vault-example');
  await seedFacts('vaultonlyclaim', { sourceId: 'vault-example' });
  expect((await produceEntitylessFactProposals(engine, { sourceId: 'vault-example', targetSlug: 'notes/vault-target' })).inserted).toBe(1);
  expect(await proposals('default')).toHaveLength(0);

  for (const [tool, args] of [['takes_list', {}], ['takes_search', { query: 'vaultonlyclaim' }],
    ['get_page', { slug: 'notes/vault-target', include_content: true }]] as const) {
    const response = await dispatchToolCall(engine, tool, { ...args }, { remote: true, sourceId: 'vault-example' });
    for (let index = 0; index < 3; index++) expect(response.content[0]!.text).not.toContain(`vaultonlyclaim ${index}`);
  }
}));
