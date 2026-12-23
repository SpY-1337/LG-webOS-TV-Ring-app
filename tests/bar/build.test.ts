// Task 7: the bar app is built next to the main app (dist/app-bar) and installed with it.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { spawnSync } from 'node:child_process';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { tmpdir } from 'node:os';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { join } from 'node:path';
import { appinfo } from '../../build/appinfo.mjs';
import { BAR_APP_ID, barAppinfo } from '../../build/bar-appinfo.mjs';
import { checkLegacySource } from '../../build/check-legacy.mjs';
import { barStamp } from '../../build/assets.mjs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';

declare const process: { execPath: string };

describe('the bar app appinfo', () => {
  it('com.family.ringtv.bar: an overlay window, see-through, the same ACG groups as the main app', () => {
    const a = barAppinfo();
    expect(BAR_APP_ID).toBe('com.family.ringtv.bar');
    expect(a).toMatchObject({
      id: 'com.family.ringtv.bar',
      type: 'web',
      main: 'index.html',
      defaultWindowType: 'overlay',
      transparent: true,
      resolution: '1920x1080',
      disableBackHistoryAPI: true,
      version: appinfo().version,
    });
    // Its one Luna call is Watch opening Ring; it reports over the service's loopback port.
    expect(a.requiredACG).toEqual(['application.launcher']);
    expect(a).not.toHaveProperty('bgColor');
  });
});

describe('the bar build', () => {
  it('builds <out>-bar; the bar bundle passes the legacy check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ring-bar-'));
    try {
      const out = join(dir, 'app');
      const r = spawnSync(process.execPath, ['build/build.mjs', '--out', out], { encoding: 'utf8' });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const bar = out + '-bar';
      for (const f of ['index.html', 'app.js', 'app.css', 'appinfo.json', 'icon.png', 'assets/fonts/safe_font_ring_sans_bold.ttf']) {
        expect(existsSync(join(bar, f)), f).toBe(true);
      }
      expect(JSON.parse(readFileSync(join(bar, 'appinfo.json'), 'utf8'))).toEqual(barAppinfo());
      const js = readFileSync(join(bar, 'app.js'), 'utf8');
      expect(checkLegacySource(js)).toEqual([]);
      expect(readFileSync(join(bar, 'index.html'), 'utf8')).toMatch(/<script src="app\.js"><\/script>/);
      expect(readFileSync(join(bar, 'app.css'), 'utf8')).toMatch(/bar-still-in/);
      // The services as packaged: a copy of each, and the bar check's stamp for this very bar build.
      const svc = out + '-services';
      for (const d of ['ringtv-hue', 'ringtv-alerts']) expect(existsSync(join(svc, d, 'service.js')), d).toBe(true);
      expect(JSON.parse(readFileSync(join(svc, 'ringtv-alerts', 'bar-stamp.json'), 'utf8'))).toEqual(barStamp(bar, join(svc, 'ringtv-alerts')));
      expect(existsSync('services/ringtv-alerts/bar-stamp.json')).toBe(false); // the source tree stays clean
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  it('the bar stamp changes with any bar file or the bar app\'s version, and only then', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ring-stamp-'));
    try {
      writeFileSync(join(dir, 'appinfo.json'), JSON.stringify({ version: '1.0.0' }));
      writeFileSync(join(dir, 'app.js'), 'one');
      const a = barStamp(dir);
      expect(a).toEqual({ app: appinfo().version, bar: '1.0.0', hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(barStamp(dir)).toEqual(a);
      writeFileSync(join(dir, 'app.js'), 'two');
      const b = barStamp(dir);
      expect(b.hash).not.toBe(a.hash);
      cpSync(join(dir, 'app.js'), join(dir, 'extra.css'));
      expect(barStamp(dir).hash).not.toBe(b.hash);
      writeFileSync(join(dir, 'appinfo.json'), JSON.stringify({ version: '1.0.1' }));
      expect(barStamp(dir)).toMatchObject({ bar: '1.0.1' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Task 8 N1: the stamp also covers the staged alerts service (not its own bar-stamp.json)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ring-stamp-'));
    try {
      const bar = join(dir, 'bar');
      const svc = join(dir, 'svc');
      mkdirSync(bar);
      mkdirSync(svc);
      writeFileSync(join(bar, 'appinfo.json'), JSON.stringify({ version: '1.0.0' }));
      writeFileSync(join(bar, 'app.js'), 'bar');
      writeFileSync(join(svc, 'barRoute.js'), 'one');
      const a = barStamp(bar, svc);
      expect(a.hash).not.toBe(barStamp(bar).hash);
      writeFileSync(join(svc, 'bar-stamp.json'), JSON.stringify(a));
      expect(barStamp(bar, svc)).toEqual(a); // the stamp file itself changes nothing
      writeFileSync(join(svc, 'barRoute.js'), 'two');
      const b = barStamp(bar, svc);
      expect(b.hash).not.toBe(a.hash);
      writeFileSync(join(svc, 'power.js'), 'new');
      expect(barStamp(bar, svc).hash).not.toBe(b.hash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deploy packages and installs both apps (main with the services, then the bar), never removing the bar', () => {
    const src = readFileSync('tools/deploy.mjs', 'utf8');
    expect(src).toContain("runAres('package', ['dist/app', ...services, '-o', 'dist'])");
    expect(src).toContain("runAres('package', ['dist/app-bar', '-o', 'dist'])");
    expect(src).toMatch(/BAR_APP_ID/);
    expect(src).not.toMatch(/'--remove', BAR_APP_ID/);
  });

  it('deploy builds the one app: no flavor in the build call, an old --flavor only gets a notice', () => {
    const src = readFileSync('tools/deploy.mjs', 'utf8');
    expect(src).toContain("spawnSync(process.execPath, ['build/build.mjs', ...(has('dev') ? ['--dev'] : [])]");
    expect(src).toMatch(/--flavor is ignored/);
    expect(src).not.toMatch(/legacy\|modern/);
    // The install retry for webOS 5 stays: 8 tries with growing waits (2026-10-28), and a running
    // app is closed before the launch so the new page loads.
    expect(src).toMatch(/const INSTALL_TRIES = 8;/);
    expect(src).toMatch(/attempt <= INSTALL_TRIES/);
    expect(src).toMatch(/setTimeout\(r2, attempt \* 5000\)/);
    expect(src).toMatch(/ipk verified failed/);
    expect(src).toContain("'--close', APP_ID]");
  });
});
