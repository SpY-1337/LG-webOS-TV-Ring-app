import { checkLegacySource } from '../../build/check-legacy.mjs';
test('accepts ES2018', () => { expect(checkLegacySource('const a = {...b}; async function f(){ for await (const x of y){} }')).toEqual([]); });
test('rejects optional chaining', () => { expect(checkLegacySource('a?.b').join()).toMatch(/parse/i); });
test('rejects banned APIs', () => { expect(checkLegacySource('Object.fromEntries(x); y.flat();').join()).toMatch(/Object\.fromEntries.*flat/s); });
test('rejects globalThis, .at() and Object.hasOwn', () => {
  const p = checkLegacySource('globalThis.x; a.at(-1); Object.hasOwn(a, "b");').join();
  expect(p).toMatch(/globalThis/);
  expect(p).toMatch(/Array\.prototype\.at/);
  expect(p).toMatch(/Object\.hasOwn/);
});
test('rejects queueMicrotask without the polyfill', () => { expect(checkLegacySource('queueMicrotask(f)').join()).toMatch(/queueMicrotask/); });
test('accepts queueMicrotask when the polyfill is installed', () => {
  const polyfill = 'if (typeof window.queueMicrotask !== "function") { window.queueMicrotask = function queueMicrotask2(cb) { Promise.resolve().then(cb); }; }';
  expect(checkLegacySource(polyfill + ' (u || queueMicrotask)(j);')).toEqual([]);
});
test('accepts the minified polyfill (anonymous function, no spaces) with a minified use', () => {
  const min = 'typeof window.queueMicrotask!="function"&&(window.queueMicrotask=function(t){Promise.resolve().then(t)});function Bo(){(qt||queueMicrotask)(Bo)}';
  expect(checkLegacySource(min)).toEqual([]);
  expect(checkLegacySource('window.queueMicrotask||(window.queueMicrotask=function(e){Promise.resolve().then(e)});queueMicrotask(f)')).toEqual([]);
});
test('rejects a minified bundle that uses queueMicrotask without installing it', () => {
  expect(checkLegacySource('typeof window.queueMicrotask!="function";(qt||queueMicrotask)(Bo)').join()).toMatch(/queueMicrotask/);
  expect(checkLegacySource('window.queueMicrotask==x;queueMicrotask(f)').join()).toMatch(/queueMicrotask/);
});
test('still rejects ES2019 optional catch binding', () => { expect(checkLegacySource('try{a()}catch{}').join()).toMatch(/parse/i); });
