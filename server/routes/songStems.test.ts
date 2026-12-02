// @vitest-environment node
/**
 * Song stems: editor-only uploads by name (replace in place), listing, ranged downloads, deletes,
 * quota and file cleanup — real Express app over HTTP, backed by an in-memory Postgres (PGlite)
 * built from the real drizzle migrations. Auth is shimmed to an `x-user-id` header.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  // trash.ts (pulled in by the CRUD builder) imports the storage adapter, which insists on this being set.
  process.env.ATTACHMENTS_DIR = `/tmp/gigboy-stems-${process.pid}`; // hoisted code can't use the imports below
  return { ready: null as unknown as Promise<void>, exec: null as unknown as (sql: string) => Promise<unknown> };
});

vi.mock('../db/client.js', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const schema = await import('../db/schema.js');
  const client = new PGlite();
  const db = drizzle(client, { schema: schema as unknown as Record<string, unknown> });
  h.exec = (sql) => client.exec(sql);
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
        ('other',  'o@x', 'o@x', 'other',  'x'), ('ed2', 'e2@x', 'e2@x', 'ed2', 'x');
      INSERT INTO users (id, email, email_lower, username, password_hash, role) VALUES ('admin', 'a@x', 'a@x', 'admin', 'x', 'admin'), ('admin2', 'a2@x', 'a2@x', 'admin2', 'x', 'admin');
      INSERT INTO bands (id, name, owner_id) VALUES ('b1', 'Band; One', 'editor'), ('b2', 'Other', 'other');
      INSERT INTO band_members (band_id, user_id, role) VALUES
        ('b1', 'editor', 'editor'), ('b1', 'viewer', 'viewer'), ('b2', 'other', 'editor');
      INSERT INTO songs (id, band_id, title, language, chordpro) VALUES
        ('song1', 'b1', 'Song One', 'en', '{title: Song One}'), ('song2', 'b2', 'Foreign', 'en', '');
      INSERT INTO band_members (band_id, user_id, role) VALUES ('b1', 'ed2', 'editor');
      INSERT INTO setlists (id, band_id, name) VALUES ('s1', 'b1', 'Set One'), ('s2', 'b2', 'Foreign Set');
    `);
  })();
  return { db };
});

const { bandSongStemsRouter } = await import('./songStems.js');
const { getBandStorageBreakdown } = await import('../lib/storageQuota.js');
const { bandSongsRouter } = await import('./bandSongs.js');
const { bandTrashRouter } = await import('./bandTrash.js');

let base: string;
let server: ReturnType<express.Express['listen']>;
const filesDir = process.env.ATTACHMENTS_DIR!;

async function call(method: string, path: string, user?: string, body?: FormData, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(user ? { 'x-user-id': user } : {}), ...headers },
    body,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
  return { status: res.status, json, buf, headers: res.headers };
}

const stemForm = (bytes: Buffer, type = 'audio/mpeg', extra: Record<string, string> = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(extra)) f.append(k, v);
  f.append('file', new Blob([new Uint8Array(bytes)], { type }), 'stem.mp3');
  return f;
};

const S = '/api/bands/b1/songs/song1/stems';
const stemFiles = () => (existsSync(join(filesDir, 'song1', 'stems')) ? readdirSync(join(filesDir, 'song1', 'stems')) : []);

beforeAll(async () => {
  await h.ready;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const u = req.header('x-user-id');
    if (u) (req as unknown as { userId?: string }).userId = u;
    next();
  });
  app.use('/api/bands/:bandId/songs/:songId/stems', bandSongStemsRouter);
  app.use('/api/bands/:bandId/songs', bandSongsRouter);
  app.use('/api/bands/:bandId/trash', bandTrashRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => { server.close(); rmSync(filesDir, { recursive: true, force: true }); });

describe('song stems', () => {
  const vocals = Buffer.from('vocals-audio-0123456789');
  const drums = Buffer.from('drums-audio');

  it('lets editors upload stems by name with duration, waveform and order', async () => {
    const up = await call('PUT', `${S}/vocals`, 'editor', stemForm(vocals, 'audio/mpeg', {
      durationMs: '183093.4', sortOrder: '10', waveformBars: JSON.stringify([0.5, 2, -1, 'x', 0.25]),
    }));
    expect(up.status).toBe(200);
    expect(up.json.stem).toMatchObject({ name: 'vocals', durationMs: 183093, sortOrder: 10, sizeBytes: vocals.length, mimeType: 'audio/mpeg' });
    expect(up.json.stem.waveformBars).toEqual([0.5, 1, 0, 0.25]);
    expect(up.json.stem.downloadUrl).toMatch(new RegExp(`^${S}/${up.json.stem.id}/download\\?v=\\d+$`));

    const dr = await call('PUT', `${S}/drums`, 'editor', stemForm(drums, 'audio/wav', { sortOrder: '30' }));
    expect(dr.status).toBe(200);
    expect(stemFiles().some((f) => f.startsWith('drums-') && f.endsWith('.wav'))).toBe(true);
  });

  it('lists stems for any member in mixer order', async () => {
    const list = await call('GET', S, 'viewer');
    expect(list.status).toBe(200);
    expect(list.json.stems.map((s: { name: string }) => s.name)).toEqual(['vocals', 'drums']);
  });

  it('rejects viewers, strangers, anonymous callers, bad names, non-audio and empty uploads', async () => {
    expect((await call('PUT', `${S}/bass`, 'viewer', stemForm(drums))).status).toBe(403);
    expect((await call('PUT', `${S}/bass`, 'other', stemForm(drums))).status).toBe(403);
    expect((await call('PUT', `${S}/bass`, undefined, stemForm(drums))).status).toBe(401);
    expect((await call('PUT', `${S}/Bad%20Name`, 'editor', stemForm(drums))).status).toBe(400);
    expect((await call('PUT', `${S}/bass`, 'editor', stemForm(drums, 'text/plain'))).status).toBe(400);
    expect((await call('PUT', `${S}/bass`, 'editor', stemForm(drums, 'audio/mp4'))).status).toBe(400); // AAC: not playable
    expect((await call('PUT', `${S}/bass`, 'editor', new FormData())).status).toBe(400);
    expect((await call('GET', S, 'other')).status).toBe(403);
    expect((await call('GET', '/api/bands/b1/songs/song2/stems', 'editor')).status).toBe(404);
    const list = await call('GET', S, 'editor');
    const id = list.json.stems[0].id;
    expect((await call('DELETE', `${S}/${id}`, 'viewer')).status).toBe(403);
    expect((await call('DELETE', S, 'viewer')).status).toBe(403);
  });

  it('serves stems with Range support', async () => {
    const list = await call('GET', S, 'viewer');
    const stem = list.json.stems.find((s: { name: string }) => s.name === 'vocals');
    const full = await call('GET', stem.downloadUrl, 'viewer');
    expect(full.status).toBe(200);
    expect(full.buf.equals(vocals)).toBe(true);
    expect(full.headers.get('content-type')).toBe('audio/mpeg');
    const part = await call('GET', stem.downloadUrl, 'viewer', undefined, { range: 'bytes=0-5' });
    expect(part.status).toBe(206);
    expect(part.buf.toString()).toBe('vocals');
  });

  it('replaces a stem with the same name in place and removes the old file', async () => {
    const before = (await call('GET', S, 'editor')).json.stems.find((s: { name: string }) => s.name === 'vocals');
    const oldFiles = stemFiles().filter((f) => f.startsWith('vocals-'));
    expect(oldFiles).toHaveLength(1);

    const replacement = Buffer.from('new-vocals');
    const up = await call('PUT', `${S}/vocals`, 'editor', stemForm(replacement, 'audio/wav', { sortOrder: '10' }));
    expect(up.status).toBe(200);
    expect(up.json.stem.id).toBe(before.id);
    expect(up.json.stem.downloadUrl).not.toBe(before.downloadUrl);

    const vocalFiles = stemFiles().filter((f) => f.startsWith('vocals-'));
    expect(vocalFiles).toHaveLength(1);
    expect(vocalFiles[0]).not.toBe(oldFiles[0]);
    expect(vocalFiles[0].endsWith('.wav')).toBe(true);
    expect((await call('GET', S, 'editor')).json.stems).toHaveLength(2);
    expect((await call('GET', up.json.stem.downloadUrl, 'viewer')).buf.equals(replacement)).toBe(true);
  });

  it('counts stems in the band storage breakdown and enforces the quota with 413', async () => {
    const breakdown = await getBandStorageBreakdown('b1');
    expect(breakdown.stemBytes).toBe(Buffer.from('new-vocals').length + drums.length);

    await h.exec("UPDATE users SET storage_quota_bytes = 30 WHERE id = 'editor'");
    const res = await call('PUT', `${S}/bass`, 'editor', stemForm(Buffer.alloc(20)));
    expect(res.status).toBe(413);
    expect(res.json.error).toMatch(/quota/i);
    // Replacing only counts the size difference, so a same-size replacement still fits.
    expect((await call('PUT', `${S}/drums`, 'editor', stemForm(Buffer.from('drums-again')))).status).toBe(200);
    await h.exec("UPDATE users SET storage_quota_bytes = NULL WHERE id = 'editor'");
  });

  it('deletes one stem, then all of them, with their files', async () => {
    const stems = (await call('GET', S, 'editor')).json.stems;
    const del = await call('DELETE', `${S}/${stems[0].id}`, 'editor');
    expect(del.status).toBe(200);
    expect((await call('GET', S, 'editor')).json.stems).toHaveLength(1);
    expect(stemFiles()).toHaveLength(1);

    await call('PUT', `${S}/bass`, 'editor', stemForm(drums));
    const all = await call('DELETE', S, 'editor');
    expect(all.json.deleted).toBe(2);
    expect((await call('GET', S, 'editor')).json.stems).toHaveLength(0);
    expect(stemFiles()).toHaveLength(0);
  });

  it('keeps the stems of a deleted song in the trash with it, and removes their files for good with it', async () => {
    await h.exec("INSERT INTO songs (id, band_id, title, language, chordpro) VALUES ('binned', 'b1', 'Binned', 'en', '')");
    const song = '/api/bands/b1/songs/binned';
    const files = () => readdirSync(join(filesDir, 'binned', 'stems'));
    await call('PUT', `${song}/stems/vocals`, 'editor', stemForm(vocals, 'audio/mpeg', { waveformBars: '[0.5,1]' }));
    const before = (await call('GET', `${song}/stems`, 'editor')).json.stems;
    expect(before).toHaveLength(1);

    expect((await call('DELETE', song, 'editor')).status).toBe(200);
    expect(files()).toHaveLength(1);
    const [item] = (await call('GET', '/api/bands/b1/trash', 'editor')).json.items;
    expect((await call('POST', `/api/bands/b1/trash/${item.trashId}/restore`, 'editor')).status).toBe(200);
    expect((await call('GET', `${song}/stems`, 'editor')).json.stems).toEqual(before);
    expect((await call('GET', `${song}/stems/${before[0].id}/download`, 'editor')).buf).toEqual(vocals);

    await call('DELETE', song, 'editor');
    expect((await call('DELETE', '/api/bands/b1/trash', 'editor')).status).toBe(200);
    expect(files()).toHaveLength(0);
  });
});

describe('recorded parts', () => {
  const R = '/api/bands/b1/songs/song3/stems';
  const opus = Buffer.from('OggS-fake-opus-take');
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const patch = async (path: string, user: string, body: unknown) => {
    const { body: b, headers } = json(body);
    const res = await fetch(`${base}${path}`, { method: 'PATCH', headers: { 'x-user-id': user, ...headers }, body: b });
    return { status: res.status, json: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  beforeAll(async () => {
    await h.exec(`
      INSERT INTO songs (id, band_id, title, language, chordpro) VALUES ('song3', 'b1', 'Song Three', 'en', '');
      UPDATE users SET full_name = 'Vera Viewer' WHERE id = 'viewer';
    `);
  });

  it('lets any member (a viewer too) add an Opus part with its recording metadata', async () => {
    const up = await call('POST', `${R}/recordings`, 'viewer', stemForm(opus, 'audio/ogg', {
      label: '  Harmony  ', startMs: '12345.5', durationMs: '20000', recordTranspose: '2', recordSpeed: '80',
      gainDb: '6.5', visibility: 'band', nudgeMs: '-20', waveformBars: '[0.1,0.9]',
    }));
    expect(up.status).toBe(200);
    expect(up.json.stem).toMatchObject({
      kind: 'recording', visibility: 'band', label: 'Harmony', startMs: 12345.5, nudgeMs: -20, durationMs: 20000,
      recordTranspose: 2, recordSpeed: 80, gainDb: 6.5, mimeType: 'audio/ogg', sizeBytes: opus.length,
      uploader: { id: 'viewer', displayName: 'Vera Viewer' },
    });
    expect(up.json.stem.name).toMatch(/^rec-[0-9a-f]{8}$/);
    const dl = await call('GET', up.json.stem.downloadUrl, 'editor');
    expect(dl.status).toBe(200);
    expect(dl.buf.equals(opus)).toBe(true);
  });

  it('accepts Ogg Opus as an uploaded stem too', async () => {
    const up = await call('PUT', `${R}/vocals`, 'editor', stemForm(opus, 'audio/ogg'));
    expect(up.status).toBe(200);
    expect(up.json.stem).toMatchObject({ name: 'vocals', mimeType: 'audio/ogg', sizeBytes: opus.length });
    expect((await call('DELETE', `${R}/${up.json.stem.id}`, 'editor')).status).toBe(200);
  });

  it('rejects non-Opus parts, strangers and reserved upload names', async () => {
    expect((await call('POST', `${R}/recordings`, 'viewer', stemForm(opus, 'audio/mpeg'))).status).toBe(400);
    expect((await call('POST', `${R}/recordings`, 'other', stemForm(opus, 'audio/ogg'))).status).toBe(403);
    expect((await call('POST', `${R}/recordings`, 'viewer', new FormData())).status).toBe(400);
    expect((await call('PUT', `${R}/rec-12345678`, 'editor', stemForm(opus))).status).toBe(400);
  });

  it('hides private parts from everyone but their owner, as a 404', async () => {
    const up = await call('POST', `${R}/recordings`, 'viewer', stemForm(opus, 'audio/ogg', { visibility: 'private' }));
    const id = up.json.stem.id;
    const own = (await call('GET', R, 'viewer')).json.stems.map((s: { id: string }) => s.id);
    expect(own).toContain(id);
    const editors = (await call('GET', R, 'editor')).json.stems.map((s: { id: string }) => s.id);
    expect(editors).not.toContain(id);
    expect((await call('GET', `${R}/${id}/download`, 'editor')).status).toBe(404);
    expect((await call('DELETE', `${R}/${id}`, 'editor')).status).toBe(404);
    expect((await patch(`${R}/${id}`, 'editor', { label: 'x' })).status).toBe(404);
  });

  it('lets only the owner rename, re-nudge and share a part', async () => {
    const [stem] = (await call('GET', R, 'viewer')).json.stems.filter((s: { visibility: string }) => s.visibility === 'private');
    const res = await patch(`${R}/${stem.id}`, 'viewer', { label: 'Take 2', nudgeMs: 5000, visibility: 'band' });
    expect(res.status).toBe(200);
    expect(res.json.stem).toMatchObject({ label: 'Take 2', nudgeMs: 1000, visibility: 'band' });
    expect(res.json.stem.downloadUrl).toBe(stem.downloadUrl); // metadata only: the cached audio stays valid
    expect((await patch(`${R}/${stem.id}`, 'viewer', { visibility: 'public' })).status).toBe(400);
    // Effects: clamped, unknown keys dropped, and everyone gets them with the part.
    const fx = await patch(`${R}/${stem.id}`, 'viewer', { effects: { popFilter: true, deEsser: 3, reverb: 0.255, evil: 'x' } });
    expect(fx.json.stem.effects).toEqual({ popFilter: true, tone: 0, gate: 0, deEsser: 1, compressor: 0, doubler: 0, echo: 0, reverb: 0.26 });
    expect((await call('GET', R, 'editor')).json.stems.find((s: { id: string }) => s.id === stem.id).effects).toMatchObject({ popFilter: true });
    expect((await patch(`${R}/${stem.id}`, 'viewer', { effects: { reverb: 0 } })).json.stem.effects).toBeUndefined();
    expect((await patch(`${R}/${stem.id}`, 'editor', { effects: { reverb: 1 } })).status).toBe(403);
    expect((await patch(`${R}/${stem.id}`, 'editor', { label: 'Mine now' })).status).toBe(403);
    expect((await call('GET', R, 'editor')).json.stems.map((s: { id: string }) => s.id)).toContain(stem.id);
  });

  it('lets only the owner replace a part\'s audio, keeping its name, effects and id', async () => {
    const up = await call('POST', `${R}/recordings`, 'viewer', stemForm(opus, 'audio/ogg', { label: 'Lead', startMs: '5000', nudgeMs: '30', gainDb: '3' }));
    const stem = up.json.stem;
    await patch(`${R}/${stem.id}`, 'viewer', { effects: { reverb: 0.5 } });
    const fresh = Buffer.from('OggS-replaced-take');
    const res = await call('PUT', `${R}/${stem.id}/audio`, 'viewer', stemForm(fresh, 'audio/ogg', {
      startMs: '4000', nudgeMs: '0', durationMs: '9000', gainDb: '2.5', waveformBars: '[0.3]',
    }));
    expect(res.status).toBe(200);
    expect(res.json.stem).toMatchObject({ id: stem.id, name: stem.name, label: 'Lead', startMs: 4000, nudgeMs: 0, durationMs: 9000, gainDb: 2.5, sizeBytes: fresh.length, waveformBars: [0.3] });
    expect(res.json.stem.effects).toMatchObject({ reverb: 0.5 });
    expect(res.json.stem.downloadUrl).not.toBe(stem.downloadUrl);
    expect((await call('GET', res.json.stem.downloadUrl, 'editor')).buf.equals(fresh)).toBe(true);
    expect((await call('PUT', `${R}/${stem.id}/audio`, 'editor', stemForm(fresh, 'audio/ogg'))).status).toBe(403);
    expect((await call('PUT', `${R}/${stem.id}/audio`, 'viewer', stemForm(fresh, 'audio/mpeg'))).status).toBe(400);
    expect((await call('PUT', `${R}/${stem.id}/audio`, 'viewer', new FormData())).status).toBe(400);
    expect((await call('DELETE', `${R}/${stem.id}`, 'editor')).status).toBe(200);
  });

  it('lets viewers add but not delete; editors delete shared parts, and delete-all spares hidden ones', async () => {
    const shared = (await call('GET', R, 'viewer')).json.stems;
    expect((await call('DELETE', `${R}/${shared[0].id}`, 'viewer')).status).toBe(403);
    expect((await call('DELETE', `${R}/${shared[0].id}`, 'editor')).status).toBe(200);

    await call('POST', `${R}/recordings`, 'viewer', stemForm(opus, 'audio/ogg', { visibility: 'private' }));
    const all = await call('DELETE', R, 'editor');
    expect(all.json.deleted).toBe(1);
    expect((await call('GET', R, 'viewer')).json.stems.map((s: { visibility: string }) => s.visibility)).toEqual(['private']);
  });
});
