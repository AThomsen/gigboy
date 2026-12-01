import { describe, expect, it } from 'vitest';
import { applyAppNameToHtml, applyAppNameToManifest, readAppName } from './appName.js';

const HTML = `<head>
    <meta name="application-name" content="GIGBOY" />
    <meta name="apple-mobile-web-app-title" content="GIGBOY" />
    <meta property="og:site_name" content="GIGBOY" />
    <title>GIGBOY — Your songs. Your stage.</title>
</head>`;

describe('appName', () => {
  it('defaults to GIGBOY when APP_NAME is unset or blank', () => {
    expect(readAppName({})).toBe('GIGBOY');
    expect(readAppName({ APP_NAME: '  ' })).toBe('GIGBOY');
    expect(readAppName({ APP_NAME: ' GIGBOY Staging ' })).toBe('GIGBOY Staging');
  });

  it('sets the home-screen names and title in index.html, escaped', () => {
    const html = applyAppNameToHtml(HTML, 'Stage & "Test"');
    expect(html).toContain('<meta name="application-name" content="Stage &amp; &quot;Test&quot;" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Stage &amp; &quot;Test&quot;" />');
    expect(html).toContain('<title>Stage &amp; &quot;Test&quot;</title>');
    expect(html).toContain('<meta property="og:site_name" content="GIGBOY" />');
  });

  it('leaves the build untouched for the default name', () => {
    expect(applyAppNameToHtml(HTML, 'GIGBOY')).toBe(HTML);
  });

  it('sets name and short_name in the manifest', () => {
    const manifest = JSON.parse(applyAppNameToManifest('{"name":"GIGBOY","short_name":"GIGBOY","display":"standalone"}', 'Staging'));
    expect(manifest).toEqual({ name: 'Staging', short_name: 'Staging', display: 'standalone' });
  });
});
