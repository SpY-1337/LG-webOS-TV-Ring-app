// The alerts service must run on Node 8.12 (webOS 5) and Node 12 (webOS 22+), and the app must
// declare the ACG groups its Luna calls need (webOS TV 26+).
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { tmpdir } from 'node:os';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { join } from 'node:path';
import { parse } from 'acorn';
import { checkServiceSource } from '../../build/check-legacy.mjs';
import { appinfo } from '../../build/appinfo.mjs';
import { checkServices, SERVICE_DIRS } from '../../build/assets.mjs';
import { FakeService, requireAlerts } from './fakes';

const dir = new URL('../../services/ringtv-alerts/', import.meta.url);
const jsFiles: string[] = readdirSync(dir).filter((f: string) => f.endsWith('.js'));
const source = (f: string): any => readFileSync(new URL(f, dir), 'utf8');

describe('alerts service source', () => {
  it('has the service files', () => {
    expect(jsFiles.sort()).toEqual(['barRoute.js', 'lifetime.js', 'login.js', 'notify.js', 'poller.js', 'power.js', 'prefs.js', 'service.js', 'ssap.js', 'store.js']);
  });

  it.each(jsFiles)('%s parses as ES2017 CommonJS and uses nothing newer than Node 8.12', (f) => {
    const code = source(f);
    expect(() => parse(code, { ecmaVersion: 2017, sourceType: 'script' })).not.toThrow();
    expect(checkServiceSource(code)).toEqual([]);
    expect(code).toMatch(/^[\s\S]*'use strict';/);
    // Built-in modules only (plus webos-service, provided by the TV).
    const required = Array.from(code.matchAll(/require\('([^']+)'\)/g), (m: any) => m[1]);
    const allowed = ['fs', 'os', 'path', 'http', 'https', 'crypto', 'net', './barRoute.js', 'webos-service', './store.js', './login.js', './prefs.js', './notify.js', './poller.js', './ssap.js', './lifetime.js', './power.js'];
    required.forEach((r) => expect(allowed).toContain(r));
  });

  it('the luna ids: the app id plus a suffix, so the app may call it', () => {
    const pkg = JSON.parse(source('package.json'));
    const svc = JSON.parse(source('services.json'));
    expect(pkg).toMatchObject({ name: 'com.family.ringtv.alerts', main: 'service.js' });
    expect(pkg.type).toBeUndefined(); // CommonJS
    expect(svc.id).toBe('com.family.ringtv.alerts');
    expect(svc.services).toEqual([expect.objectContaining({ name: 'com.family.ringtv.alerts' })]);
  });

  it('registers the login methods, the alert methods (setPrefs, watch, setVisible, status, pair, simulate), and bootstart (no barEvent: the bar app reports over a loopback port)', () => {
    const s = requireAlerts('service.js').start(FakeService, { store: { read: () => null, write() {}, remove() {} }, log: () => {} });
    expect(s.name).toBe('com.family.ringtv.alerts');
    expect(Object.keys(s.methods).sort()).toEqual([
      'access', 'adoptLogin', 'bootstart', 'cancelRelease', 'confirmRelease', 'hasLogin', 'logout', 'pair', 'ping', 'releaseLogin',
      'setPrefs', 'setVisible', 'simulate', 'status', 'watch',
    ]);
    expect(Object.keys(s.cancels)).toEqual(['watch']); // the page closing ends its feed
  });

  it('the SSAP client key and the prefs are kept in DB8 next to the login (records ssap and prefs)', () => {
    expect(source('service.js')).toMatch(/createDbStore\(\{ call: storeLib\.lunaDb\(service\), name: 'ssap'/);
    expect(source('service.js')).toMatch(/createDbStore\(\{ call: storeLib\.lunaDb\(service\), name: 'prefs'/);
  });

  it('the login lives in a DB8 kind owned by the service; login.json in its directory is only the old place, moved in once', () => {
    // lgtv (webOS 23): after an app update the service directory is root:root 0775 and the service
    // runs as uid 6084, so no file can be created there (storeCheck: mkdir/create EACCES).
    expect(source('service.js')).toMatch(/storeLib\.createDbStore\(\{\s*call: storeLib\.lunaDb\(service\),\s*legacy: storeLib\.createStore\(path\.join\(__dirname, LOGIN_FILE\)\)/);
    expect(requireAlerts('service.js').LOGIN_FILE).toBe('login.json');
    expect(requireAlerts('store.js').LOGIN_KIND).toBe('com.family.ringtv.alerts.login:1');
    expect(source('store.js')).toMatch(/owner: OWNER/);
  });
});

/**
 * Every Luna call the bundled services make, and the ACG group each needs
 * (https://webostv.developer.lge.com/develop/guides/acg-guide). Calls to the app's own services
 * (com.family.ringtv…) need none.
 */
const ACG_FOR: Array<[RegExp, string]> = [
  [/\bactivityManager\b|luna:\/\/com\.webos\.service\.activitymanager\//, 'activity.operation'],
  [/luna:\/\/com\.webos\.service\.db\//, 'database.operation'],
  // The alerts service launches the doorbell bar app (barRoute.js, Task 8), and Ring when the bar
  // couldn't; the alert's View button names the same uri.
  [/luna:\/\/com\.webos\.applicationManager\/launch/, 'application.launcher'],
  // Whether the bar app is installed (the jailed service can't see its files).
  [/luna:\/\/com\.webos\.applicationManager\/getAppLoadStatus/, 'application.query'],
  // The firmware version, so the bar's check runs again after a firmware update.
  [/luna:\/\/com\.webos\.service\.tv\.systemproperty\//, 'systemconfig.query'],
];
/**
 * luna:// targets in the services that need no group of ours. LG's ACG guide re-checked 2026-10-26
 * (Task 4 and Task 8, https://webostv.developer.lge.com/develop/guides/acg-guide):
 * - com.webos.notification (createToast, the bubble): not in the guide's group list at all.
 * - com.webos.service.tvpower (getPowerState, power.js; final review I4): not in the guide either
 *   (re-checked 2026-10-26: not a public API). If a TV refuses it, the screen counts as on, as before
 *   the check existed, and status.power says so (readable false).
 * Not Luna, so outside ACG: SSAP to ws://127.0.0.1:3000 (notify.js, ssap.js), the bar's reports to
 * the alerts service's loopback port (barRoute.js, plain HTTP), and the page's
 * webOSSystem/PalmSystem launchParams and activate(). The guide names DB8 com.palm.db and the
 * activity manager com.palm.activitymanager; the services call DB8 as com.webos.service.db (the same
 * service), and the activity manager through webos-service's activityManager.
 */
const NO_GROUP = ['com.webos.notification', 'com.webos.service.tvpower'];

describe('requiredACG matches the Luna calls the services make', () => {
  const all: any[] = [];
  for (const d of SERVICE_DIRS as string[]) {
    const u = new URL('../../' + d + '/', import.meta.url);
    for (const f of readdirSync(u).filter((x: string) => x.endsWith('.js'))) all.push(readFileSync(new URL(f, u), 'utf8'));
  }

  it('each luna:// target is the app\'s own service or has a known ACG group', () => {
    const targets = new Set<string>();
    for (const code of all) for (const m of code.matchAll(/luna:\/\/([\w.]+)\//g)) targets.add(m[1]);
    for (const t of targets) {
      const own = t.indexOf('com.family.ringtv') === 0;
      const known = ACG_FOR.some(([re]) => re.test('luna://' + t + '/') || re.source.indexOf(t.replace(/\./g, '\\.') + '\\/') >= 0) || NO_GROUP.indexOf(t) >= 0;
      expect({ t, ok: own || known }).toEqual({ t, ok: true });
    }
  });

  it('appinfo lists exactly the groups those calls need', () => {
    const needed = new Set<string>();
    for (const code of all) for (const [re, group] of ACG_FOR) if (re.test(code)) needed.add(group);
    expect(appinfo().requiredACG.slice().sort()).toEqual(Array.from(needed).sort());
  });
});

describe('the build checks and packages both services', () => {
  it('SERVICE_DIRS has the Hue and alerts services, and both pass the check', () => {
    expect(SERVICE_DIRS).toEqual(['services/ringtv-hue', 'services/ringtv-alerts']);
    expect(checkServices()).toEqual([]);
  });

  it('a run-time file left in a service folder (a Ring login) is refused, so it can never be packaged', () => {
    const root = mkdtempSync(join(tmpdir(), 'ring-svc-'));
    try {
      for (const d of SERVICE_DIRS) {
        mkdirSync(join(root, d), { recursive: true });
        writeFileSync(join(root, d, 'package.json'), '{}');
        writeFileSync(join(root, d, 'services.json'), '{}');
      }
      expect(checkServices(root)).toEqual([]);
      writeFileSync(join(root, 'services/ringtv-alerts', 'login.json'), '{}');
      writeFileSync(join(root, 'services/ringtv-alerts', 'login.json.tmp'), '{}');
      expect(checkServices(root).join('\n')).toMatch(/login\.json: a run-time file[\s\S]*login\.json\.tmp: a run-time file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('deploy packages every service folder, as the build staged it (with the doorbell bar stamp)', () => {
    const deploy = readFileSync(new URL('../../tools/deploy.mjs', import.meta.url), 'utf8');
    expect(deploy).toContain('SERVICE_DIRS.map((d) => `dist/app-services/${basename(d)}`)');
    expect(deploy).toContain("...services, '-o', 'dist'");
  });
});
