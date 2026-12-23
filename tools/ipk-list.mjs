// Lists what an IPK holds (ar archive → data.tar.gz → tar) and checks the bundled Hue service as
// packaged (after ares-package's own minification): ES2017 and nothing Node 8.12 lacks.
// node tools/ipk-list.mjs dist/com.family.ringtv_1.0.0_all.ipk [--extract <dir>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { checkServiceSource } from '../build/check-legacy.mjs';

const SERVICE_PREFIX = 'usr/palm/services/com.family.ringtv.hue/';

/** The members of an `ar` archive: [{ name, data }]. */
export function readAr(buf) {
  if (buf.slice(0, 8).toString('latin1') !== '!<arch>\n') throw new Error('not an ar archive');
  const out = [];
  let pos = 8;
  while (pos + 60 <= buf.length) {
    const name = buf.slice(pos, pos + 16).toString('latin1').trim().replace(/\/$/, '');
    const size = parseInt(buf.slice(pos + 48, pos + 58).toString('latin1').trim(), 10);
    out.push({ name, data: buf.slice(pos + 60, pos + 60 + size) });
    pos += 60 + size + (size % 2);
  }
  return out;
}

/** The files of a tar archive: [{ path, size, data }] (directories left out). */
export function readTar(buf) {
  const out = [];
  let pos = 0;
  while (pos + 512 <= buf.length) {
    const h = buf.slice(pos, pos + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.slice(a, b).toString('utf8').replace(/\0.*$/s, '');
    const name = str(0, 100);
    const prefix = str(345, 500);
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const path = (prefix ? prefix + '/' : '') + name;
    if (type === '0' || type === '\0') out.push({ path: path.replace(/^\.\//, ''), size, data: buf.slice(pos + 512, pos + 512 + size) });
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

export function ipkFiles(file) {
  const data = readAr(readFileSync(file)).find((m) => m.name.startsWith('data.tar'));
  if (!data) throw new Error('no data.tar in ' + file);
  return readTar(gunzipSync(data.data));
}

if (process.argv[1] && process.argv[1].endsWith('ipk-list.mjs')) {
  const file = process.argv[2];
  const ex = process.argv.indexOf('--extract');
  const files = ipkFiles(file);
  for (const f of files) console.log(String(f.size).padStart(9), f.path);
  const svc = files.filter((f) => f.path.startsWith(SERVICE_PREFIX));
  let bad = 0;
  for (const f of svc.filter((x) => x.path.endsWith('.js'))) {
    const p = checkServiceSource(f.data.toString('utf8'));
    if (p.length) { bad++; console.error(f.path, p.join('; ')); }
  }
  console.log(`hue service files: ${svc.length}${bad ? ` (${bad} with problems)` : ', ES2017 / Node 8.12 OK'}`);
  if (ex >= 0) {
    const dir = process.argv[ex + 1];
    for (const f of svc) {
      const dest = join(dir, f.path.slice(SERVICE_PREFIX.length));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, f.data);
    }
    console.log('extracted the service to', dir);
  }
  if (!svc.length || bad) process.exit(1);
}
