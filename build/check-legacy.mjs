import { parse } from 'acorn';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BANNED = [
  ['Object.fromEntries', /\bObject\s*\.\s*fromEntries\b/],
  ['Array.prototype.flat', /\.\s*flat\s*\(/],
  ['Array.prototype.flatMap', /\.\s*flatMap\s*\(/],
  ['String.prototype.replaceAll', /\.\s*replaceAll\s*\(/],
  ['Promise.allSettled', /\bPromise\s*\.\s*allSettled\b/],
  ['structuredClone', /\bstructuredClone\b/],
  ['AbortSignal.timeout', /\bAbortSignal\s*\.\s*timeout\b/],
  ['RTCRtpReceiver.getCapabilities', /\bRTCRtpReceiver\s*\.\s*getCapabilities\b/],
  ['globalThis (Chromium 71+)', /\bglobalThis\b/],
  ['Array.prototype.at (Chromium 92+)', /\.\s*at\s*\(/],
  ['Object.hasOwn (Chromium 93+)', /\bObject\s*\.\s*hasOwn\b/],
];

// queueMicrotask is Chromium 71+. Libraries (Preact) call it, so it is allowed only when the
// bundle also installs the polyfill from src/platform/polyfills.ts (window.queueMicrotask = ...).
const QUEUE_MICROTASK_USE = /\bqueueMicrotask\b/;
const QUEUE_MICROTASK_POLYFILL = /\bwindow\s*\.\s*queueMicrotask\s*=(?!=)/;

/** Returns a list of problems; empty when the code is safe for Chromium 68. */
export function checkLegacySource(code) {
  const problems = [];
  try {
    parse(code, { ecmaVersion: 2018 });
  } catch (e) {
    problems.push(`parse error (ES2018): ${e.message}`);
  }
  for (const [name, re] of BANNED) {
    if (re.test(code)) problems.push(`banned API used: ${name}`);
  }
  const useCode = code.replace(/\btypeof\s+window\s*\.\s*queueMicrotask\b/g, '').replace(/\bwindow\s*\.\s*queueMicrotask\s*=(?!=)/g, '');
  if (QUEUE_MICROTASK_USE.test(useCode) && !QUEUE_MICROTASK_POLYFILL.test(code)) {
    problems.push('banned API used: queueMicrotask (Chromium 71+; polyfill missing)');
  }
  return problems;
}

// The bundled Hue service runs on Node 8.12 (webOS 5): ES2017, and none of these.
const SERVICE_BANNED = [
  ['Promise.prototype.finally (Node 10+)', /\.\s*finally\s*\(/],
  ['fingerprint256 (Node 9.8+)', /\bfingerprint256\b/],
  ['Object.fromEntries (Node 12+)', /\bObject\s*\.\s*fromEntries\b/],
  ['Array.prototype.flat (Node 11+)', /\.\s*flat(Map)?\s*\(/],
  ['global URL (Node 10+)', /\bnew\s+URL\s*\(/],
  ['String.prototype.trimStart/trimEnd (Node 10+)', /\.\s*trim(Start|End)\s*\(/],
  ['String.prototype.matchAll (Node 12+)', /\.\s*matchAll\s*\(/],
  ['globalThis (Node 12+)', /\bglobalThis\b/],
  // https.get/request(url, options, callback) is Node 10.9+; Node 8 takes (options, callback).
  ['https.get/request 3-argument form (Node 10.9+)', /\bhttps?\s*\.\s*(?:get|request)\s*\([^(){},]*,\s*\{/],
];

/** Returns a list of problems in a Hue service source file; empty when it runs on Node 8.12. */
export function checkServiceSource(code) {
  const problems = [];
  try {
    parse(code, { ecmaVersion: 2017, sourceType: 'script' });
  } catch (e) {
    problems.push(`parse error (ES2017): ${e.message}`);
  }
  for (const [name, re] of SERVICE_BANNED) {
    if (re.test(code)) problems.push(`not on Node 8.12: ${name}`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2] || 'dist/app/app.js';
  const problems = checkLegacySource(readFileSync(file, 'utf8'));
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log('legacy bundle OK');
}
