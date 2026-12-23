import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

function openssl() {
  const candidates = ['openssl'];
  if (process.platform === 'win32') {
    const programs = process.env.ProgramFiles || 'C:/Program Files';
    candidates.push(join(programs, 'Git', 'usr', 'bin', 'openssl.exe'));
    candidates.push(join(programs, 'Git', 'mingw64', 'bin', 'openssl.exe'));
  }
  for (const binary of candidates) {
    try {
      execFileSync(binary, ['version'], { stdio: 'ignore' });
      return binary;
    } catch {}
  }
  throw new Error('Tests require OpenSSL 3 on PATH or bundled with Git for Windows.');
}

/** Generate a fresh local test-server identity, load it, and remove its temporary files. */
export function createTestTls(commonName) {
  if (!/^[a-f0-9]{16}$/i.test(commonName)) throw new Error('Invalid test bridge identity');
  const tempRoot = resolve(tmpdir());
  const directory = resolve(mkdtempSync(join(tempRoot, 'ring-test-tls-')));
  // Verify the absolute deletion target before using recursive cleanup on Windows.
  if (dirname(directory) !== tempRoot || !basename(directory).startsWith('ring-test-tls-')) {
    throw new Error('Test TLS temporary directory escaped its expected parent');
  }
  try {
    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    execFileSync(openssl(), [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-sha256', '-noenc', '-days', '2', '-keyout', key, '-out', cert,
      '-subj', '/C=ZZ/O=Local test fixture/CN=' + commonName,
    ], { stdio: 'pipe' });
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
