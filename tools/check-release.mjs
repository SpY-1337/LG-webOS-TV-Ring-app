import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ipkFiles } from './ipk-list.mjs';
import { checkLegacySource, checkServiceSource } from '../build/check-legacy.mjs';

const forbidden = /(^|\/)(?:\.git|\.dev-secrets|\.claude|\.superpowers|node_modules|scratch[^/]*)(\/|$)|(^|\/)(?:login|ssap-key|prefs)\.json$|\.(?:tmp|jsonl|apkm|apk|map|key|pem|pfx|p12)$/i;
const errors = [];
const expected = ['com.family.ringtv_1.0.0_all.ipk', 'com.family.ringtv.bar_1.0.0_all.ipk'];
let total = 0;
for (const name of expected) {
  const file = join('dist', name);
  if (!existsSync(file)) { errors.push(`Missing package: ${name}`); continue; }
  const entries = ipkFiles(file);
  total += entries.length;
  for (const entry of entries) {
    if (forbidden.test(entry.path)) errors.push(`${name}: unexpected private/development file ${entry.path}`);
    if (/\.(?:js|json|html|css|md)$/.test(entry.path)) {
      const text = entry.data.toString('utf8');
      if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+|\bgh[pousr]_[A-Za-z0-9_]{20,}/.test(text)) errors.push(`${name}: credential-shaped content in ${entry.path}`);
      if (entry.path.endsWith('/app.js')) for (const p of checkLegacySource(text)) errors.push(`${name}: ${p}`);
      if (/\/services\/[^/]+\/[^/]+\.js$/.test(entry.path)) for (const p of checkServiceSource(text)) errors.push(`${name}: ${entry.path}: ${p}`);
    }
  }
  const app = name.includes('.bar_') ? 'com.family.ringtv.bar' : 'com.family.ringtv';
  for (const notice of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const entry = entries.find(e => e.path === `usr/palm/applications/${app}/${notice}`);
    if (!entry || !entry.data.equals(readFileSync(notice))) errors.push(`${name}: missing or different ${notice}`);
  }
  console.log(`${basename(file)}: inspected ${entries.length} packaged files`);
}
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
else console.log(`Release checks passed: ${expected.length} IPKs, ${total} files, both application bundles and both services checked.`);
