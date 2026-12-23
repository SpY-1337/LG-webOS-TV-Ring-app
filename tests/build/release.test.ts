// @ts-expect-error the project has no @types/node; vitest runs on Node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { spawnSync } from 'node:child_process';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { tmpdir } from 'node:os';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { join } from 'node:path';
import { checkLegacySource } from '../../build/check-legacy.mjs';

declare const process: { execPath: string };
const BANNER = '/*! Ring for LG TV — © 2026 SpY. All rights reserved. Unauthorised copying, modification, redistribution or rebranding is prohibited except as permitted by law. */';

/** One build (one bundle for every TV): the app's and the bar app's app.js, and the build's output. */
function build(dev: boolean, extra: string[] = []): { app: string; bar: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ring-build-'));
  const out = join(dir, 'app');
  const args = ['build/build.mjs', '--out', out, ...extra];
  if (dev) args.push('--dev');
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  const app = readFileSync(join(out, 'app.js'), 'utf8');
  const bar = readFileSync(join(out + '-bar', 'app.js'), 'utf8');
  rmSync(dir, { recursive: true, force: true });
  return { app, bar, log: r.stdout + r.stderr };
}

describe('release and dev builds', () => {
  it('release: banner first, no source map, minified; both bundles pass the legacy check', () => {
    const { app, bar, log } = build(false);
    for (const js of [app, bar]) {
      expect(js.startsWith(BANNER + '\n')).toBe(true);
      expect(js).not.toContain('sourceMappingURL');
      expect(js).not.toMatch(/\n {2,}\S/);
      expect(js.split('\n').length).toBeLessThan(10);
      expect(checkLegacySource(js)).toEqual([]);
    }
    // The build runs the check itself, on both bundles.
    expect(log.match(/legacy bundle OK/g)).toHaveLength(2);
  }, 60000);
  it('--dev stays readable and has no banner requirement; both bundles pass the legacy check', () => {
    const { app, bar, log } = build(true);
    expect(app).toMatch(/\n {2,}\S/);
    expect(app.split('\n').length).toBeGreaterThan(1000);
    for (const js of [app, bar]) expect(checkLegacySource(js)).toEqual([]);
    expect(log.match(/legacy bundle OK/g)).toHaveLength(2);
  }, 60000);
});

describe('one app for every TV', () => {
  it('the build has no flavor: no __FLAVOR__ define, one chrome68 target, the ES2018 catch kept', () => {
    const src = readFileSync('build/build.mjs', 'utf8');
    expect(src).not.toMatch(/__FLAVOR__/);
    expect(src).toMatch(/target: 'chrome68'/);
    expect(src).not.toMatch(/chrome87/);
    expect(src).toMatch(/supported: \{ 'optional-catch-binding': false \}/);
  });
  it('the flavor is decided in the bundle at run time (the UA check ships; no constant replaced it)', () => {
    const { app, bar } = build(true);
    for (const js of [app, bar]) {
      expect(js).toMatch(/navigator\.userAgent/);
      expect(js).toMatch(/typeof __FLAVOR__/);
    }
  }, 60000);
  it('an old --flavor is accepted, ignored, and said so in one line', () => {
    const { app, log } = build(false, ['--flavor', 'legacy']);
    expect(log).toMatch(/--flavor is ignored/);
    expect(checkLegacySource(app)).toEqual([]);
  }, 60000);
});
