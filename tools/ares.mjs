import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shim = path.join(root, 'tools', 'node24-shim.cjs');

/** Runs node_modules/.bin/ares-<cmd> with the Node 24 shim preloaded. */
export function runAres(cmd, args) {
  return new Promise((resolve) => {
    const bin = path.join(root, 'node_modules', '.bin', `ares-${cmd}${process.platform === 'win32' ? '.cmd' : ''}`);
    const env = { ...process.env, NODE_OPTIONS: `--require ${shim}` };
    const p = spawn(bin, args, { cwd: root, env, shell: process.platform === 'win32' });
    let out = '';
    p.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
    p.stderr.on('data', (d) => { out += d; process.stderr.write(d); });
    p.on('error', (e) => resolve({ code: 1, out: out + String(e) }));
    p.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}
