// @vitest-environment node
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../db/client.js', () => ({ db: { execute: h.execute } }));

const { healthRouter } = await import('./health.js');

let baseUrl: string;
let server: ReturnType<express.Express['listen']>;

beforeAll(async () => {
  const app = express();
  app.use('/api/health', healthRouter);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  h.execute.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('health checks', () => {
  it('reports live without asking the database', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('reports ready when the database answers', async () => {
    h.execute.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    const res = await fetch(`${baseUrl}/api/health/ready`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('reports not ready, without details, when the database fails', async () => {
    h.execute.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
    const res = await fetch(`${baseUrl}/api/health/ready`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable' });
  });

  it('reports not ready when the database hangs', async () => {
    h.execute.mockReturnValue(new Promise(() => {}));
    const started = Date.now();
    const res = await fetch(`${baseUrl}/api/health/ready`);
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(4000);
  }, 10_000);
});
