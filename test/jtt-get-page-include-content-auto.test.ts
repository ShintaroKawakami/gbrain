// [2026-12-03][fix] JTT: include_content / content_only と body: 'auto' の同時指定を全文で受ける（get-page-body.ts）。
import { describe, expect, test } from 'bun:test';
import { parseBodyRequest } from '../src/core/ops/get-page-body.ts';

const ctx = { remote: true, transport: 'http', thinClient: false } as never;

describe('JTT get_page: include_content with body auto', () => {
  test('include_content + body auto returns full and reports body as ignored', () => {
    const r = parseBodyRequest(ctx, { slug: 'x', include_content: true, body: 'auto' });
    expect(r.mode).toBe('full');
    expect(r.ignored).toContain('body');
  });
  test('content_only + body auto returns full', () => {
    expect(parseBodyRequest(ctx, { slug: 'x', content_only: true, body: 'auto' }).mode).toBe('full');
  });
  test('include_content + other explicit body is still rejected', () => {
    expect(() => parseBodyRequest(ctx, { slug: 'x', include_content: true, body: 'outline' })).toThrow();
  });
  test('include_content + body full is unchanged', () => {
    const r = parseBodyRequest(ctx, { slug: 'x', include_content: true, body: 'full' });
    expect(r.mode).toBe('full');
    expect(r.ignored).toBeUndefined();
  });
});
