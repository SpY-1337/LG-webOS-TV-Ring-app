import { basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runAres } from './ares.mjs';
import { SERVICE_DIRS } from '../build/assets.mjs';
import { BAR_APP_ID } from '../build/bar-appinfo.mjs';

const APP_ID = 'com.family.ringtv';
const VERSION = '1.0.0';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name) => process.argv.includes(`--${name}`);

// usage: deploy.mjs --tv lgtv|lgtv2 [--package-only] [--dev] [--force-remove]
// One app for every TV: the same two packages go to webOS 5 and webOS 23; the app picks its flavor
// at run time. An old command's --flavor still works: it is ignored.
if (has('flavor')) console.warn(`--flavor is ignored (${arg('flavor')}): one package runs on every TV`);

// Always rebuild so the package matches the requested mode: release (minified) unless --dev.
const built = spawnSync(process.execPath, ['build/build.mjs', ...(has('dev') ? ['--dev'] : [])], { stdio: 'inherit' });
if (built.status !== 0) { console.error('build failed'); process.exit(1); }
console.log(has('dev') ? 'building DEV (unminified)' : 'building RELEASE (minified)');

/** ares-package's output for `id`. */
const ipkOf = (id) => `dist/${id}_${VERSION}_all.ipk`;

/**
 * Two IPKs: ares-package takes one app per package (OVER_APPCOUNT), so the doorbell bar app
 * (com.family.ringtv.bar, an overlay window) is its own package next to the main one.
 */
async function packageIpks() {
  // The app plus its services (Hue doorbell lights; alerts and the Ring login), as the build staged
  // them (dist/app-services: the sources plus the doorbell bar's install stamp).
  const services = SERVICE_DIRS.map((d) => `dist/app-services/${basename(d)}`);
  const main = await runAres('package', ['dist/app', ...services, '-o', 'dist']);
  if (main.code !== 0) throw new Error('ares-package failed (main app)');
  const bar = await runAres('package', ['dist/app-bar', '-o', 'dist']);
  if (bar.code !== 0) throw new Error('ares-package failed (bar app)');
  return [ipkOf(APP_ID), ipkOf(BAR_APP_ID)];
}

const ipks = await packageIpks();
for (const ipk of ipks) console.log(`packaged ${ipk}`);
if (has('package-only')) process.exit(0);

const tv = arg('tv');
if (!tv) { console.error('--tv required'); process.exit(2); }

if (has('force-remove')) {
  console.warn('WARNING: --force-remove uninstalls the app and wipes the saved Ring login.');
  await runAres('install', ['--device', tv, '--remove', APP_ID]);
}

/**
 * Installs one IPK in place (never removing what is there), retrying a failed verification. webOS 5
 * often refuses a fresh IPK ("ipk verified failed") several times in a row, then takes it after a
 * short wait: up to 8 tries, waiting 5 s more each time (2026-10-28, lgtv2).
 */
const INSTALL_TRIES = 8;
async function install(ipk) {
  for (let attempt = 1; attempt <= INSTALL_TRIES; attempt++) {
    const r = await runAres('install', ['--device', tv, ipk]);
    if (r.code === 0 && !/ipk verified failed/i.test(r.out)) return true;
    if (!/ipk verified failed/i.test(r.out)) return false;
    if (attempt === INSTALL_TRIES) break;
    console.warn(`${basename(ipk)}: ipk verified failed, retry ${attempt}/${INSTALL_TRIES - 1} in ${attempt * 5} s`);
    await new Promise((r2) => setTimeout(r2, attempt * 5000));
  }
  return false;
}

// The main app (with its services) first, then the bar app.
for (const ipk of ipks) {
  if (!(await install(ipk))) { console.error(`install failed: ${ipk}`); process.exit(1); }
}

// A launch of a running app only brings it forward (the old page stays): close it first.
await runAres('launch', ['--device', tv, '--close', APP_ID]);
const l = await runAres('launch', ['--device', tv, APP_ID]);
process.exit(l.code);
