// @vitest-environment node
/**
 * A member's own capo for a song: any member of the band (viewers too) can set it, it is
 * private to them, and clearing it keeps the rest of the row. Same PGlite-over-real-
 * migrations setup as permissions.test.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  process.env.ATTACHMENTS_DIR ??= '/tmp/gigboy-test-attachments';
  return {
    ready: null as unknown as Promise<void>,
    query: null as unknown as (sql: string) => Promise<{ rows: Record<string, unknown>[] }>,
  };
});

vi.mock('../db/client.js', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const schema = await import('../db/schema.js');
  const client = new PGlite();
  const db = drizzle(client, { schema: schema as unknown as Record<string, unknown> });
  h.query = (sql) => client.query(sql) as Promise<{ rows: Record<string, unknown>[] }>;
  h.ready = (async () => {
    const dir = join(process.cwd(), 'server/db/migrations');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      for (const stmt of readFileSync(join(dir, file), 'utf8').split('--> statement-breakpoint')) {
        if (stmt.trim()) await client.exec(stmt);
      }
    }
    await client.exec(`
      INSERT INTO users (id, email, email_lower, username, password_hash) VALUES
        ('editor', 'e@x', 'e@x', 'editor', 'x'),
        ('viewer', 'v@x', 'v@x', 'viewer', 'x'),
        ('other',  'o@x', 'o@x', 'other',  'x');
      INSERT INTO bands (id, name, owner_id) VALUES ('b1', 'One', 'editor'), ('b2', 'Other', 'other');
      INSERT INTO band_members (band_id, user_id, role) VALUES
        ('b1', 'editor', 'editor'), ('b1', 'viewer', 'viewer'), ('b2', 'other', 'editor');
      INSERT INTO songs (id, band_id, title, language, chordpro) VALUES
        ('song1', 'b1', 'Song', 'en', '[C]La');
    `);
  })();
  return { db };
});

const { bandSongCapoRouter, bandSongPrefsRouter } = await import('./songMemberPrefs.js');

let base: string;
let server: ReturnType<express.Express['listen']>;

async function call(method: string, path: string, user?: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-user-id': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { json = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, json };
}

beforeAll(async () => {
  await h.ready;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const u = req.header('x-user-id');
    if (u) (req as unknown as { userId?: string }).userId = u;
    next();
  });
  app.use('/api/bands/:bandId/songs/:songId/capo', bandSongCapoRouter);
  app.use('/api/bands/:bandId/song-prefs', bandSongPrefsRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const CAPO = '/api/bands/b1/songs/song1/capo';

describe('personal capo', () => {
  it('is only for members of the band', async () => {
    expect((await call('PUT', CAPO, undefined, { capo: 2 })).status).toBe(401);
    expect((await call('PUT', CAPO, 'other', { capo: 2 })).status).toBe(403);
  });

  it('starts unset, and saves per member, clamped', async () => {
    expect((await call('GET', CAPO, 'viewer')).json.capo).toBeNull();
    expect((await call('PUT', CAPO, 'viewer', { capo: 15 })).json.capo).toBe(12);
    expect((await call('PUT', CAPO, 'viewer', { capo: 3 })).json.capo).toBe(3);
    expect((await call('GET', CAPO, 'viewer')).json.capo).toBe(3);
    expect((await call('GET', CAPO, 'editor')).json.capo).toBeNull();
    expect((await call('PUT', CAPO, 'viewer', { capo: 'x' })).status).toBe(400);
  });

  it('is listed in the band batch only where it is set', async () => {
    expect((await call('GET', '/api/bands/b1/song-prefs', 'viewer')).json.capo).toEqual({ song1: 3 });
    expect((await call('GET', '/api/bands/b1/song-prefs', 'editor')).json.capo).toEqual({});
  });

  it('clears back to unset without dropping an old transpose on the same row', async () => {
    await h.query(`UPDATE song_member_prefs SET transpose = 4 WHERE user_id = 'viewer'`);
    expect((await call('DELETE', CAPO, 'viewer')).status).toBe(200);
    expect((await call('GET', CAPO, 'viewer')).json.capo).toBeNull();
    const { rows } = await h.query(`SELECT transpose FROM song_member_prefs WHERE user_id = 'viewer'`);
    expect(rows[0]).toEqual({ transpose: 4 });
  });
});
