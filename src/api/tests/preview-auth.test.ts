import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application } from 'express';
import type { PathLike } from 'fs';
import type * as FsModule from 'fs';
import request from 'supertest';

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  session: {},
  webContents: {
    fromId: vi.fn().mockReturnValue(null),
    getAllWebContents: vi.fn().mockReturnValue([]),
  },
}));

vi.mock('../../utils/logger', () => ({
  createLogger: vi.fn().mockReturnValue({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const API_TOKEN = 'a'.repeat(64);
const PREVIEW = {
  id: 'demo',
  title: 'Demo',
  html: '<h1>Demo</h1>',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: 3,
};

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  const isToken = (target: PathLike) => String(target).endsWith('api-token');
  const isPreview = (target: PathLike) => /[\\/]previews[\\/]demo\.json$/.test(String(target));
  const isPreviewDir = (target: PathLike) => /[\\/]previews$/.test(String(target));
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: vi.fn((target: PathLike) => isToken(target) || isPreview(target) || isPreviewDir(target)),
      mkdirSync: vi.fn(),
      readFileSync: vi.fn((target: PathLike) => {
        if (isToken(target)) return API_TOKEN;
        if (isPreview(target)) return JSON.stringify(PREVIEW);
        return '';
      }),
      readdirSync: vi.fn((target: PathLike) => isPreviewDir(target) ? ['demo.json'] : []),
      writeFileSync: vi.fn(),
      unlinkSync: vi.fn(),
    },
  };
});

import { TandemAPI } from '../server';
import { signPreviewIndexToken, signPreviewToken } from '../preview-links';
import { createMockContext } from './helpers';

describe('TandemAPI preview route auth', () => {
  let app: Application;

  beforeEach(() => {
    vi.clearAllMocks();
    const ctx = createMockContext();
    const api = new TandemAPI({ win: ctx.win as any, registry: ctx as any });
    app = (api as unknown as { app: Application }).app;
  });

  const validToken = () => signPreviewToken(PREVIEW.id, PREVIEW.createdAt);

  it.each([
    ['GET', '/preview/demo'],
    ['GET', '/preview/demo/meta'],
    ['GET', '/previews'],
    ['GET', '/previews/index'],
    ['POST', '/preview'],
    ['PUT', '/preview/demo'],
    ['DELETE', '/preview/demo'],
  ])('rejects %s %s without a token', async (method, path) => {
    const res = await request(app)[method.toLowerCase() as 'get'](path).send(method === 'GET' ? undefined : { html: '<p>x</p>' });
    expect(res.status).toBe(401);
  });

  it('serves the preview page and meta with a valid signed link token', async () => {
    const page = await request(app).get(`/preview/demo?pt=${encodeURIComponent(validToken())}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<h1>Demo</h1>');

    const meta = await request(app).get(`/preview/demo/meta?pt=${encodeURIComponent(validToken())}`);
    expect(meta.status).toBe(200);
    expect(meta.body.version).toBe(3);
  });

  it('serves the index page with the index token', async () => {
    const res = await request(app).get(`/previews/index?pt=${encodeURIComponent(signPreviewIndexToken())}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Tandem Previews');
  });

  it('rejects a wrong, foreign or cross-route token', async () => {
    expect((await request(app).get('/preview/demo?pt=wrong')).status).toBe(401);
    const foreign = signPreviewToken('other', PREVIEW.createdAt);
    expect((await request(app).get(`/preview/demo?pt=${encodeURIComponent(foreign)}`)).status).toBe(401);
    // The index token does not open a preview, and a preview token does not open the index.
    expect((await request(app).get(`/preview/demo?pt=${encodeURIComponent(signPreviewIndexToken())}`)).status).toBe(401);
    expect((await request(app).get(`/previews/index?pt=${encodeURIComponent(validToken())}`)).status).toBe(401);
  });

  it('does not let a preview link token authorize writes or the JSON list', async () => {
    const pt = encodeURIComponent(validToken());
    expect((await request(app).put(`/preview/demo?pt=${pt}`).send({ html: '<p>x</p>' })).status).toBe(401);
    expect((await request(app).delete(`/preview/demo?pt=${pt}`)).status).toBe(401);
    expect((await request(app).get(`/previews?pt=${pt}`)).status).toBe(401);
  });

  it('does not let a preview link token reach unrelated routes', async () => {
    const res = await request(app).get(`/tabs/list?pt=${encodeURIComponent(validToken())}`);
    expect(res.status).toBe(401);
  });

  it('keeps Bearer access to every preview route', async () => {
    const auth = { Authorization: `Bearer ${API_TOKEN}` };
    expect((await request(app).get('/preview/demo').set(auth)).status).toBe(200);
    expect((await request(app).get('/previews').set(auth)).status).toBe(200);
    expect((await request(app).delete('/preview/demo').set(auth)).status).toBe(200);
  });
});
