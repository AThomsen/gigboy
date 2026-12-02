import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { db } from '../db/client.js';
import { songStems, users } from '../db/schema.js';
import { requireAuth } from '../middleware/session.js';
import { requireBandEditor, requireBandMember } from '../middleware/bandAccess.js';
import { localStorageAdapter } from '../storage/localStorageAdapter.js';
import { extensionForAudioMimeType, streamStoredAudio } from '../lib/songRecordings.js';
import {
  parseClampedNumber,
  parseStemEffects,
  parseStemLabel,
  parseStemVisibility,
  parseWaveformBars,
  RECORDED_STEM_MIME_TYPES,
  RECORDED_STEM_PREFIX,
  songStemToApi,
  STEM_ACCEPTED_MIME_TYPES,
  STEM_NAME_RE,
  STEM_NUDGE_MAX_MS,
  stemUpload,
  type StemUploader,
} from '../lib/songStems.js';
import { loadBandSongScope } from '../lib/songScope.js';
import { assertUploadWithinQuota } from '../lib/storageQuota.js';
import { param } from '../lib/routeParam.js';

const INVALID_TYPE_MESSAGE = 'Only MP3, WAV and Opus stems are accepted.';

function handleUploadErrors(err: unknown, res: Response): boolean {
  if (!err) return false;
  const asAny = err as { code?: string; message?: string };
  if (asAny.code === 'LIMIT_FILE_SIZE') {
    res.status(400).json({ error: 'Stem is too large. Maximum size is 50MB per stem.' });
    return true;
  }
  if (asAny.message === 'INVALID_FILE_TYPE') {
    res.status(400).json({ error: INVALID_TYPE_MESSAGE });
    return true;
  }
  console.error('Stem upload failed:', err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
  return true;
}

function urlBase(req: Request): string {
  return `/api/bands/${param(req, 'bandId')}/songs/${param(req, 'songId')}/stems`;
}

type StemRow = typeof songStems.$inferSelect;

/** Serializes stems with their uploaders' current names and avatars. */
async function stemsToApi(req: Request, rows: StemRow[]) {
  const ids = [...new Set(rows.map((r) => r.uploaderUserId).filter((id): id is string => Boolean(id)))];
  const people = new Map<string, StemUploader>();
  if (ids.length) {
    const found = await db
      .select({ id: users.id, fullName: users.fullName, username: users.username, avatar: users.avatar })
      .from(users)
      .where(inArray(users.id, ids));
    for (const u of found) people.set(u.id, { displayName: u.fullName || u.username || '', avatar: u.avatar });
  }
  return rows.map((row) => songStemToApi(row, urlBase(req), row.uploaderUserId ? people.get(row.uploaderUserId) : undefined));
}

async function stemToApi(req: Request, row: StemRow) {
  return (await stemsToApi(req, [row]))[0];
}

/** Stems shared with the band, plus the requester's own private recordings. */
function visibleTo(userId: string) {
  return or(eq(songStems.visibility, 'band'), eq(songStems.uploaderUserId, userId));
}

/** A private stem of someone else is a 404, never a 403: its existence isn't revealed. */
async function loadStem(req: Request, res: Response, songId: string) {
  const rows = await db
    .select()
    .from(songStems)
    .where(and(eq(songStems.id, param(req, 'id')), eq(songStems.songId, songId), visibleTo(req.userId!)))
    .limit(1);
  if (!rows[0]) {
    res.status(404).json({ error: 'Stem not found.' });
    return null;
  }
  return rows[0];
}

export const bandSongStemsRouter = Router({ mergeParams: true });
bandSongStemsRouter.use(requireAuth, requireBandMember);

bandSongStemsRouter.get('/', async (req, res) => {
  try {
    const scope = await loadBandSongScope(req, res);
    if (!scope) return;
    const rows = await db
      .select()
      .from(songStems)
      .where(and(eq(songStems.songId, scope.song.id), visibleTo(req.userId!)))
      .orderBy(asc(songStems.sortOrder), asc(songStems.name));
    res.json({ stems: await stemsToApi(req, rows) });
  } catch (err) {
    console.error('Failed to list song stems:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

bandSongStemsRouter.get('/:id/download', async (req, res) => {
  try {
    const scope = await loadBandSongScope(req, res);
    if (!scope) return;
    const stem = await loadStem(req, res, scope.song.id);
    if (!stem) return;
    await streamStoredAudio(req, res, localStorageAdapter, stem, 'Stem file not found.');
  } catch (err) {
    console.error('Failed to download song stem:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

/** Uploads one stem by name; an existing stem with that name is replaced in place. */
bandSongStemsRouter.put(
  '/:name',
  requireBandEditor,
  (req: Request, res: Response, next: NextFunction) => {
    if (!STEM_NAME_RE.test(param(req, 'name'))) {
      res.status(400).json({ error: 'Stem names may only use a–z, 0–9, "_" and "-" (max 40 characters).' });
      return;
    }
    if (param(req, 'name').startsWith(RECORDED_STEM_PREFIX)) {
      res.status(400).json({ error: `Stem names starting with "${RECORDED_STEM_PREFIX}" are reserved for recorded parts.` });
      return;
    }
    stemUpload.single('file')(req, res, (err) => {
      if (handleUploadErrors(err, res)) return;
      next();
    });
  },
  async (req, res) => {
    try {
      const scope = await loadBandSongScope(req, res);
      if (!scope) return;
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No file was uploaded.' });
        return;
      }
      if (!STEM_ACCEPTED_MIME_TYPES.includes(file.mimetype)) {
        res.status(400).json({ error: INVALID_TYPE_MESSAGE });
        return;
      }

      const name = param(req, 'name');
      const [existing] = await db
        .select()
        .from(songStems)
        .where(and(eq(songStems.songId, scope.song.id), eq(songStems.name, name)))
        .limit(1);

      // A replacement only grows usage by the size difference.
      const quotaCheck = await assertUploadWithinQuota(req.userId!, scope.bandId, file.size - (existing?.sizeBytes ?? 0));
      if (!quotaCheck.ok) {
        res.status(413).json({ error: quotaCheck.message });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const durationMs = Number(body.durationMs);
      const sortOrder = Number(body.sortOrder);
      const fields = {
        sizeBytes: file.size,
        mimeType: file.mimetype,
        durationMs: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : 0,
        waveformBars: parseWaveformBars(body.waveformBars),
        sortOrder: Number.isFinite(sortOrder) ? Math.round(sortOrder) : (existing?.sortOrder ?? 0),
        uploaderUserId: req.userId!,
      };

      // Every upload gets a fresh key so a replacement never overwrites a file a player may be streaming.
      const fileId = crypto.randomUUID();
      const storageKey = `${scope.song.id}/stems/${name}-${fileId}.${extensionForAudioMimeType(file.mimetype)}`;
      await localStorageAdapter.save(storageKey, file.buffer, file.mimetype);

      let row;
      try {
        [row] = await db
          .insert(songStems)
          .values({ id: fileId, songId: scope.song.id, bandId: scope.bandId, name, storageKey, ...fields })
          .onConflictDoUpdate({
            target: [songStems.songId, songStems.name],
            set: { storageKey, ...fields, createdAt: new Date() },
          })
          .returning();
      } catch (err) {
        await localStorageAdapter.delete(storageKey);
        throw err;
      }

      if (existing && existing.storageKey !== storageKey) {
        await localStorageAdapter.delete(existing.storageKey);
      }

      res.json({ stem: await stemToApi(req, row) });
    } catch (err) {
      console.error('Failed to save song stem:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  },
);

/**
 * A member's own recorded part (Ogg Opus). Any band member may add one — viewers included —
 * but deleting stays editor-only like every other stem. The server picks the name.
 */
bandSongStemsRouter.post(
  '/recordings',
  (req: Request, res: Response, next: NextFunction) => {
    stemUpload.single('file')(req, res, (err) => {
      if (handleUploadErrors(err, res)) return;
      next();
    });
  },
  async (req, res) => {
    try {
      const scope = await loadBandSongScope(req, res);
      if (!scope) return;
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No file was uploaded.' });
        return;
      }
      if (!RECORDED_STEM_MIME_TYPES.includes(file.mimetype)) {
        res.status(400).json({ error: 'Recorded parts must be Ogg Opus.' });
        return;
      }
      const quotaCheck = await assertUploadWithinQuota(req.userId!, scope.bandId, file.size);
      if (!quotaCheck.ok) {
        res.status(413).json({ error: quotaCheck.message });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const id = crypto.randomUUID();
      const name = `${RECORDED_STEM_PREFIX}${id.slice(0, 8)}`;
      const storageKey = `${scope.song.id}/stems/${name}-${id}.opus`;
      await localStorageAdapter.save(storageKey, file.buffer, 'audio/ogg');

      let row;
      try {
        [row] = await db
          .insert(songStems)
          .values({
            id,
            songId: scope.song.id,
            bandId: scope.bandId,
            name,
            storageKey,
            sizeBytes: file.size,
            mimeType: 'audio/ogg',
            durationMs: Math.round(parseClampedNumber(body.durationMs, 0, 24 * 3600_000, 0)),
            waveformBars: parseWaveformBars(body.waveformBars),
            sortOrder: 1000,
            uploaderUserId: req.userId!,
            kind: 'recording',
            visibility: parseStemVisibility(body.visibility) ?? 'band',
            label: parseStemLabel(body.label),
            startMs: parseClampedNumber(body.startMs, 0, 24 * 3600_000, 0),
            nudgeMs: parseClampedNumber(body.nudgeMs, -STEM_NUDGE_MAX_MS, STEM_NUDGE_MAX_MS, 0),
            recordTranspose: Math.round(parseClampedNumber(body.recordTranspose, -12, 12, 0)),
            recordSpeed: Math.round(parseClampedNumber(body.recordSpeed, 50, 150, 100)),
            gainDb: parseClampedNumber(body.gainDb, -24, 40, 0),
          })
          .returning();
      } catch (err) {
        await localStorageAdapter.delete(storageKey);
        throw err;
      }
      res.json({ stem: await stemToApi(req, row) });
    } catch (err) {
      console.error('Failed to save recorded stem:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  },
);

/**
 * The owner of a recorded part replaces its audio (a section recorded again). Name, effects and
 * who hears it stay; the download URL changes with the new version.
 */
bandSongStemsRouter.put(
  '/:id/audio',
  (req: Request, res: Response, next: NextFunction) => {
    stemUpload.single('file')(req, res, (err) => {
      if (handleUploadErrors(err, res)) return;
      next();
    });
  },
  async (req, res) => {
    try {
      const scope = await loadBandSongScope(req, res);
      if (!scope) return;
      const stem = await loadStem(req, res, scope.song.id);
      if (!stem) return;
      if (stem.kind !== 'recording' || stem.uploaderUserId !== req.userId) {
        res.status(403).json({ error: 'Only the member who recorded this part can change it.' });
        return;
      }
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No file was uploaded.' });
        return;
      }
      if (!RECORDED_STEM_MIME_TYPES.includes(file.mimetype)) {
        res.status(400).json({ error: 'Recorded parts must be Ogg Opus.' });
        return;
      }
      const quotaCheck = await assertUploadWithinQuota(req.userId!, scope.bandId, file.size - stem.sizeBytes);
      if (!quotaCheck.ok) {
        res.status(413).json({ error: quotaCheck.message });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      // A fresh key, so a player streaming the old version isn't cut off.
      const storageKey = `${scope.song.id}/stems/${stem.name}-${crypto.randomUUID()}.opus`;
      await localStorageAdapter.save(storageKey, file.buffer, 'audio/ogg');
      let row;
      try {
        [row] = await db
          .update(songStems)
          .set({
            storageKey,
            sizeBytes: file.size,
            mimeType: 'audio/ogg',
            durationMs: Math.round(parseClampedNumber(body.durationMs, 0, 24 * 3600_000, stem.durationMs)),
            waveformBars: parseWaveformBars(body.waveformBars),
            startMs: parseClampedNumber(body.startMs, 0, 24 * 3600_000, stem.startMs),
            nudgeMs: parseClampedNumber(body.nudgeMs, -STEM_NUDGE_MAX_MS, STEM_NUDGE_MAX_MS, 0),
            gainDb: parseClampedNumber(body.gainDb, -24, 40, stem.gainDb),
            createdAt: new Date(),
          })
          .where(eq(songStems.id, stem.id))
          .returning();
      } catch (err) {
        await localStorageAdapter.delete(storageKey);
        throw err;
      }
      await localStorageAdapter.delete(stem.storageKey);
      res.json({ stem: await stemToApi(req, row) });
    } catch (err) {
      console.error('Failed to replace recorded stem audio:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  },
);

/** The owner of a recorded part renames it, re-nudges its sync or changes who can hear it. */
bandSongStemsRouter.patch('/:id', async (req, res) => {
  try {
    const scope = await loadBandSongScope(req, res);
    if (!scope) return;
    const stem = await loadStem(req, res, scope.song.id);
    if (!stem) return;
    if (stem.kind !== 'recording' || stem.uploaderUserId !== req.userId) {
      res.status(403).json({ error: 'Only the member who recorded this part can change it.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Partial<typeof songStems.$inferInsert> = {};
    if ('label' in body) patch.label = parseStemLabel(body.label);
    if ('visibility' in body) {
      const visibility = parseStemVisibility(body.visibility);
      if (!visibility) {
        res.status(400).json({ error: 'Visibility must be "band" or "private".' });
        return;
      }
      patch.visibility = visibility;
    }
    if ('nudgeMs' in body) patch.nudgeMs = parseClampedNumber(body.nudgeMs, -STEM_NUDGE_MAX_MS, STEM_NUDGE_MAX_MS, stem.nudgeMs);
    if ('gainDb' in body) patch.gainDb = parseClampedNumber(body.gainDb, -24, 40, stem.gainDb);
    if ('effects' in body) patch.effects = parseStemEffects(body.effects);
    const [row] = Object.keys(patch).length
      ? await db.update(songStems).set(patch).where(eq(songStems.id, stem.id)).returning()
      : [stem];
    res.json({ stem: await stemToApi(req, row) });
  } catch (err) {
    console.error('Failed to update song stem:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

bandSongStemsRouter.delete('/:id', requireBandEditor, async (req, res) => {
  try {
    const scope = await loadBandSongScope(req, res);
    if (!scope) return;
    const stem = await loadStem(req, res, scope.song.id);
    if (!stem) return;
    await db.delete(songStems).where(eq(songStems.id, stem.id));
    await localStorageAdapter.delete(stem.storageKey);
    res.json({});
  } catch (err) {
    console.error('Failed to delete song stem:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

bandSongStemsRouter.delete('/', requireBandEditor, async (req, res) => {
  try {
    const scope = await loadBandSongScope(req, res);
    if (!scope) return;
    const rows = await db
      .delete(songStems)
      // Other members' private recordings stay: an editor can't see them, so can't mean to delete them.
      .where(and(eq(songStems.songId, scope.song.id), visibleTo(req.userId!)))
      .returning({ storageKey: songStems.storageKey });
    await Promise.all(rows.map((row) => localStorageAdapter.delete(row.storageKey)));
    res.json({ deleted: rows.length });
  } catch (err) {
    console.error('Failed to delete song stems:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});
