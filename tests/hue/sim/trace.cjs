// Prints one simulator scenario's full log (a debugging aid for tests/hue/attack.test.ts).
// node tests/hue/sim/trace.cjs <kind> <call> [<call2>]   e.g. refuse 40 45
'use strict';
const path = require('path');
const { makeSim, makeBridge, home } = require('./sim.cjs');
const effect = require(path.join(__dirname, '../../../services/ringtv-hue/effect.js'));
const [kind, k1, k2] = process.argv.slice(2);
(async () => {
  const sim = makeSim();
  const br = makeBridge(sim, home(), {});
  const api = br.api.for('TV', { fault: (c) => (c.n === Number(k1) || c.n === Number(k2) ? kind : undefined) });
  let res;
  effect.runBreathe(api, ['1'], { now: () => 1.8e12 + sim.t, sleep: (ms) => sim.sleep(ms), apiBase: '/api/K' }).then((r) => { res = r; });
  await sim.run();
  br.log.forEach((l) => console.log(l));
  console.log(JSON.stringify(res));
  br.problems.concat(br.endProblems()).forEach((p) => console.log('!! ' + p));
})();
