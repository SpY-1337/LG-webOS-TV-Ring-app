import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { appinfo } from './appinfo.mjs';
import { barAppinfo } from './bar-appinfo.mjs';
import { ALERTS_SERVICE_DIR, SERVICE_DIRS, barStamp, checkServices, hueLogo } from './assets.mjs';
import { basename } from 'node:path';

// One app for every TV (usage: build.mjs [--dev] [--out dir]): one bundle each for the app and the
// bar app, built for the oldest browser, webOS 5's Chromium 68. The app picks its flavor at run time
// (src/platform/flavor.ts).
if (process.argv.includes('--flavor')) console.warn('--flavor is ignored: one build runs on every TV');
const dev = process.argv.includes('--dev');
const outArg = process.argv.indexOf('--out');
const out = outArg >= 0 ? process.argv[outArg + 1] : 'dist/app';
const BANNER =
  '/*! Ring for LG TV — © 2026 SpY. All rights reserved. Unauthorised copying, modification, redistribution or rebranding is prohibited except as permitted by law. */';
// The main app in <out>, the doorbell bar app (src/bar, com.family.ringtv.bar) in <out>-bar.
const barOut = `${out}-bar`;

async function bundle(entry, dir) {
  await build({
    entryPoints: [entry],
    outfile: `${dir}/app.js`,
    bundle: true,
    format: 'iife',
    target: 'chrome68',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    // __HUE_LOGO__: the Philips Hue logo's path when assets/hue has one, else '' (bulb + words).
    define: { __HUE_LOGO__: JSON.stringify(hueLogo()) },
    // Release (default) is minified with the copyright banner; --dev stays readable for TV debugging.
    minify: !dev,
    sourcemap: false,
    legalComments: 'none',
    banner: dev ? {} : { js: BANNER },
    // The legacy check parses as ES2018; keep the minifier from emitting `catch {}` (ES2019).
    supported: { 'optional-catch-binding': false },
    charset: 'utf8',
    external: ['*.ttf', '*.png'],
    logLevel: 'info',
  });
  // esbuild emits app.css only if the bundle imports CSS; guarantee it exists.
  if (!existsSync(`${dir}/app.css`)) writeFileSync(`${dir}/app.css`, '');
}

function copyIcons(dir) {
  // Include the source license and dependency notices in both downloadable applications.
  for (const notice of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) cpSync(notice, `${dir}/${notice}`);
  for (const icon of ['icon.png', 'largeIcon.png']) {
    if (existsSync(`assets/${icon}`)) cpSync(`assets/${icon}`, `${dir}/${icon}`);
  }
}

for (const dir of [out, barOut]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

await bundle('src/main.tsx', out);
cpSync('src/index.html', `${out}/index.html`);
if (existsSync('assets')) {
  cpSync('assets', `${out}/assets`, { recursive: true });
  copyIcons(out);
}
writeFileSync(`${out}/appinfo.json`, JSON.stringify(appinfo(), null, 2));

// The bar app: its bundle, its page, the fonts and icons (nothing else of assets is drawn there).
await bundle('src/bar/main.tsx', barOut);
cpSync('src/bar/index.html', `${barOut}/index.html`);
if (existsSync('assets/fonts')) cpSync('assets/fonts', `${barOut}/assets/fonts`, { recursive: true });
copyIcons(barOut);
writeFileSync(`${barOut}/appinfo.json`, JSON.stringify(barAppinfo(), null, 2));

// The bundled services (packaged next to the app by tools/deploy.mjs) must run on Node 8.12.
const serviceProblems = checkServices();
if (serviceProblems.length) {
  console.error(serviceProblems.join('\n'));
  process.exit(1);
}
console.log('services OK');

// The services as they are packaged (tools/deploy.mjs packages <out>-services/*, never the source
// folders): a copy, plus the alerts service's bar-stamp.json, so the doorbell bar's check runs again
// whenever the app, the bar app or the alerts service changes (barRoute.js readStamp; the service
// can't read the bar app's files from its jail).
const svcOut = `${out}-services`;
rmSync(svcOut, { recursive: true, force: true });
for (const rel of SERVICE_DIRS) cpSync(rel, `${svcOut}/${basename(rel)}`, { recursive: true });
const alertsOut = `${svcOut}/${basename(ALERTS_SERVICE_DIR)}`;
writeFileSync(`${alertsOut}/bar-stamp.json`, JSON.stringify(barStamp(barOut, alertsOut)));

// Every TV runs these bundles, webOS 5 (Chromium 68) included: the legacy check runs on both, always.
for (const js of [`${out}/app.js`, `${barOut}/app.js`]) {
  const r = spawnSync(process.execPath, ['build/check-legacy.mjs', js], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(1);
}
