import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { getAppBrand } from '../src/lib/appBrand';

const root = process.cwd();
const publicDir = path.join(root, 'public');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

describe('iris-files app branding', () => {
  it('defines the Drive icon set', () => {
    const brand = getAppBrand('files');
    expect(fs.existsSync(path.join(publicDir, brand.iconSvg))).toBe(true);
    expect(fs.existsSync(path.join(publicDir, brand.appleTouchPng))).toBe(true);
    expect(fs.existsSync(path.join(publicDir, brand.pwa192Png))).toBe(true);
    expect(fs.existsSync(path.join(publicDir, brand.pwa512Png))).toBe(true);
  });

  it('points the html entry to the Drive favicon svg', () => {
    const source = read('index.html');
    const brand = getAppBrand('files');

    expect(source).toContain(`type="image/svg+xml" href="%BASE_URL%${brand.iconSvg}"`);
    expect(source).not.toContain('iris-favicon.png');
  });

  it('uses a product-cased browser page title', () => {
    const source = read('index.html');
    const brand = getAppBrand('files');

    expect(source).toContain(`<title>${brand.displayName}</title>`);
  });

  it('keeps the shared header logo on the app name', () => {
    const source = read('src/components/Logo.svelte');

    expect(source).toContain('>{brand.label}</span>');
    expect(source).not.toContain('>iris <span');
  });

  it('uses the Drive install icons in the portable build config', () => {
    const source = read('vite.config.ts');

    expect(source).toContain("const brand = getAppBrand('files')");
    expect(source).toContain('includeAssets: [brand.iconSvg, brand.appleTouchPng]');
    expect(source).toContain("icons: getAppPwaIcons('files')");
    expect(source).not.toContain("'iris-logo.png'");
  });

  it('associates Android HTTPS links with the release Drive app', () => {
    const association = JSON.parse(read('public/.well-known/assetlinks.json'));
    expect(association).toEqual([{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'to.iris.drive',
        sha256_cert_fingerprints: [expect.stringMatching(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/)],
      },
    }]);
  });

  it('publishes the Drive universal-link association file', () => {
    const association = JSON.parse(
      fs.readFileSync(path.join(publicDir, '.well-known/apple-app-site-association'), 'utf8')
    );

    expect(association.applinks.details[0].appIDs).toContain('J8PPJKD7TA.to.iris.drive.macos');
    expect(association.applinks.details[0].appIDs).toContain('J8PPJKD7TA.to.iris.drive.ios');
    expect(association.applinks.details[0].appIDs).toContain('8G9P8AN75D.to.iris.drive.macos');
    // The App Store/TestFlight iOS build (ios/project.yml in iris-drive).
    expect(association.applinks.details[0].appIDs).toContain('8G9P8AN75D.fi.siriusbusiness.drive');
    expect(association.webcredentials.apps).toContain('8G9P8AN75D.fi.siriusbusiness.drive');
  });
});
