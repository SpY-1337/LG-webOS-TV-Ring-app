import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { appinfo } from './appinfo.mjs';
import { checkServiceSource } from './check-legacy.mjs';

export const HUE_SERVICE_DIR = 'services/ringtv-hue';

/**
 * The owner-supplied Philips Hue logo, as the app refers to it, or '' when there is none
 * (the mark then shows a bulb and the words). An SVG is preferred over a PNG.
 */
export function hueLogo(root = '.') {
  for (const name of ['philips-hue-logo.svg', 'philips-hue-logo.png']) {
    if (existsSync(join(root, 'assets', 'hue', name))) return `assets/hue/${name}`;
  }
  return '';
}

/** The bundled services (each is one of the IPK's service directories). */
export const ALERTS_SERVICE_DIR = 'services/ringtv-alerts';
export const SERVICE_DIRS = [HUE_SERVICE_DIR, ALERTS_SERVICE_DIR];

/**
 * Files a service writes at run time on the TV (the Ring login, its temp file). One left in a
 * source folder would be packaged into the IPK, so the build refuses it.
 */
const RUNTIME_FILE = /^(login\.json|.*\.tmp|.*\.jsonl|ssap-key\.json|prefs\.json)$/;

/** The stamp's own file in the staged alerts service. */
const STAMP_FILE = 'bar-stamp.json';

/**
 * The doorbell bar check's install stamp (services/ringtv-alerts/barRoute.js readStamp): the app's
 * and the bar app's appinfo versions and a SHA-256 over every file of the built bar app and, given
 * `serviceDir`, of the staged alerts service (paths and contents, in a fixed order; Task 8 N1). It
 * changes whenever the bar app, the service or either version does.
 */
export function barStamp(barDir, serviceDir) {
  const hash = createHash('sha256');
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const r = rel ? rel + '/' + name : name;
      if (statSync(full).isDirectory()) walk(full, r);
      else if (!(rel === 'service:' && name === STAMP_FILE)) {
        hash.update(r + '\0');
        hash.update(readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(barDir, '');
  // The service's files under their own prefix (the stamp file itself is never hashed).
  if (serviceDir) walk(serviceDir, 'service:');
  const bar = JSON.parse(readFileSync(join(barDir, 'appinfo.json'), 'utf8'));
  return { app: appinfo().version, bar: bar.version, hash: hash.digest('hex') };
}

/** Problems in the bundled services' sources (Node 8.12 / ES2017), per file; empty when OK. */
export function checkServices(root = '.') {
  const problems = [];
  for (const rel of SERVICE_DIRS) {
    const dir = join(root, rel);
    if (!existsSync(dir)) {
      problems.push(`${rel} missing`);
      continue;
    }
    const files = readdirSync(dir);
    for (const f of files.filter((x) => x.endsWith('.js'))) {
      for (const p of checkServiceSource(readFileSync(join(dir, f), 'utf8'))) problems.push(`${rel}/${f}: ${p}`);
    }
    for (const f of ['package.json', 'services.json']) {
      if (!existsSync(join(dir, f))) problems.push(`${rel}/${f} missing`);
    }
    for (const f of files.filter((x) => RUNTIME_FILE.test(x))) problems.push(`${rel}/${f}: a run-time file would be packaged; remove it`);
  }
  return problems;
}

