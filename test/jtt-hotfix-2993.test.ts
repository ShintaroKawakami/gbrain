/**
 * JTT hotfix 2993 (part 1) regression tests (repo-less PGLite / isolated Postgres, synthetic data only).
 *
 * Forgetting one person's fact must not silently expire a different person's
 * unbacked name-tag fact (or an empty-entity fact), and remembering a claim
 * that a withdrawal trigger would expire must refuse with fact_withdrawn
 * instead of reporting inserted (covers forget, forget_fact, correct).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isFactWithdrawn } from '../src/core/facts/withdrawal.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';

const noTty: TerminalProbe = { env: {}, stdinIsTTY: false, stderrIsTTY: false };

let engine: BrainEngine;
let closePg: (() => Promise<void>) | null = null;
let currentBackend: 'pglite' | 'postgres' = 'pglite';
let tokenA: string;

const CLAIM = 'Prefers tea over coffee in the morning.';
const PROV = 'synthetic test note, 2026-01-01';

const provider = () => new GBrainOAuthProvider({
  sql: sqlQueryForEngine(engine),
  transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
});

async function authOf(token: string): Promise<AuthInfo> {
  return await provider().verifyAccessToken(token) as unknown as AuthInfo;
}

async function callAs(token: string, op: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const auth = await authOf(token);
  const res = await dispatchToolCall(engine, op, params, {
    remote: true,
    transport: 'http',
    auth,
    sourceId: 'default',
    takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'],
    ...extra,
  });
  const firstText = (res.content[0] as { text?: string } | undefined)?.text ?? '';
  const text = res.content.map(c => (c as { text?: string }).text ?? '').join('\n');
  let body: Record<string, any> = {};
  try { body = JSON.parse(firstText); } catch { body = { raw: text }; }
  return { isError: res.isError === true, text, body };
}

async function callLocal(op: string, params: Record<string, unknown>) {
  const res = await dispatchToolCall(engine, op, params, { remote: false, sourceId: 'default' });
  const firstText = (res.content[0] as { text?: string } | undefined)?.text ?? '';
  const text = res.content.map(c => (c as { text?: string }).text ?? '').join('\n');
  let body: Record<string, any> = {};
  try { body = JSON.parse(firstText); } catch { body = { raw: text }; }
  return { isError: res.isError === true, text, body };
}

async function putPerson(slug: string, name: string) {
  const res = await callLocal('put_page', {
    slug,
    content: `---\ntitle: ${name}\ntype: person\n---\n# ${name}\n\nA synthetic person.\n`,
  });
  expect(res.isError).toBe(false);
}

async function factRows(fact = CLAIM) {
  return engine.executeRaw<{ id: number; entity_slug: string | null; expired: boolean }>(
    `SELECT id, entity_slug, expired_at IS NOT NULL AS expired FROM facts WHERE fact = $1 ORDER BY id`,
    [fact],
  );
}

for (const backend of testBackends()) {
describe(`hotfix 2993 part 1 (${backend})`, () => {
beforeAll(async () => {
  currentBackend = backend;
  if (backend === 'postgres') {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine;
    closePg = pg.close;
  } else {
    const pg = new PGLiteEngine();
    await pg.connect({});
    await pg.initSchema();
    engine = pg;
  }
});

afterAll(async () => {
  resetGateway();
  __setEmbedTransportForTests(null);
  if (currentBackend === 'postgres' && closePg) {
    await closePg();
    closePg = null;
  } else {
    await engine.disconnect();
  }
});

beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  if (currentBackend === 'pglite') {
    await resetPgliteState(engine as PGLiteEngine);
  } else {
    await engine.executeRaw(
      `TRUNCATE persistence_effects, persistence_requests, decide_review_queue, fact_withdrawals, fact_purges, facts, takes, tags, links, content_chunks, timeline_entries, page_versions, pages, access_tokens, oauth_clients, oauth_tokens, oauth_codes, access_members, access_rules, access_pending_coverage RESTART IDENTITY CASCADE`,
    );
    await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'correct.%' OR key LIKE 'access.%' OR key = 'search.remote_private_pages'`);
  }
  __resetPrivateVisibilityCacheForTests();
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  const a = await mintLegacyToken(engine, { name: 'agent-a', scopes: ['read', 'write'], takesHolders: ['world'] });
  tokenA = a.token;
});

describe('hotfix 2993 — issue 1: withdrawal reach on unbacked name-tag facts', () => {
  test('forget on people/alice-example does not expire carol-example or blank entity, expires alice-example same-name tag, and re-remembering carol refuses fact_withdrawn', async () => {
    await putPerson('people/alice-example', 'Alice Example');
    await putPerson('people/bob-example', 'Bob Example');

    const a = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'people/alice-example', provenance: PROV });
    const b = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'people/bob-example', provenance: PROV });
    const c = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'Carol Example', provenance: PROV });
    expect([a.isError, b.isError, c.isError]).toEqual([false, false, false]);
    expect(c.body.entity_slug).toBe('carol-example');

    // Insert same-name unbacked tag and empty-string entity directly (mirrors upstream fixture).
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, source, visibility) VALUES ('default', 'alice-example', $1, 'made-up', 'world')`,
        [CLAIM],
      );
      await tx.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, source, visibility) VALUES ('default', '', $1, 'made-up', 'world')`,
        [CLAIM],
      );
    }, { requestId: null, principal: { kind: 'application', id: 'test:fixture' } }));

    const forgot = await callAs(tokenA, 'forget', { fact_id: String(a.body.id), reason: 'no longer true for Alice' });
    expect({ isError: forgot.isError, body: forgot.body }).toMatchObject({ isError: false, body: { expired: true } });

    const rows = await factRows();
    const byEntity = new Map(rows.map(r => [r.entity_slug, r.expired]));
    expect(byEntity.get('people/alice-example')).toBe(true);
    expect(byEntity.get('alice-example')).toBe(true);
    expect(byEntity.get('people/bob-example')).toBe(false);
    expect(byEntity.get('carol-example')).toBe(false);
    expect(byEntity.get('')).toBe(false);

    // Re-remembering Carol with the exact same claim must NOT report inserted while DB trigger would expire it.
    const retry = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'Carol Example', provenance: PROV });
    expect(retry.isError).toBe(true);
    expect(retry.text).toContain('fact_withdrawn');

    // Parity check between withdrawal.ts and engine-sql/trust-withdrawals.ts (via engine.isFactWithdrawn).
    expect(await isFactWithdrawn(engine, 'default', 'world', CLAIM, 'carol-example')).toBe(true);
    expect(await engine.isFactWithdrawn('default', 'world', CLAIM, 'carol-example', null)).toBe(true);
    expect(await isFactWithdrawn(engine, 'default', 'world', CLAIM, 'people/bob-example')).toBe(false);

    // Reverse direction remains guarded: forgetting Carol while Bob is active refuses claim_linked.
    const revForget = await callAs(tokenA, 'forget', { fact_id: String(c.body.id), reason: 'remove carol' });
    expect(revForget.isError).toBe(true);
    expect(revForget.text).toContain('claim_linked');
    expect(revForget.text).toContain('people/bob-example');
  });

  test('forget_fact on people/alice-example does not expire carol-example', async () => {
    await putPerson('people/alice-example', 'Alice Example');
    const a = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'people/alice-example', provenance: PROV });
    const c = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'Carol Example', provenance: PROV });
    expect([a.isError, c.isError]).toEqual([false, false]);

    const forgot = await callLocal('forget_fact', { id: Number(a.body.id), reason: 'no longer true for Alice' });
    expect(forgot.isError).toBe(false);
    expect(forgot.body.expired).toBe(true);

    const rows = await factRows();
    const byEntity = new Map(rows.map(r => [r.entity_slug, r.expired]));
    expect(byEntity.get('people/alice-example')).toBe(true);
    expect(byEntity.get('carol-example')).toBe(false);
  });

  test('correct (withdraw) on people/alice-example does not expire carol-example, and correct (replace) refuses withdrawn claim for carol-example', async () => {
    await putPerson('people/alice-example', 'Alice Example');
    await putPerson('people/bob-example', 'Bob Example');
    const a = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'people/alice-example', provenance: PROV });
    const c = await callAs(tokenA, 'remember', { fact: CLAIM, entity: 'Carol Example', provenance: PROV });
    expect([a.isError, c.isError]).toEqual([false, false]);

    const corr = await runCorrect({ ...localRulesCtx(engine, 'default'), engine }, {
      rule: 'Alice no longer prefers tea over coffee in the morning.',
      fact_id: String(a.body.id),
      provenance: PROV,
    }, { probe: noTty });
    expect((corr as any).state).toBe('committed');

    const rows = await factRows();
    const byEntity = new Map(rows.map(r => [r.entity_slug, r.expired]));
    expect(byEntity.get('people/alice-example')).toBe(true);
    expect(byEntity.get('carol-example')).toBe(false);

    // Replacing a different fact on Carol with the withdrawn claim must NOT report committed/replaced.
    const cOther = await callAs(tokenA, 'remember', { fact: 'Likes jazz on Sundays.', entity: 'Carol Example', provenance: PROV });
    expect(cOther.isError).toBe(false);
    const corrReplace = await runCorrect({ ...localRulesCtx(engine, 'default'), engine }, {
      rule: 'Carol prefers tea over coffee in the morning.',
      fact_id: String(cOther.body.id),
      corrected_fact: CLAIM,
      entity: 'carol-example',
      provenance: PROV,
    }, { probe: noTty });
    const replacedRows = await factRows();
    const newlyExpiredCarol = replacedRows.filter(r => r.entity_slug === 'carol-example' && r.expired);
    expect(newlyExpiredCarol).toEqual([]);
    expect((corrReplace as any).effect?.fact).not.toBe('replaced');
  });
});
});
}
