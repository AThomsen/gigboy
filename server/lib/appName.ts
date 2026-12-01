import { escapeHtml } from './pressKitOg.js';

/** The name baked into the build (vite.config.ts's PWA manifest and index.html). */
export const DEFAULT_APP_NAME = 'GIGBOY';

/**
 * The name this instance shows when installed to a phone's home screen, from `APP_NAME`.
 * Lets two instances run from the same image (e.g. staging and prod) be told apart once installed.
 */
export function readAppName(env: NodeJS.ProcessEnv = process.env): string {
  return env.APP_NAME?.trim() || DEFAULT_APP_NAME;
}

/**
 * Puts `appName` into index.html's install-time names: `apple-mobile-web-app-title` (the iOS
 * home-screen label), `application-name`, and `<title>` (which the app's tab titles build on).
 */
export function applyAppNameToHtml(html: string, appName: string): string {
  if (appName === DEFAULT_APP_NAME) return html;
  const name = escapeHtml(appName);
  return html
    .replace(
      /(<meta\s+name=["'](?:apple-mobile-web-app-title|application-name)["']\s+content=["'])[^"']*(["'])/gi,
      `$1${name}$2`,
    )
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${name}</title>`);
}

/** Puts `appName` into the PWA manifest's `name` and `short_name` (the Android home-screen label). */
export function applyAppNameToManifest(manifestJson: string, appName: string): string {
  if (appName === DEFAULT_APP_NAME) return manifestJson;
  const manifest = JSON.parse(manifestJson) as Record<string, unknown>;
  return JSON.stringify({ ...manifest, name: appName, short_name: appName });
}
