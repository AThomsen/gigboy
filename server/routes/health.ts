import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';

/** How long the readiness check waits for the database before calling the server not ready. */
const DB_CHECK_TIMEOUT_MS = 2000;

/**
 * Health checks for a container orchestrator (e.g. Kubernetes probes) or an uptime monitor.
 *
 * - `GET /api/health`: liveness. Answers while the server process is up and handling requests. It
 *   doesn't touch the database, so a database outage doesn't get the app restarted over and over.
 * - `GET /api/health/ready`: readiness. Also checks that the database answers, so traffic (and a
 *   rolling update) only moves to an instance that can serve it. 503 while it can't.
 *
 * Both are public, cheap and uncached, and say nothing beyond "ok" or "unavailable".
 */
export const healthRouter = Router();

healthRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

healthRouter.get('/', (_req, res) => {
  res.json({ status: 'ok' });
});

let lastReady: boolean | null = null;

healthRouter.get('/ready', async (_req, res) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.execute(sql`select 1`),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${DB_CHECK_TIMEOUT_MS} ms`)), DB_CHECK_TIMEOUT_MS);
      }),
    ]);
    if (lastReady === false) console.log('Health: the database answers again; ready.');
    lastReady = true;
    res.json({ status: 'ok' });
  } catch (err) {
    // Logged when it changes, not on every probe, so an outage doesn't flood the log.
    if (lastReady !== false) {
      console.error('Health: the database check failed; not ready.', err instanceof Error ? err.message : err);
    }
    lastReady = false;
    res.status(503).json({ status: 'unavailable' });
  } finally {
    clearTimeout(timer);
  }
});
