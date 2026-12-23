/* Ring for LG TV, doorbell lights: one controller TV per bridge. Plain CommonJS, ES2017 only.
 *
 * Turning Doorbell lights on claims the bridge with a CLIP generic status sensor named
 * `ringtv controller` whose uniqueid carries this TV's id. While the app is open with the feature
 * on, the TV writes the sensor's state every minute, so the bridge stamps `lastupdated`.
 *  - No claim, or only a stale one (no heartbeat for FRESH_S, 3 minutes, on the bridge's clock):
 *    this TV takes over. The app lets go of its claim when it is hidden, so the other TV takes
 *    over at its next heartbeat; FRESH_S covers a TV that could not say so (standby).
 *  - A fresh claim of another TV: "Doorbell lights are set up on another TV." (a forced claim,
 *    "Use this TV instead", takes over).
 *  - Two claims made at the same moment: the lower sensor id is the controller.
 * Only the controller runs the effect, which removes the whole class of two-TV races. */
'use strict';

const NAME = 'ringtv controller';
const FRESH_S = 180;

function codeError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

function parseHueTime(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(String(s || ''));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) : NaN;
}

function byId(a, b) {
  const d = Number(a) - Number(b);
  if (d) return d;
  return a < b ? -1 : a > b ? 1 : 0;
}

function ok(r) {
  return Array.isArray(r) && r.length > 0 && r.every((x) => x && x.success !== undefined && !x.error);
}

function notFound(r) {
  return Array.isArray(r) && r[0] && r[0].error && r[0].error.type === 3;
}

function uidOf(tvId) {
  return 'ringtv-' + String(tvId).replace(/[^A-Za-z0-9-]/g, '').slice(0, 24);
}

/** The claims on the bridge, oldest id first, each with its age in seconds on the bridge clock. */
async function readClaims(api) {
  const both = await Promise.all([api.get('/sensors'), api.get('/config')]);
  const sensors = both[0] || {};
  const now = parseHueTime(both[1] && both[1].UTC);
  if (isNaN(now)) throw codeError('NO_CLOCK', 'the bridge gives no time');
  const list = Object.keys(sensors)
    .filter((id) => sensors[id] && sensors[id].name === NAME)
    .sort(byId)
    .map((id) => {
      const s = sensors[id];
      // `lastupdated` is "none" until the first state write (measured on a real bridge): then the
      // time the claim was made (bridge clock, kept in swversion) gives its age.
      let seen = parseHueTime(s.state && s.state.lastupdated);
      if (isNaN(seen) && /^\d{9,12}$/.test(String(s.swversion))) seen = Number(s.swversion) * 1000;
      return { id: id, uid: s.uniqueid, ageS: isNaN(seen) ? Infinity : Math.floor((now - seen) / 1000) };
    });
  list.nowS = Math.floor(now / 1000);
  return list;
}

/** Deletes a claim only if the sensor with that id is still that claim (ids are reused). */
async function deleteClaim(api, c) {
  let cur;
  try { cur = await api.get('/sensors/' + c.id); } catch (e) { return false; }
  if (notFound(cur)) return true;
  if (!cur || cur.name !== NAME || cur.uniqueid !== c.uid) return true;
  try {
    const r = await api.del('/sensors/' + c.id);
    return ok(r) || notFound(r);
  } catch (e) {
    return false;
  }
}

async function heartbeat(api, id) {
  const r = await api.put('/sensors/' + id + '/state', { status: Math.floor(Date.now() / 1000) % 100000 });
  return ok(r);
}

/** Whether `tvId` is this bridge's controller now. */
async function isController(api, tvId, claims) {
  const list = claims || (await readClaims(api));
  const uid = uidOf(tvId);
  const mine = list.filter((c) => c.uid === uid);
  if (!mine.length) return false;
  const live = list.filter((c) => c.uid === uid || c.ageS < FRESH_S);
  return live.length > 0 && live[0].uid === uid;
}

/**
 * Claims the bridge for `tvId`. Resolves { status: 'mine' } or { status: 'other', ageS } (a fresh
 * claim of another TV, unless `force`). With `noTakeover` (Test on a TV with the feature off) it
 * never touches another TV's claim, fresh or stale: it only claims a bridge nobody holds.
 */
async function claim(api, tvId, opts) {
  opts = opts || {};
  const uid = uidOf(tvId);
  let list = await readClaims(api);
  const others = list.filter((c) => c.uid !== uid);
  const fresh = others.filter((c) => c.ageS < FRESH_S);
  const mine = list.filter((c) => c.uid === uid);
  // Test never deletes or out-ranks another TV's claim, even if this TV has an old one of its own.
  if (opts.noTakeover && others.length) return { status: 'other', ageS: others[0].ageS };
  if (fresh.length && !opts.force) {
    // Ours and another fresh one (made at the same moment): the lower id is the controller.
    if (mine.length && byId(mine[0].id, fresh[0].id) < 0) {
      await heartbeat(api, mine[0].id);
      return { status: 'mine' };
    }
    for (const c of mine) await deleteClaim(api, c);
    return { status: 'other', ageS: fresh[0].ageS };
  }
  for (const c of others) await deleteClaim(api, c); // stale, or taken over on purpose
  for (const c of mine.slice(1)) await deleteClaim(api, c);
  if (mine.length) {
    await heartbeat(api, mine[0].id);
  } else {
    const r = await api.post('/sensors', {
      name: NAME, type: 'CLIPGenericStatus', modelid: 'RingTV', manufacturername: 'RingTV', swversion: String(list.nowS), uniqueid: uid, state: { status: 0 },
    });
    if (!ok(r)) throw codeError('CLAIM_FAILED', 'the bridge did not take the claim');
    await heartbeat(api, String(r[0].success.id));
  }
  list = await readClaims(api);
  if (await isController(api, tvId, list)) return { status: 'mine' };
  const other = list.filter((c) => c.uid !== uid && c.ageS < FRESH_S)[0];
  for (const c of list.filter((x) => x.uid === uid)) await deleteClaim(api, c);
  return { status: 'other', ageS: other ? other.ageS : 0 };
}

/** Lets go of this TV's claim (turning the feature off, Disconnect). */
async function release(api, tvId) {
  const uid = uidOf(tvId);
  const list = await readClaims(api);
  for (const c of list.filter((x) => x.uid === uid)) await deleteClaim(api, c);
  return { status: 'released' };
}

module.exports = { NAME: NAME, FRESH_S: FRESH_S, claim: claim, release: release, isController: isController, readClaims: readClaims, uidOf: uidOf };
