import path from 'node:path';
import compression from 'compression';
import express from 'express';

/** Vite's content-hashed bundles and the self-hosted fonts never change under the same name. */
const IMMUTABLE_DIRS = ['assets', 'fonts'];

/** Cache-Control for a file in the built app, by its path relative to the dist folder. */
export function staticCacheControl(relativePath: string): string {
  const [topDir] = relativePath.split(/[\\/]/);
  return IMMUTABLE_DIRS.includes(topDir) && relativePath.length > topDir.length
    ? 'public, max-age=31536000, immutable'
    // index.html, sw.js, the manifest and icons: always revalidate so a deploy shows up at once.
    : 'no-cache';
}

/**
 * Serves the built web app: gzip-compressed (the default self-host setup has no reverse proxy
 * to do it, and the scripts and styles shrink to about a quarter), hashed assets cached for a
 * year, everything else revalidated, and index.html for `/`, `/index.html` and any other path
 * so the client-side router can take over. Mount after the API routes, so API responses and the
 * session event stream are never compressed or buffered.
 *
 * `sendIndexHtml` replaces the plain index.html, e.g. with the instance's APP_NAME applied.
 */
export function serveBuiltApp(
  app: express.Express,
  distDir: string,
  sendIndexHtml?: (res: express.Response) => void,
): void {
  const sendIndex = sendIndexHtml ?? ((res: express.Response) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(distDir, 'index.html'));
  });
  app.use(compression());
  app.get('/index.html', (_req, res) => sendIndex(res));
  app.use(express.static(distDir, {
    index: false,
    setHeaders(res, filePath) {
      res.setHeader('Cache-Control', staticCacheControl(path.relative(distDir, filePath)));
    },
  }));
  app.get('/{*splat}', (_req, res) => sendIndex(res));
}
