/* Ring for LG TV, the doorbell-lights effect: Philips Hue lights gently breathe Ring blue.
 * Plain CommonJS, ES2017 only (Node 8.12 on webOS 5). See hue.js for the language limits.
 *
 * PHOTOSENSITIVE-EPILEPSY SAFETY (owner requirement). Tests check every command that reaches a
 * light, under refusals, timeouts, lost broadcasts, late or frozen bulb reports, people changing
 * lights, two TVs at once and a TV switched off mid-effect (tests/hue/attack.test.ts):
 *  - nothing is ever instant: every command, brightness or colour, is a 1 s fade (transitiontime 10);
 *  - commands at least 1.1 s apart and 1 s after the bridge answered: at most one swing per 2 s;
 *  - colour changes while a light is at bri 1 (the dims before a colour change go out twice, and
 *    only lights read back dim take the blue); the one exception is a light that was never
 *    confirmed dim and lost every dim, which then gets its own colour back as a smooth 1 s fade;
 *  - Ring blue and each light's own colour only; brightness never above a light's own level;
 *  - only lights that are on take part, and no `on` is ever sent (an off light stays off);
 *  - a light someone changes is left as they set it; a light is never left Ring blue;
 *  - one effect per bridge (a lock on the bridge's clock, live for the lifetime the run declares), and a
 *    safety net on the bridge itself: schedules that put the lights back the same safe way if this
 *    run is cut short, timed (from the light count and the bridge's pace) after the whole run;
 *  - a run never takes the effect's own bri 1 for a light's brightness: right after a run (60 s)
 *    a light read at bri <= 2 takes the state that run saved (kept in memory and on the bridge),
 *    and a run asked for within 10 s of the last one's end waits until then (the bridge catches up);
 *  - the end is checked twice (about 2 s and 8 s after the last command: a bridge may report a
 *    missed broadcast as applied for seconds) and put right light by light, with the net still
 *    armed (it goes only once the lights are read back, or when the check no longer fits before it);
 *  - a room (group) command is a broadcast nobody acknowledges, and the bridge at once reports every
 *    light as having done it (spec item 9). So the dims before each colour change (the blue, and
 *    each light's own colour) also go to every light on its own (acknowledged and retried by the
 *    bulb); the colour only once its own dim has finished and after a fresh read; a light whose own
 *    dim was refused takes no colour change. After the room fade-up each light gets its own too
 *    (none for a light whose own dim or colour was refused). A colour change while bright then needs
 *    a bulb to miss both room dims and its own. Single-light commands go out several at a time (at
 *    most 3 lights under way, commands 100 ms apart, 10 requests a second, reads counted);
 *  - every single-light command that sets a colour or fades a light up goes right after a read of
 *    that light alone (GET /lights/<id>), never held after it (the read reserves the command's place
 *    in the 10 a second; held over 100 ms, the light is left out): one switched off or in a third
 *    colour by a person, or that cannot be read, is left out and left as it is (dim, on the safe
 *    side). A colour also needs that read to show bri <= 2 (and before the room's own colour, a light
 *    read brighter leaves the group): a light a person brightened is never recoloured while bright.
 *    Like every request, no such read starts once it could end after the net's deadline;
 *  - the last read before a room colour command (the blue, the room's own colour) is always taken
 *    after the last change to the group: a light taken out since that read means another read (at
 *    most 3), and no colour (the safe tail) if none can be had or lights keep leaving;
 *  - never fade a light up unless its colour was set while it was at bri 1 (Ring blue or its own):
 *    a light read at bri <= 2 in a third colour (a fade reported half-way, or a night light) sits
 *    the run out, and only the late check puts it back (colour at bri 1, then up);
 *  - a late check reads the lights again about 30 s and 60 s after the last step, once the bridge
 *    has caught up, and puts back light by light any still Ring blue or dim (or dim in a colour
 *    reported half-way). It never delays the answer, a held ding or a cool-down: a new run stops it
 *    at its next command (after that command's fade), and then carries it on;
 *  - every fix (in the run, in the late check, in clean-up) reads the lights before each of its
 *    rounds: a light a person changed meanwhile leaves it, and its colour and its fade-up go only
 *    after a read that succeeded (unreadable: the light stays dim for the next check or the net);
 *  - a read before a command that fails is tried again (twice, about 1 s apart, while that still
 *    fits before the net), so one missed answer never makes the run act blind; the safe tail dims
 *    without a read only while no read in it has succeeded at all.
 * Do not shorten FADE, STEP_MS or MIN_AFTER_ACK_MS, and do not add colours. */
'use strict';

const controller = require('./controller.js');

const BLUE = [0.1578, 0.2248]; // Ring blue #1998d5, clamped to Gamut C
const DIM = 1;
const FADE = 10; // 1 s, in Hue's 100 ms units
const STEP_MS = 1100;
const MIN_AFTER_ACK_MS = 1000;
/** Never more than one brightness swing per this long on a light (each light's own fade-up waits it out). */
const SWING_MS = 2000;
const VERIFY_AFTER_MS = 2100;
/** Clean-up's estimate of one single-light command's slot (its batches are sized from it). */
const LIGHT_GAP_MS = 150;
/**
 * Single-light commands go out several at a time (spec item 9): at most MAX_IN_FLIGHT waiting for
 * an answer, at least MIN_SEND_GAP_MS between sends, at most MAX_PER_S in any second.
 */
const MAX_IN_FLIGHT = 3;
const MIN_SEND_GAP_MS = 100;
const MAX_PER_S = 10;
/** Read a light back this long after the last command, once its 1 s fade has finished. */
const SETTLE_READ_MS = 1050;
/**
 * A read of the lights before a command (or a check) that fails is tried again up to READ_RETRIES
 * more times, READ_RETRY_MS apart, while the wait and another read as long as the failed one still
 * fit before the net's deadline: a bridge that misses one answer must not make the run act blind
 * (a person's change since the last read would be dimmed, or raised).
 */
const READ_RETRIES = 2;
const READ_RETRY_MS = 1000;
/**
 * Before a room colour command, a light taken out of the group since the last read means the
 * lights are read again (another may have changed meanwhile), at most this many times.
 */
const COLOUR_REREADS = 3;
/** Temporary items younger than this (bridge clock) belong to a run that may still be going. */
const RECENT_S = 60;
/** The bridge-side safety net (seconds after it is made): dim, dim again, own colour, up. */
/**
 * The net's timers (s after the run starts, on the bridge's clock): 4 s apart, so a read-back to the
 * second can prove them at least 2 s apart.
 */
const NET_AT_S = [40, 44, 48, 52];
/** Re-makes of a net whose timers read back out of order or under 3 s apart (to the second). */
const NET_REMAKES = 2;
const NET_DELAY_MS = NET_AT_S[0] * 1000;

/**
 * When the net's first timer is due (seconds after it is armed): never before NET_AT_S[0], and late
 * enough that the whole run fits before it with `n` lights and requests taking `rtt` ms. That is:
 * making the net, the visible steps (each at least STEP_MS, or a read plus an answer: 12 room
 * commands, 4 rounds of single-light commands and the 2 reads before a colour), those 4 rounds
 * (the opening dims, the final dims, own colour, fade-up, each to every light, several at a time;
 * before its own colour and its own fade-up each light is read on its own), the ~8 s read, a
 * light-by-light fix of every light (with its 4 reads, one before each of its rounds, and a read of
 * each light before its colour and its fade-up) and its ~8 s re-read, plus the no-command lead. The other timers keep their 4 s spacing
 * after it. (A read tried again after a failure is not sized for: a run that runs out of room keeps
 * its net, which puts the lights back.)
 */
function netDelayS(n, rtt) {
  const step = Math.max(STEP_MS, MIN_AFTER_ACK_MS + 2 * rtt) + 50;
  const round = roundMs(n, rtt);
  const readRound = roundMs(n, rtt, true);
  const ms = 10 * rtt + 19 * step + 2 * round + 2 * readRound + 2 * (LATE_READ_MS + rtt) + readRound + 4 * rtt + DEADLINE_LEAD_MS + 2000;
  return Math.min(NET_MAX_S, Math.max(NET_AT_S[0], Math.ceil(ms / 1000)));
}
/**
 * About how long a round of `n` single-light commands takes with requests of `rtt` ms (batched);
 * `reads`: each light is read right before its command (a colour or a fade-up), two requests each.
 */
function roundMs(n, rtt, reads) {
  const k = reads ? 2 : 1;
  return Math.ceil(n * Math.max(MIN_SEND_GAP_MS, k * 1000 / MAX_PER_S, k * rtt / MAX_IN_FLIGHT) + k * rtt + 100);
}
/** Clean-up's restore steps (dim, dim, own colour, up) are at least this far apart. */
const RESTORE_GAP_MS = 2000;
/**
 * Clean-up sends no light command once its lock is this old. Its lock is never renamed: LOCK_MAX_S
 * is well inside the one-minute liveness, so others see it live for as long as it works.
 */
const LOCK_MAX_S = 40;
/** Room kept before LOCK_MAX_S when sizing a batch of lights to put back. */
const LOCK_MARGIN_MS = 2000;
/** A bulb that fails its restore this many times in a row is given up (reported, then skipped). */
const MAX_RESTORE_TRIES = 3;
/** Two clean-ups that lock together: the lower nonce waits this long for the other to step aside. */
const LOCK_SETTLE_MS = 3000;
/** No light command of ours this close to the net (or after it). */
const DEADLINE_LEAD_MS = 3000;
/** After clean-up has moved lights, this long before the next run may. */
const CLEAN_PAUSE_MS = 2000;
/** Ring blue as a bulb reports it may be its own gamut's nearest point; this close counts as blue. */
const BLUE_TOL = 0.03;
/** A run asked for this soon after the last one ended waits until then, so the bridge catches up. */
const COOLDOWN_MS = 10000;
/** For this long after a run ends, a light read at bri <= 2 takes the state that run saved. */
const REMEMBER_MS = 60000;
/** The last read of the lights, this long after the last command (a bridge may report a broadcast a bulb missed as applied for seconds). */
const LATE_READ_MS = 8000;
/** Light-by-light fix rounds after that read. */
const LATE_FIXES = 2;
/** A read under the net, taken early because the full ~8 s one no longer fits, at least this late. */
const SHORT_READ_MIN_MS = 4000;
/**
 * A run declares, in its temporary group's name, how long it may live: RECENT_S plus n steps of
 * LIFE_STEP_S (the trailing digit n, at most LIFE_MAX_N: 3 min in all, so a corrupted name can never
 * make items immortal). It is sized like its net: the net's first timer plus LIFE_MARGIN_S.
 */
const LIFE_STEP_S = 20;
const LIFE_MAX_N = 6;
const LIFE_MARGIN_S = 20;
/**
 * The late check (spec item 9): the lights are read again this long after a run's last command,
 * once the bridge has caught up with any bulb that missed a room command (seen: 20-40 s).
 */
const LATE_CHECK_MS = [30000, 60000];
/** The net's first timer is never later than this, so it always falls inside the longest lifetime. */
const NET_MAX_S = 160;
/** Request times above this (a timeout) say nothing about the bridge's pace. */
const RTT_CAP_MS = 2000;

const PREFIX = 'ringtv ';
const NAME_RE = /^ringtv (tmp|up|own|owndim|restore|blueup|net|parked|saved)(?: (\d{1,12}))?(?: ([a-z0-9]{4}))?(?: (\d))?$/;

const GAMUTS = {
  A: [[0.704, 0.296], [0.2151, 0.7106], [0.138, 0.08]],
  B: [[0.675, 0.322], [0.409, 0.518], [0.167, 0.04]],
  C: [[0.6915, 0.3083], [0.17, 0.7], [0.1532, 0.0475]],
};

function codeError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

function byId(a, b) {
  const d = Number(a) - Number(b);
  if (d) return d;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** { kind, stamp } for one of our temporary items, else null. Unstamped (older builds): stamp null. */
function parseName(name) {
  const m = NAME_RE.exec(String(name || ''));
  return m ? { kind: m[1], stamp: m[2] === undefined ? null : Number(m[2]), nonce: m[3] || null, n: m[4] === undefined ? 0 : Number(m[4]) } : null;
}

/** How long a run's temporary group with lifetime digit `n` stays live (seconds, capped). */
function lifeS(n) {
  return RECENT_S + Math.min(Math.max(0, Number(n) || 0), LIFE_MAX_N) * LIFE_STEP_S;
}

/** The lifetime digit for a run whose net is first due `netS` seconds in. */
function lifeDigit(netS) {
  return Math.min(LIFE_MAX_N, Math.max(0, Math.ceil((netS + LIFE_MARGIN_S - RECENT_S) / LIFE_STEP_S)));
}

/**
 * Whether one of our items still belongs to a live run (or clean-up): a temporary group until the
 * lifetime its name declares, anything else for RECENT_S, on the bridge's clock.
 */
function isLive(x, nowS) {
  if (!x || x.stamp === null || x.stamp === undefined) return false;
  return Math.abs(nowS - x.stamp) < (x.kind === 'tmp' ? lifeS(x.n) : RECENT_S);
}

/** An item of a run (or a clean-up's lock): not a parked bulb's record, nor a run's saved states. */
function isRunItem(x) {
  return x.kind !== 'parked' && x.kind !== 'saved';
}

/* ---- the bridge's clock ---- */

/** Hue time ('YYYY-MM-DDTHH:MM:SS') as epoch ms, read as UTC; NaN if it is not one. */
function parseHueTime(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(String(s || ''));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) : NaN;
}


/**
 * Maps this device's clock onto the bridge's, from GET /config (UTC and localtime). Two TVs may
 * disagree by minutes; the bridge is the one clock they share. Null if the bridge gives no time.
 */
function bridgeClock(cfg, deps) {
  const utc = parseHueTime(cfg && cfg.UTC);
  if (isNaN(utc)) return null;
  const at = deps.now();
  return {
    utcMs: () => utc + (deps.now() - at),
    utcS: () => Math.floor((utc + (deps.now() - at)) / 1000),
  };
}

/* ---- colour ---- */

function dist(a, b) {
  return Math.sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]));
}

function closestOnSegment(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy);
  t = Math.max(0, Math.min(1, t));
  return [a[0] + t * dx, a[1] + t * dy];
}

function inTriangle(p, t) {
  const s = (a, b, c) => (a[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (a[1] - c[1]);
  const d1 = s(p, t[0], t[1]);
  const d2 = s(p, t[1], t[2]);
  const d3 = s(p, t[2], t[0]);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

function gamutOf(info) {
  const c = info && info.capabilities && info.capabilities.control;
  if (c && Array.isArray(c.colorgamut) && c.colorgamut.length === 3) return c.colorgamut;
  return GAMUTS[c && c.colorgamuttype] || GAMUTS.C;
}

/** Ring blue as this bulb can show it (the nearest point of its colour gamut). */
function blueFor(info) {
  const t = gamutOf(info);
  if (inTriangle(BLUE, t)) return BLUE.slice();
  let best = null;
  for (let i = 0; i < 3; i++) {
    const q = closestOnSegment(BLUE, t[i], t[(i + 1) % 3]);
    if (!best || dist(q, BLUE) < dist(best, BLUE)) best = q;
  }
  return best;
}

function modeOf(s) {
  if (s.colormode === 'ct' && typeof s.ct === 'number') return 'ct';
  if (s.colormode === 'hs' && typeof s.hue === 'number') return 'hs';
  return 'xy';
}

/** Whether a light state shows Ring blue (as its bulb can), whatever its brightness. */
function isBlue(s, info) {
  if (!s || modeOf(s) !== 'xy' || !Array.isArray(s.xy)) return false;
  return dist(s.xy, BLUE) <= BLUE_TOL || dist(s.xy, blueFor(info)) <= BLUE_TOL;
}

/** A light's own colour, by its colour mode only (in ct mode hue/sat are stale and ignored). */
function ownColour(s) {
  const m = modeOf(s);
  if (m === 'ct') return { ct: s.ct };
  if (m === 'hs') return { hue: s.hue, sat: s.sat };
  return { xy: [s.xy[0], s.xy[1]] };
}

/** The light's own colour as a 1 s fade, colour only (never brightness). */
function ownColourCmd(s) {
  const o = ownColour(s);
  o.transitiontime = FADE;
  return o;
}

/** A saved state from a scene's brightness (`b`) and colour (`o`) light states; null if incomplete. */
function savedFrom(b, o) {
  if (!b || typeof b.bri !== 'number' || !o) return null;
  const st = { on: true, bri: b.bri };
  if (o.ct !== undefined) { st.colormode = 'ct'; st.ct = o.ct; } else if (o.hue !== undefined) { st.colormode = 'hs'; st.hue = o.hue; st.sat = o.sat; } else if (Array.isArray(o.xy)) { st.colormode = 'xy'; st.xy = o.xy; } else return null;
  return st;
}

function copyState(s) {
  return JSON.parse(JSON.stringify(s));
}

function near(a, b, tol) {
  return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= tol;
}

function sameColour(saved, now) {
  const m = modeOf(saved);
  if (modeOf(now) !== m) return false;
  if (m === 'ct') return near(saved.ct, now.ct, 2);
  if (m === 'hs') {
    const dh = Math.abs(saved.hue - now.hue);
    return Math.min(dh, 65536 - dh) <= 200 && near(saved.sat, now.sat, 2);
  }
  return Array.isArray(now.xy) && near(saved.xy[0], now.xy[0], 0.002) && near(saved.xy[1], now.xy[1], 0.002);
}

/** Roughly a light's own colour (bulbs round what they report; tight enough to spot a new choice). */
function nearOwn(saved, now) {
  const m = modeOf(saved);
  if (modeOf(now) !== m) return false;
  if (m === 'ct') return near(saved.ct, now.ct, 10);
  if (m === 'hs') {
    const dh = Math.abs(saved.hue - now.hue);
    return Math.min(dh, 65536 - dh) <= 1000 && near(saved.sat, now.sat, 10);
  }
  return Array.isArray(now.xy) && dist(saved.xy, now.xy) <= 0.02;
}

/** Exactly back (on, its own colour, its own brightness). */
function isBack(saved, now) {
  return !!now && now.on && sameColour(saved, now) && near(saved.bri, now.bri, 2);
}

/* ---- which lights, and the plan ---- */

/**
 * The lights that take part: the union of the ticked areas, deduplicated, keeping only lights that
 * are on, reachable and able to show colour. Lights of any Entertainment area that Hue Sync is
 * streaming to are left out, whichever area they were ticked through.
 */
function selectLights(groups, lights, groupIds) {
  groups = groups || {};
  lights = lights || {};
  const streaming = {};
  Object.keys(groups).forEach((gid) => {
    const g = groups[gid];
    if (g && g.type === 'Entertainment' && g.stream && g.stream.active) (g.lights || []).forEach((id) => { streaming[String(id)] = true; });
  });
  const seen = {};
  const all = [];
  (groupIds || []).forEach((gid) => {
    const g = groups[String(gid)];
    if (!g || !Array.isArray(g.lights)) return;
    g.lights.forEach((id) => {
      id = String(id);
      if (!seen[id]) { seen[id] = true; all.push(id); }
    });
  });
  all.sort(byId);
  const out = { ids: [], skipped: { off: [], unreachable: [], noColour: [], streaming: [], missing: [], blue: [] } };
  all.forEach((id) => {
    const s = lights[id] && lights[id].state;
    if (!s) out.skipped.missing.push(id);
    else if (streaming[id]) out.skipped.streaming.push(id);
    else if (s.reachable === false) out.skipped.unreachable.push(id);
    else if (!s.on) out.skipped.off.push(id);
    else if (!Array.isArray(s.xy) || typeof s.bri !== 'number') out.skipped.noColour.push(id);
    // Never adopted as "own": another run's blue, or the person's own blue light.
    else if (isBlue(s, lights[id])) out.skipped.blue.push(id);
    else out.ids.push(id);
  });
  return out;
}

/**
 * The approved v2 sequence for these saved states: two scenes and ten group steps. The look is
 * unchanged from v2 (colour only changes while the lights are almost off), but nothing is
 * instant: the colour switches are 1 s fades at bri 1. No `on` is ever sent.
 *  - `redim`: the dim before a colour change is sent a second time once the first has finished;
 *  - `needsDim: 'exclude'`: only lights read back at bri 1 take the blue (others sit this one out);
 *  - `needsDim: 'unicast'`: every light first gets two dims of its own (a read cannot prove a light
 *    is dim: the bridge reports a room command as done by every light), and the colour change
 *    waits until they have finished;
 *  - `unicastColour`: after the group colour change each light also gets it on its own;
 *  - `unicastUp`: after the group fade-up each light also gets it on its own, unless its own dim
 *    or colour was refused (it may still be blue).
 */
function buildPlan(saved, ids) {
  const scenes = { up: {}, own: {} };
  ids.forEach((id) => {
    const s = saved[id];
    scenes.up[id] = { bri: s.bri, transitiontime: FADE }; // never above its own brightness
    scenes.own[id] = ownColourCmd(s);
  });
  const dim = () => ({ action: { bri: DIM, transitiontime: FADE } });
  const steps = [
    { action: { bri: DIM, transitiontime: FADE }, redim: true },
    { action: { xy: BLUE.slice(), transitiontime: FADE }, needsDim: 'exclude' },
    { scene: 'up' },
    dim(),
    { scene: 'up' },
    dim(),
    { scene: 'up' },
    { action: { bri: DIM, transitiontime: FADE }, redim: true },
    { scene: 'own', needsDim: 'unicast', unicastColour: true },
    { scene: 'up', unicastUp: true },
  ];
  return { scenes: scenes, steps: steps };
}

/**
 * Lights that still carry the effect and must be put back: still Ring blue, or at bri <= 2 in a
 * colour neither blue nor its own (a fade the bulb reported half-way) (`colour`: dim twice, own
 * colour as a 1 s fade, fade up), or still at bri <= 2 in its own colour (`bri`: fade up).
 * Anything else is left alone. Pass only lights nobody has changed.
 */
function fixNeeds(saved, now, ids, info, opts) {
  const out = { colour: [], bri: [] };
  const halfWay = !(opts && opts.halfWay === false);
  ids.forEach((id) => {
    const s = saved[id];
    const n = now[id];
    if (!s || !n || n.reachable === false || !n.on) return;
    const i = info && info[id];
    if (isBlue(n, i) && !isBlue(s, i)) out.colour.push(id);
    // A third colour at bri <= 2: put back (colour at bri 1, then up) only where `halfWay` allows
    // (the late check, once the bridge has caught up); never faded up in that colour.
    else if (n.bri <= 2 && !nearOwn(s, n)) { if (halfWay) out.colour.push(id); }
    else if (n.bri <= 2 && s.bri > 2) out.bri.push(id);
  });
  return out;
}

/**
 * Whether someone changed a light during the effect: switched it off, or chose a third colour
 * (neither Ring blue nor its own) and left it bright. A bridge can report a bulb's state many
 * seconds late (seen on a Hue spot: a mid-fade value for over 10 s), and a late report only ever
 * shows a state the light really had, so it can never look like either of these. A third colour at
 * bri <= 2 is not a person's change: it is a fade the bulb reported half-way (seen on spot 8, at
 * bri 1, xy 0.352,0.181), and the light is put back (its colour changed at bri 1).
 */
function userChanged(now, saved, info) {
  if (!now) return false;
  if (!now.on) return true;
  if (isBlue(now, info) || nearOwn(saved, now)) return false;
  return !(typeof now.bri === 'number' && now.bri <= 2);
}

function createdId(r) {
  if (Array.isArray(r) && r[0] && r[0].success && r[0].success.id !== undefined) return String(r[0].success.id);
  throw codeError('CREATE_FAILED', 'the bridge did not create it');
}

/** A Hue answer with no error in it. */
function ok(r) {
  return Array.isArray(r) && r.length > 0 && r.every((x) => x && x.success !== undefined && !x.error);
}

function statesOf(lights) {
  const out = {};
  Object.keys(lights || {}).forEach((id) => { out[id] = lights[id] && lights[id].state; });
  return out;
}

/** Our temporary items, by table: [{ table, id, name, kind, stamp }]. */
function ourItems(groups, scenes, schedules) {
  const out = [];
  [['groups', groups], ['scenes', scenes], ['schedules', schedules]].forEach((pair) => {
    const table = pair[1] || {};
    Object.keys(table).forEach((id) => {
      const p = table[id] && parseName(table[id].name);
      if (p && (pair[0] !== 'groups' || p.kind === 'tmp')) out.push({ table: pair[0], id: id, name: table[id].name, kind: p.kind, stamp: p.stamp, n: p.n });
    });
  });
  return out;
}

/** Another run's (or clean-up's) fresh temporary group, whatever its id. */
function rivalIn(groups, ownName, nowS) {
  return Object.keys(groups || {}).some((id) => {
    const g = groups[id];
    if (!g || g.name === ownName) return false;
    const p = parseName(g.name);
    return !!p && p.kind === 'tmp' && isLive(p, nowS);
  });
}

/** The nonces of the other fresh temporary groups (null for an old build's, which has none). */
function rivalNonces(groups, ownName, nowS) {
  const out = [];
  Object.keys(groups || {}).forEach((id) => {
    const g = groups[id];
    if (!g || g.name === ownName) return;
    const p = parseName(g.name);
    if (p && p.kind === 'tmp' && isLive(p, nowS)) out.push(p.nonce);
  });
  return out;
}

/** A Hue "not found" (type 3): the item is already gone. */
function notFound(r) {
  return Array.isArray(r) && r[0] && r[0].error && r[0].error.type === 3;
}

/**
 * Deletes /<table>/<id> only if it still carries exactly `name` (ids are reused: another TV's or a
 * person's new item may have it now). Resolves true when it is gone or no longer ours, false if
 * it is still there.
 */
async function deleteOurs(api, table, id, name) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let cur;
    try { cur = await api.get('/' + table + '/' + id); } catch (e) { continue; }
    if (notFound(cur)) return true;
    if (!cur || cur.name !== name) return true;
    try {
      const r = await api.del('/' + table + '/' + id);
      if (ok(r) || notFound(r)) return true;
    } catch (e) {
      /* a timeout may still have deleted it: the next attempt reads it again */
    }
  }
  return false;
}

/** Command pacing shared by steps and fixes: 1.1 s after the last send, 1 s after its answer. */
function pacer(deps, deadline, stepMs) {
  const step = stepMs || STEP_MS;
  const last = { at: -Infinity, ack: -Infinity };
  const t = {
    now: deps.now,
    sleep: deps.sleep,
    sleepUntil: async (when) => { const w = when - deps.now(); if (w > 0) await deps.sleep(w); },
    gate: (earliest) => t.sleepUntil(Math.max(earliest || -Infinity, last.at + step, last.ack + MIN_AFTER_ACK_MS)),
    mark: (at, ack) => { last.at = Math.max(last.at, at); if (ack !== null) last.ack = Math.max(last.ack, ack); },
    lastAt: () => last.at,
    lastAck: () => last.ack,
    /** Throws when a light command would come too close to the bridge's safety net. */
    guard: () => { if (deadline !== undefined && deps.now() > deadline) throw codeError('DEADLINE', 'too close to the safety net'); },
    /** Whether waiting `ms` more still leaves us before that deadline. */
    fits: (ms) => deadline === undefined || deps.now() + ms <= deadline,
  };
  return t;
}

/**
 * Reads the lights ({ id: state }); a failed read is tried again (READ_RETRIES more times,
 * READ_RETRY_MS apart, while the wait and another read as long still fit `t`'s deadline). Null
 * when no read succeeded.
 */
async function readLights(api, t) {
  for (let k = 0; ; k++) {
    const at = t.now();
    try { return statesOf(await api.get('/lights')); } catch (e) { /* tried again below */ }
    if (k >= READ_RETRIES || !t.fits(READ_RETRY_MS + (t.now() - at))) return null;
    await t.sleep(READ_RETRY_MS);
  }
}

/** One light command, paced and guarded; resolves whether the bridge accepted it. */
async function lightCmd(api, t, id, state) {
  t.guard();
  const at = t.now();
  t.mark(at, null);
  let r = null;
  try { r = await api.put('/lights/' + id + '/state', state); } catch (e) { r = null; }
  t.mark(at, t.now());
  return ok(r);
}

/**
 * A round of light commands, one per light, several at a time: at most MAX_IN_FLIGHT lights under
 * way (each with at most one request waiting for an answer), MIN_SEND_GAP_MS between any two
 * requests, at most MAX_PER_S requests in any second (reads counted). Resolves the ids the bridge
 * accepted, in order.
 *  - A command with `check(state)` (one that sets a colour or fades a light up) first reads that
 *    light (GET /lights/<id>), and goes out right after, only if the read succeeded and `check`
 *    passes it; otherwise the light is left out (`left(state or null)` is told) and stays as it is.
 *    The read reserves its command's place in the MAX_PER_S, so the command is never held after the
 *    answer by the cap; one held more than MIN_SEND_GAP_MS all the same is left out. No read starts
 *    once it could end after the net's deadline (as long as the slowest one-light read took).
 *  - `beforeCmd` (clean-up: its lock's age; the late check: a run starting) runs before every
 *    request and may stop the round by throwing; the requests already sent are answered first, then
 *    the round rejects with that error.
 */
async function lightRound(api, t, cmds, beforeCmd) {
  await t.gate();
  const accepted = cmds.map(() => false);
  const inFlight = [];
  /** When each request went out (reads too: at most MAX_PER_S in any second), and the last command. */
  const sends = [];
  let lastCmd = -Infinity;
  let stop = null;
  /**
   * Requests wait here for their turn. A command goes MIN_SEND_GAP_MS after the last command, a
   * read MIN_SEND_GAP_MS after the last request of any kind; so a light's command can follow its own
   * read at once (back to back). The next turn goes to a command whose read has just come back,
   * else to the first asked.
   * A read takes its command's place in the MAX_PER_S together with its own (`pending`, until the
   * command goes or the light is left out): so the cap never holds a command after its read.
   */
  const waiting = [];
  let asked = 0;
  let pumping = false;
  /** Commands whose read has been sent and which have not gone (or been given up) yet. */
  let pending = 0;
  /** Wakes a pump that is waiting for a turn when a request asks, or a place frees (it may go now). */
  let kick = null;
  const wake = () => { if (kick) { const k = kick; kick = null; k(); } };
  const earliest = (w) => {
    // At most MAX_PER_S requests in any second, counting the commands still to follow their reads.
    const room = MAX_PER_S - (pending - (w.reserved ? 1 : 0)) - (w.read ? 2 : 1);
    if (room < 0) return Infinity; // until a reserved command goes (or is given up)
    const capAt = sends.length > room ? sends[sends.length - 1 - room] + 1000 : -Infinity;
    const prev = w.read ? (sends.length ? sends[sends.length - 1] : -Infinity) : lastCmd;
    return Math.max(prev + MIN_SEND_GAP_MS, capAt);
  };
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    while (waiting.length) {
      waiting.sort((a, b) => b.first - a.first || a.n - b.n);
      const at = earliest(waiting[0]);
      // (Asked again once there: a command whose read has come back meanwhile goes first.)
      if (at > t.now()) {
        const woken = new Promise((r) => { kick = r; });
        await (at === Infinity ? woken : Promise.race([t.sleepUntil(at), woken]));
        kick = null;
        continue;
      }
      const w = waiting.shift();
      sends.push(t.now());
      if (!w.read) lastCmd = t.now();
      if (w.read) pending++;
      if (w.reserved) pending--;
      w.go();
    }
    pumping = false;
  };
  const slot = async (read, reserved) => {
    await new Promise((go) => {
      waiting.push({ read: read, reserved: reserved, first: reserved ? 1 : 0, n: asked++, go: go });
      wake();
      pump();
    });
    if (beforeCmd && !stop) await beforeCmd();
  };
  /** A reserved command that will not go after all: its place is free. */
  const giveUp = () => { pending--; wake(); };
  const one = async (k) => {
    const c = cmds[k];
    if (c.check) {
      await slot(true, false);
      // From here this light's command holds a place (`pending`) until it goes or is given up.
      let s = null;
      let answered = 0;
      try {
        if (stop) { giveUp(); return; }
        // A read too is held to the net's deadline, like every command: none starts once it could
        // end after it (as long as the slowest one-light read with this pacer took).
        t.guard();
        if (!t.fits(t.slowRead || 0)) throw codeError('DEADLINE', 'too close to the safety net');
        const startedAt = t.now();
        try {
          const r = await api.get('/lights/' + c.id);
          s = r && r.state && typeof r.state === 'object' ? r.state : null;
        } catch (e) {
          s = null;
        }
        answered = t.now();
        t.slowRead = Math.max(t.slowRead || 0, answered - startedAt);
      } catch (e) {
        giveUp();
        throw e;
      }
      if (stop || !s || !c.check(s)) { giveUp(); if (!stop && c.left) c.left(s); return; }
      await slot(false, true);
      if (stop) return;
      // Its read must still be fresh: held more than MIN_SEND_GAP_MS after the answer (another
      // light's command just went), the light is left out and stays as it is.
      if (t.now() - answered > MIN_SEND_GAP_MS) { if (c.left) c.left(s); return; }
    } else {
      await slot(false, false);
      if (stop) return;
    }
    accepted[k] = await lightCmd(api, t, c.id, c.state);
  };
  for (let j = 0; j < cmds.length && !stop; j++) {
    while (inFlight.length >= MAX_IN_FLIGHT) await Promise.race(inFlight);
    if (stop) break;
    const p = one(j).catch((e) => { if (!stop) stop = e; }).then(() => { inFlight.splice(inFlight.indexOf(p), 1); });
    inFlight.push(p);
  }
  await Promise.all(inFlight.slice());
  if (stop) throw stop;
  return cmds.filter((c, k) => accepted[k]).map((c) => c.id);
}

/** Whether a light shows a colour that is neither Ring blue nor its own. */
function thirdColour(s, saved, info) {
  return !isBlue(s, info) && !nearOwn(saved, s);
}

/**
 * Puts lights that still carry the effect back the safe way, with light commands: those still
 * blue dim (twice, the second once the first has finished), take their own colour as a 1 s fade
 * once a dim was accepted, then fade up; those still at bri 1 fade up.
 *
 * The lights are read again before every round (once the last fade has finished), and a light a
 * person changed meanwhile leaves the fix and is left alone: switched off, bright in a third
 * colour, or (since the fix began) a new third colour at bri <= 2, say their night light. Before
 * the colour and before the fade-up the read must succeed: unreadable, the fix stops there and its
 * lights stay dim (the next check, or the net, takes them). The dims alone may go without a read
 * (they never brighten or recolour anything).
 * `opts`: { info, halfWay (false: a light at bri <= 2 in a third colour is not this fix's, see
 * fixNeeds), onRead(cur) (a read the fix took, for the caller's notes; may throw to stop it) }.
 */
async function safeFix(api, saved, needs, t, beforeCmd, opts) {
  opts = opts || {};
  const info = opts.info || {};
  const halfWay = opts.halfWay !== false;
  const round = (cmds) => lightRound(api, t, cmds, beforeCmd);
  const count = needs.colour.length + needs.bri.length;
  if (!count) return 0;
  const dimCmd = (id) => ({ id: id, state: { bri: DIM, transitiontime: FADE } });
  // A colour or a fade-up goes to a light only right after a read of that light that `ok` passes
  // (one someone changed, or that cannot be read, is left out: its state is noted with onRead).
  const left = {};
  const guard = (id, state, ok) => ({ id: id, state: state, check: ok, left: (s) => { if (s) left[id] = s; } });
  const noteLeft = async () => {
    const got = Object.keys(left);
    if (!got.length || !opts.onRead) return;
    const cur = {};
    got.forEach((id) => { cur[id] = left[id]; delete left[id]; });
    await opts.onRead(cur);
  };
  const upCmd = (id, ok) => guard(id, { bri: saved[id].bri, transitiontime: FADE }, ok);
  /** May this light come up now? On, and not in a third colour (its colour set at bri 1 by us). */
  const upOk = (id) => (s) => s.on && s.reachable !== false && !thirdColour(s, saved[id], info[id]);
  /** The lights, read once the last command's fade has finished (null if unreadable). */
  const read = async () => {
    await t.gate();
    if (beforeCmd) await beforeCmd();
    const cur = await readLights(api, t);
    if (cur && opts.onRead) await opts.onRead(cur);
    return cur;
  };
  /** A third colour each light showed at bri <= 2 when the fix began (a fade reported half-way, put back while it still shows it). */
  const startHalf = {};
  /** Still this fix's: answering, on, and not changed by a person since the fix began. */
  const still = (cur, id) => stillOne(cur[id], id);
  const stillOne = (s, id) => {
    if (!s || !s.on || s.reachable === false || userChanged(s, saved[id], info[id])) return false;
    if (!thirdColour(s, saved[id], info[id])) return true;
    // A third colour at bri <= 2: only the one it showed when the fix began (where halfWay allows).
    return !!startHalf[id] && sameColour(startHalf[id], s);
  };

  // The fresh read decides what each light still needs (a light someone changed is left alone).
  const ids = needs.colour.concat(needs.bri);
  let colour = needs.colour.slice();
  let bri = [];
  const cur0 = await read();
  if (cur0) {
    const mine = ids.filter((id) => cur0[id] && !userChanged(cur0[id], saved[id], info[id]));
    const now = fixNeeds(saved, cur0, mine, info, { halfWay: halfWay });
    colour = now.colour;
    bri = now.bri;
    colour.forEach((id) => { if (thirdColour(cur0[id], saved[id], info[id])) startHalf[id] = cur0[id]; });
  }
  // (Unreadable: the dims still go, never a fade-up.)
  if (!colour.length && !bri.length) return count;
  // (A light still at bri <= 2 in its own colour comes up only if its own read still shows that.)
  const first = await round(colour.map(dimCmd).concat(bri.map((id) => upCmd(id, (s) => s.on && s.reachable !== false && nearOwn(saved[id], s) && s.bri <= 2))));
  await noteLeft();
  if (!colour.length) return count;
  // The second dim: not to a light someone changed since (unreadable: to every one, dims only).
  const cur1 = await read();
  if (cur1) colour = colour.filter((id) => still(cur1, id));
  const second = colour.length ? await round(colour.map(dimCmd)) : [];
  let dimmed = colour.filter((id) => first.indexOf(id) >= 0 || second.indexOf(id) >= 0);
  if (!dimmed.length) return count;
  // The colour, only after a read that shows the light still ours.
  const cur2 = await read();
  if (!cur2) return count;
  // (A colour changes only at bri 1: a light read brighter, say raised by a person, is left out.)
  dimmed = dimmed.filter((id) => still(cur2, id) && cur2[id].bri <= 2);
  const coloured = dimmed.length ? await round(dimmed.map((id) => guard(id, ownColourCmd(saved[id]), (s) => stillOne(s, id) && s.bri <= 2))) : [];
  await noteLeft();
  if (!coloured.length) return count;
  // The fade-up, only after a read that shows no third colour on it (a person's night light, say).
  const cur3 = await read();
  if (!cur3) return count;
  const up = coloured.filter((id) => !!cur3[id] && upOk(id)(cur3[id]));
  if (up.length) await round(up.map((id) => upCmd(id, upOk(id))));
  await noteLeft();
  return count;
}

/**
 * A timer of ours as the bridge has it: { start, dur } in seconds (its start on the bridge's UTC
 * clock, to the second). False when it is missing or not ours; null when the bridge does not say.
 */
async function timerStart(api, id, name) {
  if (!id) return false;
  let s;
  try {
    s = await api.get('/schedules/' + id);
  } catch (e) {
    return null;
  }
  if (!s || s.name !== name) return false;
  const start = parseHueTime(s.starttime);
  const m = /^PT(\d\d):(\d\d):(\d\d)$/.exec(String(s.localtime || ''));
  if (isNaN(start) || !m) return null;
  return { start: start / 1000, dur: (Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3]) };
}

function newNonce() {
  return ('0000' + Math.floor(Math.random() * Math.pow(36, 4)).toString(36)).slice(-4);
}

/** A Hue timer ('PTHH:MM:SS'): it counts from when the bridge gets it, so it can only run late. */
function hueTimer(seconds) {
  const two = (n) => ('0' + n).slice(-2);
  return 'PT' + two(Math.floor(seconds / 3600)) + ':' + two(Math.floor(seconds / 60) % 60) + ':' + two(seconds % 60);
}

/* ---- what the last run saved (so the next one never takes bri 1 for a light's own brightness) ---- */
/*
 * Each remembered light is an entry { state, at }: its own state and when it was really read
 * (deps.now()). It is of use for REMEMBER_MS after that, never longer (carrying it from run to run
 * does not make it younger). On the bridge a run's entries are "ringtv saved <end> <nonce> <n>"
 * scenes, one per age: n tens of seconds (rounded up) between the read and the run's end, so the
 * read time taken back from it is never later than the real one.
 */

/** The "ringtv saved" records of the newest run among our items ([] if none). */
function newestSaved(items) {
  const recs = items.filter((x) => x.kind === 'saved' && x.table === 'scenes' && x.stamp !== null);
  const top = recs.reduce((m, x) => Math.max(m, x.stamp), -Infinity);
  return recs.filter((x) => x.stamp === top);
}

/** Only the entries still under REMEMBER_MS old ({ id: { state, at } }), or null if none. */
function freshEntries(entries, deps) {
  if (!entries) return null;
  const out = {};
  let any = false;
  Object.keys(entries).forEach((id) => {
    const e = entries[id];
    if (e && e.state && typeof e.at === 'number' && deps.now() - e.at < REMEMBER_MS) { out[id] = e; any = true; }
  });
  return any ? out : null;
}

/** The entries a run's "ringtv saved" records hold (still fresh), or null. */
async function readSaved(api, recs, clock, deps) {
  const out = {};
  for (const item of recs) {
    let sc;
    try { sc = await api.get('/scenes/' + item.id); } catch (e) { continue; }
    if (!sc || sc.name !== item.name) continue;
    const p = parseName(item.name);
    // Read at least n tens of seconds before the run's end (bridge clock), in this device's time.
    const at = deps.now() - (clock.utcMs() - (p.stamp - p.n * 10) * 1000);
    const ls = sc.lightstates || {};
    Object.keys(ls).forEach((id) => {
      const st = savedFrom(ls[id], ls[id]);
      if (st && (!out[id] || out[id].at < at)) out[id] = { state: st, at: at };
    });
  }
  return freshEntries(out, deps);
}

/** This service's remembered entries that are still fresh, or null. */
function memoryEntries(deps) {
  return freshEntries(deps.memory && deps.memory.saved, deps);
}

/**
 * Remembers each light's own state ({ id: { state, at } }) at the end of a run (or a clean-up that
 * moved lights): in this service's memory and, with `record`, on the bridge as "ringtv saved"
 * scenes (a restarted service reads them; they never block anything). Older records go. The
 * memory's end time starts the cool-down.
 */
async function remember(api, deps, clock, entries, olds, record) {
  // Disconnect asked for our records to go: nothing is remembered any more (in memory or on the bridge).
  const forgotten = () => !!(deps.forgotten && deps.forgotten());
  if (forgotten()) return;
  const fresh = freshEntries(entries, deps) || {};
  const m = deps.memory;
  if (m) { m.saved = copyState(fresh); m.endAt = deps.now(); }
  if (!record) return;
  const byAge = {};
  Object.keys(fresh).sort(byId).forEach((id) => {
    const n = Math.max(0, Math.ceil((deps.now() - fresh[id].at) / 10000));
    (byAge[n] = byAge[n] || []).push(id);
  });
  const stamp = clock.utcS();
  const nonce = newNonce();
  for (const n of Object.keys(byAge)) {
    const ids = byAge[n];
    const ls = {};
    ids.forEach((id) => { ls[id] = Object.assign({ on: true, bri: fresh[id].state.bri }, ownColour(fresh[id].state)); });
    if (forgotten()) return;
    const name = PREFIX + 'saved ' + stamp + ' ' + nonce + ' ' + n;
    try {
      const id = createdId(await api.post('/scenes', { name: name, type: 'LightScene', lights: ids, lightstates: ls, recycle: true }));
      // Disconnect came while it was being made: it goes again at once.
      if (forgotten()) { await deleteOurs(api, 'scenes', id, name); return; }
    } catch (e) {
      /* memory only */
    }
  }
  for (const x of olds) await deleteOurs(api, 'scenes', x.id, x.name);
  if (m) m.endAt = deps.now();
}

/** Deletes our records that outlive a run: saved states and parked bulbs (Disconnect). */
async function forgetRecords(api) {
  let scenes;
  try { scenes = await api.get('/scenes'); } catch (e) { return { deleted: 0, failed: true }; }
  const recs = ourItems({}, scenes, {}).filter((x) => x.kind === 'saved' || x.kind === 'parked');
  let deleted = 0;
  for (const x of recs) if (await deleteOurs(api, 'scenes', x.id, x.name)) deleted++;
  return { deleted: deleted, failed: deleted < recs.length };
}

/**
 * Runs the effect once on the union of `groupIds`.
 * `api` = { get, put, post, del } under /api/<key>.
 * `deps` = { now, sleep, apiBase, tvId?, claim?, memory? } (now: a monotonic clock in ms):
 *  - apiBase '/api/<key>' (the safety-net schedules call the bridge's own API);
 *  - memory: this service's memory of the last run on this bridge ({ saved: { id: { state, at } },
 *    endAt, lates }, kept by it; `lates`: the late checks still going);
 *  - hold(): holds the service up while a late check waits (resolves a function that lets go);
 *  - forgotten(): true once Disconnect asked for our records to go (stops the late checks too);
 *  - onVisible(result): called once the visible effect is over (the run then goes on checking);
 *  - tvId: only the bridge's controller TV runs (controller.js); `claim`: claim it first (Test with
 *    the feature off), never taking over another TV's claim, fresh or stale.
 * Resolves a summary. Never stacks with another run on the same bridge: then { ignored, reason }.
 */
async function runBreathe(api, groupIds, deps) {
  // Without the service's memory of this bridge (tests, a one-off call), a memory of its own: the
  // late check still runs, it just knows no run before or after this one.
  if (!deps.memory) deps = Object.assign({}, deps, { memory: {} });
  // The late checks of earlier runs stand aside for this one (one putting a light back stops at its
  // next command, after the fade of the one sent), and go on once this run has ended, without this
  // run's lights.
  deps.memory.runSeq = (deps.memory.runSeq || 0) + 1;
  const paused = await pauseLate(deps);
  let r = null;
  try {
    r = await runEffect(api, groupIds, deps);
    const parked = r.parkedFound;
    delete r.parkedFound;
    if (parked && !r.ignored) {
      // Bulbs parked earlier (they did not answer): put back now if they answer again.
      try {
        const c = await cleanStale(api, deps, { parkedOnly: true });
        if (c.stuck && c.stuck.length) r.stuck = (r.stuck || []).concat(c.stuck);
      } catch (e) {
        /* next time */
      }
    }
  } finally {
    const next = r ? r.late : null;
    if (r) delete r.late;
    afterRun(api, deps, paused, next);
  }
  return r;
}

/* ---- the late check (spec item 9) ---- */
/*
 * A room command is a broadcast nobody acknowledges, and the bridge reports it as done by every
 * light at once; a bulb that missed it shows its true state only 20-40 s later. So about 30 s and
 * 60 s after a run's last command the lights are read again, and any light still Ring blue, still
 * at bri <= 2 below its own brightness, or at bri <= 2 in a colour reported half-way, is put back
 * the usual safe way (safeFix: dims, its colour only at bri 1, then up), one light at a time.
 * Lights that are off, or bright in a third colour, are a person's and left alone.
 *
 * Each run's late check lives in this service's memory of the bridge (`memory.lates`) and runs
 * after the run has ended, so it never delays the answer, a held ding or the next cool-down. It
 * holds the service up (an activity, `deps.hold`) while it waits. With a new run on the bridge:
 *  - the new run pauses every late check as it starts; a check putting a light back right then stops
 *    at its next command, and the run waits only for the fade of a command already sent (about
 *    1 s), so it never reads or moves a light mid-fade. A light left part-way (dim) is read again
 *    after the run (the run itself takes it at its saved state, see `prior`);
 *  - when the new run has sent commands, its own saved states win: its lights leave the earlier
 *    checks (which go on, on their own schedule, for their other lights) and get its own check,
 *    ~30 s and ~60 s after its last command;
 *  - when the new run sent nothing, the checks go on as they were;
 *  - while a check waits, a light it still looks after keeps its saved state for a new run (a light
 *    still dim from the last run is never taken at bri 1 as its own, however old the read).
 * A run that kept its items (its net may still fire) is checked only after the net's last timer,
 * and only for its lights that are no longer in its group (the net and clean-up have the rest).
 * Disconnect stops every check. None sends a command while another run or clean-up holds the bridge.
 */

/** The late checks still going on this bridge. */
function lateChecks(deps) {
  const m = deps.memory;
  return m && Array.isArray(m.lates) ? m.lates.filter((L) => !L.stopped) : [];
}

/**
 * Starts the late check for `entries` ({ id: { state, info, at } }), reading about LATE_CHECK_MS
 * after `from` (deps.now() time of the last command); `own`: the run's kept group, if any.
 */
function startLate(api, deps, entries, from, own) {
  const m = deps.memory;
  const L = { entries: entries, from: from, own: own || null, paused: 0, stopped: false, busy: null, wake: null, changed: {}, reads: [], fixed: [] };
  m.lates = (m.lates || []).filter((x) => !x.stopped).concat([L]);
  let hold = null;
  try { hold = deps.hold ? Promise.resolve(deps.hold()).catch(() => null) : null; } catch (e) { hold = null; }
  let released = false;
  L.release = () => {
    if (released) return;
    released = true;
    if (hold) hold.then((done) => { try { if (typeof done === 'function') done(); } catch (e) { /* already gone */ } });
  };
  const seq = m.runSeq || 0;
  lateLoop(api, deps, L).catch(() => {}).then(() => { stopLate(L, m); return expireSaved(api, deps, m, seq); }).catch(() => {});
  return L;
}

/**
 * Once a run's late check is over, and no newer run has started, its "ringtv saved" records go as
 * soon as they are REMEMBER_MS old (the same rule as cleanStale; if they are younger, the service
 * is held up until then). A new run starting meanwhile (or another check still going, or
 * Disconnect) cancels this: that run owns the records. Best effort: a failed delete is left for
 * cleanStale. The in-memory states follow the same lifetime.
 */
async function expireSaved(api, deps, m, seq) {
  const cancelled = () => (m.runSeq || 0) !== seq || lateChecks(deps).length > 0 || !!(deps.forgotten && deps.forgotten());
  if (cancelled()) return;
  let hold = null;
  try { hold = deps.hold ? Promise.resolve(deps.hold()).catch(() => null) : null; } catch (e) { hold = null; }
  try {
    for (let round = 0; round < 3 && !cancelled(); round++) {
      let lists;
      try { lists = await Promise.all([api.get('/config'), api.get('/scenes')]); } catch (e) { return; }
      if (cancelled()) return;
      const clock = bridgeClock(lists[0], deps);
      if (!clock) return;
      const recs = ourItems({}, lists[1], {}).filter((x) => x.kind === 'saved');
      let waitS = 0;
      for (const x of recs) {
        const left = x.stamp === null ? 0 : REMEMBER_MS / 1000 - (clock.utcS() - x.stamp);
        if (left > 0) { waitS = Math.max(waitS, left); continue; }
        if (cancelled()) return;
        await deleteOurs(api, 'scenes', x.id, x.name);
      }
      if (cancelled()) return;
      const fresh = freshEntries(m.saved, deps);
      if (m.saved) m.saved = fresh ? copyState(fresh) : {};
      if (!waitS) return;
      await deps.sleep(Math.min(REMEMBER_MS, waitS * 1000 + 500));
    }
  } finally {
    if (hold) hold.then((done) => { try { if (typeof done === 'function') done(); } catch (e) { /* already gone */ } });
  }
}

function stopLate(L, m) {
  if (!L) return;
  L.stopped = true;
  if (L.wake) { const w = L.wake; L.wake = null; w(); }
  if (L.release) L.release();
  if (m && Array.isArray(m.lates)) m.lates = m.lates.filter((x) => x !== L);
}

/** A run is starting: every late check sends nothing until it has ended (a light under way finishes). */
async function pauseLate(deps) {
  const all = lateChecks(deps);
  all.forEach((L) => { L.paused++; });
  for (const L of all) while (L.busy) await L.busy;
  return all;
}

function resumeLate(L) {
  L.paused = Math.max(0, L.paused - 1);
  if (!L.paused && L.wake) { const w = L.wake; L.wake = null; w(); }
}

/**
 * After a run: `next` ({ ids, entries, from, own }) when it sent commands. Its lights leave the
 * earlier checks (its saved states win) and get a check of their own; the earlier checks resume.
 */
function afterRun(api, deps, paused, next) {
  const m = deps.memory;
  if (deps.forgotten && deps.forgotten()) { paused.forEach((L) => stopLate(L, m)); return; }
  paused.forEach((L) => {
    if (next) next.ids.forEach((id) => { delete L.entries[id]; });
    if (!Object.keys(L.entries).length) stopLate(L, m);
    else resumeLate(L);
  });
  if (next && Object.keys(next.entries).length) startLate(api, deps, next.entries, next.from, next.own);
}

async function lateLoop(api, deps, L) {
  const lt = pacer(deps);
  lt.mark(L.from, L.from);
  const live = () => !L.stopped && !(deps.forgotten && deps.forgotten());
  for (let k = 0; k < LATE_CHECK_MS.length; k++) {
    // Until it is due, and while a run holds the bridge.
    for (;;) {
      if (!live()) return;
      if (L.paused) { await new Promise((r) => { L.wake = r; }); continue; }
      const w = L.from + LATE_CHECK_MS[k] - deps.now();
      if (w <= 0) break;
      await deps.sleep(w);
    }
    let got = null;
    for (let tries = 0; !got; tries++) {
      try {
        got = await Promise.all([api.get('/lights'), api.get('/groups'), api.get('/config')]);
      } catch (e) {
        // Unreadable: tried again (READ_RETRIES more times, READ_RETRY_MS apart); then the next read.
        if (tries >= READ_RETRIES || !live()) break;
        await deps.sleep(READ_RETRY_MS);
      }
    }
    if (!got) continue;
    if (!live()) return;
    if (L.paused) { k--; continue; } // a run started meanwhile: read again once it has ended
    L.reads.push(deps.now());
    const clock = bridgeClock(got[2], deps);
    // Another run, or a clean-up, holds the bridge (its lights are its own): nothing this time. (The
    // last run's own group, kept for its net, holds only lights this check does not take.)
    if (!clock || ourItems(got[1], {}, {}).some((x) => x.name !== L.own && isLive(x, clock.utcS()))) continue;
    const now = statesOf(got[0]);
    // Lights still in the run's kept group are its net's and clean-up's (the one recovery path for
    // kept items); this check takes only the lights that left it.
    const keptIn = {};
    Object.keys(got[1] || {}).forEach((gid) => {
      const g = got[1][gid];
      if (L.own && g && g.name === L.own && Array.isArray(g.lights)) g.lights.forEach((id) => { keptIn[String(id)] = true; });
    });
    const saved = {};
    const info = {};
    const ids = Object.keys(L.entries).sort(byId).filter((id) => {
      if (L.changed[id] || !now[id] || keptIn[id]) return false;
      saved[id] = L.entries[id].state;
      info[id] = L.entries[id].info;
      if (userChanged(now[id], saved[id], info[id])) { L.changed[id] = true; return false; }
      return true;
    });
    const needs = fixNeeds(saved, now, ids, info);
    let interrupted = false;
    for (const id of needs.colour.concat(needs.bri).sort(byId)) {
      if (!live()) return;
      // A run started (or this light left the check for it): the rest once it has ended.
      if (L.paused || !L.entries[id]) { interrupted = true; break; }
      let done = null;
      L.busy = new Promise((r) => { done = r; });
      const before = lt.lastAt();
      try {
        // A run starting (or Disconnect) stops it at the next command (the light may be left dim,
        // never bright in another colour); this light is read again once the run has ended.
        await safeFix(api, saved, { colour: needs.colour.indexOf(id) >= 0 ? [id] : [], bri: needs.bri.indexOf(id) >= 0 ? [id] : [] }, lt, async () => {
          if (!live()) throw codeError('STOPPED', 'disconnected');
          if (L.paused) throw codeError('STOPPED', 'a run is starting');
        }, {
          info: info,
          // A light someone changed during the fix is theirs for good.
          onRead: (cur) => { Object.keys(L.entries).forEach((x) => { if (cur[x] && userChanged(cur[x], L.entries[x].state, L.entries[x].info)) L.changed[x] = true; }); },
        });
        L.fixed.push(id);
      } catch (e) {
        if (L.paused) interrupted = true;
      } finally {
        // Its last fade (if any command went out) has finished before anything else reads or moves it.
        if (lt.lastAt() > before) await lt.sleepUntil(lt.lastAt() + SETTLE_READ_MS);
        L.busy = null;
        done();
      }
      if (interrupted) break;
    }
    if (interrupted) k--; // read again (and the rest) once the run has ended
  }
}

async function runEffect(api, groupIds, deps) {
  const now = deps.now;
  const T0 = now();
  const res = { ran: false, lights: 0, fixes: 0, leftBlue: 0, mismatches: 0, userChanged: [], sitOut: [], redimmed: [], notDim: [], skipped: null, firstCommandMs: null, sends: [], kept: false, remembered: [], lateFixes: 0, halfWay: [] };
  const ignored = (reason) => { res.ignored = true; res.reason = reason; return res; };

  // Asked for right after the last run ended: wait until COOLDOWN_MS have passed, so the bridge has
  // caught up with the bulbs before anything is read. (A ding is never dropped for this.)
  const mem = deps.memory;
  if (mem && typeof mem.endAt === 'number' && mem.endAt + COOLDOWN_MS > now()) await deps.sleep(mem.endAt + COOLDOWN_MS - now());

  if (deps.tvId && deps.claim) {
    try {
      const c = await controller.claim(api, deps.tvId, { noTakeover: true });
      if (c.status !== 'mine') return ignored('not-controller');
    } catch (e) {
      res.error = e.code || 'READ_FAILED';
      return res;
    }
  }
  /** How long a request takes: the small GET /config of the reads below, timed on its own. */
  let rtt = 0;
  const readAll = () => Promise.all([
    (() => { const s0 = now(); return api.get('/config').then((r) => { rtt = now() - s0; return r; }); })(),
    api.get('/groups'), api.get('/lights'),
    api.get('/scenes').catch(() => ({})), api.get('/schedules').catch(() => ({})),
    deps.tvId ? controller.readClaims(api) : Promise.resolve(null),
  ]);
  let read;
  /** When the lights used below were read (a light's own state is as old as that). */
  let readAt = now();
  try {
    read = await readAll();
  } catch (e) {
    res.error = e.code || 'READ_FAILED';
    return res;
  }
  // One controller TV per bridge: any other TV's ding or Test does nothing.
  if (deps.tvId && !(await controller.isController(api, deps.tvId, read[5]))) return ignored('not-controller');
  let clock = bridgeClock(read[0], deps);
  if (!clock) { res.error = 'NO_CLOCK'; return res; }
  let all = ourItems(read[1], read[3], read[4]);
  // What the last run saved: in memory, or (the service restarted since) its records on the bridge,
  // which also say when it ended: then the cool-down counts from that, and everything is read again.
  let prior = memoryEntries(deps);
  const recs = prior ? [] : newestSaved(all);
  if (recs.length && clock.utcS() - recs[0].stamp < REMEMBER_MS / 1000 && recs[0].stamp - clock.utcS() < RECENT_S) {
    const wait = (recs[0].stamp + COOLDOWN_MS / 1000 + 1) * 1000 - clock.utcMs();
    if (wait > 0) {
      await deps.sleep(wait);
      readAt = now();
      try {
        read = await readAll();
      } catch (e) {
        res.error = e.code || 'READ_FAILED';
        return res;
      }
      if (deps.tvId && !(await controller.isController(api, deps.tvId, read[5]))) return ignored('not-controller');
      clock = bridgeClock(read[0], deps);
      if (!clock) { res.error = 'NO_CLOCK'; return res; }
      all = ourItems(read[1], read[3], read[4]);
    }
    prior = await readSaved(api, recs, clock, deps);
  }
  // Another run is going (or a clean-up holds its lock): one effect per bridge.
  if (all.some((x) => isRunItem(x) && isLive(x, clock.utcS()))) return ignored('busy');
  const items = all.filter(isRunItem);
  if (items.length) {
    // A run that ended badly: put its lights back first (never adopt them as "own").
    // The one recovery path: clean-up, under the busy lock. Lights it moved get their time; a
    // recovery it cannot confirm keeps the items, and no new effect starts meanwhile.
    const c = await cleanStale(api, deps, { config: read[0], groups: read[1], scenes: read[3], schedules: read[4] });
    // Whatever it found, this run does not start an effect: its first read of the lights may predate
    // the recovery (another TV's, or this one), and planning from it could adopt bri 1 as "own".
    if (c.stuck && c.stuck.length) res.stuck = c.stuck;
    if (c.live) return ignored('busy');
    if (c.unconfirmed) return ignored('restoring');
    return ignored('restored');
  }

  // Parked bulbs (they did not answer; their own state is kept) sit out until they are back.
  const parkedIds = [];
  const parkedItems = all.filter((x) => x.kind === 'parked');
  if (parkedItems.length) {
    res.parkedFound = true;
    let scs;
    try {
      scs = await Promise.all(parkedItems.map((x) => api.get('/scenes/' + x.id)));
    } catch (e) {
      res.error = e.code || 'READ_FAILED';
      return res;
    }
    scs.forEach((sc, i) => {
      if (!sc || sc.name !== parkedItems[i].name) return;
      const ls = sc.lightstates || {};
      Object.keys(ls).forEach((id) => {
        const st = savedFrom(ls[id], ls[id]);
        const l = read[2][id];
        if (st && l && l.state && !isBack(st, l.state) && !userChanged(l.state, st, l) && parkedIds.indexOf(id) < 0) parkedIds.push(id);
      });
    });
  }
  const sel = selectLights(read[1], read[2], (groupIds || []).map(String));
  sel.skipped.parked = sel.ids.filter((id) => parkedIds.indexOf(id) >= 0);
  sel.ids = sel.ids.filter((id) => parkedIds.indexOf(id) < 0);
  res.skipped = sel.skipped;
  res.lights = sel.ids.length;
  if (!sel.ids.length) return res;
  const info = {};
  sel.ids.forEach((id) => { info[id] = read[2][id]; });
  // Each light's own state, as read; but right after a run (REMEMBER_MS) a light read at bri <= 2
  // in its own colour takes the state that run saved: the bridge may still report the effect's
  // bri 1 (or a previous run's restore still going), which must never become its "own" brightness.
  const saved = {};
  /** When each saved state was really read (a remembered one keeps its own read time). */
  const savedAt = {};
  prior = freshEntries(prior, deps);
  // Lights an earlier run's late check still looks after keep that run's saved state while it does
  // (a light still dim from it must never be taken at bri 1 as its own, however old the read).
  lateChecks(deps).forEach((L) => {
    Object.keys(L.entries).forEach((id) => {
      if (L.changed[id] || (prior && prior[id])) return;
      prior = prior || {};
      prior[id] = { state: L.entries[id].state, at: L.entries[id].at };
    });
  });
  sel.ids.forEach((id) => {
    const s = read[2][id].state;
    const e = prior && prior[id];
    const p = e && e.state;
    // Read at bri <= 2 in its own colour, or in one reported half-way (not a person's change).
    if (p && typeof p.bri === 'number' && p.bri > 2 && s.bri <= 2 && !userChanged(s, p, read[2][id])) {
      saved[id] = Object.assign(copyState(p), { on: true });
      savedAt[id] = e.at;
      res.remembered.push(id);
    } else {
      saved[id] = copyState(s);
      savedAt[id] = readAt;
    }
  });
  const plan = buildPlan(saved, sel.ids);
  const stamp = clock.utcS();
  const stampAt = now();
  const nonce = newNonce();
  // The net's timers start when the bridge gets them (after this), so it fires at netAt or later.
  // Its first timer is late enough for the whole run, checks included (more lights, a slower bridge:
  // later); the others keep their spacing.
  const netS = netDelayS(sel.ids.length, Math.min(rtt, RTT_CAP_MS));
  // The run declares how long it may live (its group's trailing digit): every other run and
  // clean-up leaves its items alone until then, so a long run is never taken for a dead one.
  const life = lifeDigit(netS);
  res.lifeS = lifeS(life);
  const names = {
    tmp: PREFIX + 'tmp ' + stamp + ' ' + nonce + (life ? ' ' + life : ''),
    up: PREFIX + 'up ' + stamp + ' ' + nonce,
    own: PREFIX + 'own ' + stamp + ' ' + nonce,
    net: (k) => PREFIX + 'net ' + stamp + ' ' + nonce + ' ' + k,
  };
  const netAtS = NET_AT_S.map((x) => x - NET_AT_S[0] + netS);
  const netAt = now() + netS * 1000;
  res.netDelayS = netS;
  const deadlineAt = netAt - DEADLINE_LEAD_MS;
  const t = pacer(deps, deadlineAt);
  let active = sel.ids.slice();
  const sitOut = res.sitOut;
  let groupId = null;
  const sceneIds = {};
  const netIds = [];
  let firstAt = null;
  let lastIndex = -1;

  async function readStates() {
    try { return statesOf(await api.get('/lights')); } catch (e) { return null; }
  }

  /**
   * Our temporary group must still be ours, and no other run's (or clean-up's) fresh temporary
   * group may exist. Ids are reused, so no id order is trusted: any rival means back off. Of two
   * runs at least one sees the other's group, so at most one goes ahead (or, rarely, neither).
   */
  async function groupCheck(groups) {
    if (!groups) {
      try { groups = await api.get('/groups'); } catch (e) { return 'unreadable'; }
    }
    if (!groups || !groups[groupId] || groups[groupId].name !== names.tmp) return 'taken';
    return rivalIn(groups, names.tmp, clock.utcS()) ? 'rival' : 'ours';
  }

  let removed = false;
  let lateOk = false;
  /** The lights were read all back about 8 s after the last command already (no late check needed). */
  let lateDone = false;
  /** The verify read every light back as its own (only then may the net's tail go before its dims). */
  let backConfirmed = false;
  /**
   * Removes our items, the group last: it carries the run's declared lifetime, so while any item of
   * this run is left, every other run and clean-up still sees the run as live and touches nothing.
   * The net goes first: with the lights read back as theirs, its dims before its colour and up (a
   * removal cut short leaves only a tail that changes nothing); otherwise its up and own colour
   * before its dims (a removal cut short leaves only dims: never a colour change on a bright light,
   * and the scenes still there let a later clean-up put the lights back). Then the scenes; then the
   * group. An item that will not go: the
   * group goes at once instead (that disarms what is left of the net, which targets it), and the
   * rest is left for a later clean-up. If the group will not go either, everything is kept.
   */
  async function removeAll() {
    if (removed) return true;
    let disarmed = false;
    const disarm = async () => {
      if (!disarmed && groupId !== null && !(await deleteOurs(api, 'groups', groupId, names.tmp))) return false;
      disarmed = true;
      return true;
    };
    const keep = () => { res.kept = true; return false; };
    const order = [];
    for (let k = 0; k < netIds.length; k++) order.push(k);
    if (!backConfirmed) order.reverse();
    for (const k of order) {
      if (!netIds[k]) continue;
      if (await deleteOurs(api, 'schedules', netIds[k], names.net(k))) netIds[k] = null;
      else if (!(await disarm())) return keep();
    }
    for (const key of ['up', 'own']) {
      if (!sceneIds[key]) continue;
      if (await deleteOurs(api, 'scenes', sceneIds[key], names[key])) sceneIds[key] = null;
      else if (!(await disarm())) return keep();
    }
    if (!(await disarm())) return keep();
    removed = true;
    res.kept = false;
    return true;
  }

  /**
   * Our temporary group, and the scene about to be recalled, must still carry exactly our names
   * right before any write to them (ids are reused). Otherwise: GROUP_TAKEN, and nothing is written.
   */
  async function assertOurs(sceneKey) {
    let got;
    try {
      got = await Promise.all([api.get('/groups/' + groupId)].concat(sceneKey ? [api.get('/scenes/' + sceneIds[sceneKey])] : []));
    } catch (e) {
      throw codeError('READ_FAILED', 'could not check the temporary group');
    }
    if (!got[0] || got[0].name !== names.tmp) throw codeError('GROUP_TAKEN', 'the temporary group is not ours');
    if (sceneKey && (!got[1] || got[1].name !== names[sceneKey])) throw codeError('GROUP_TAKEN', 'the scene is not ours');
  }

  /** Takes lights out of the temporary group (and so out of its scenes and its safety net). */
  async function exclude(ids) {
    ids = ids.filter((id) => active.indexOf(id) >= 0);
    if (!ids.length) return;
    excluded++;
    const rest = active.filter((id) => ids.indexOf(id) < 0);
    // With none left no further group command is sent and the net is removed at the end.
    if (rest.length) {
      await assertOurs(null);
      const r = await api.put('/groups/' + groupId, { lights: rest });
      if (!ok(r)) throw codeError('STEP_FAILED', 'could not change the temporary group');
    }
    active = rest;
  }

  function noteChanged(cur, ids) {
    const changed = ids.filter((id) => res.userChanged.indexOf(id) < 0 && userChanged(cur[id], saved[id], info[id]));
    changed.forEach((id) => res.userChanged.push(id));
    return changed;
  }

  let asserted = false;
  async function sendGroup(body, sceneKey) {
    t.guard();
    // Checked together with the lights read just before (check), or here when there was none.
    if (!asserted) await assertOurs(sceneKey || null);
    asserted = false;
    t.guard();
    const at = now();
    if (firstAt === null) { firstAt = at; res.firstCommandMs = at - T0; }
    res.sends.push(at - T0);
    t.mark(at, null);
    let r;
    try {
      r = await api.put('/groups/' + groupId + '/action', body);
    } finally {
      t.mark(at, now());
    }
    if (!ok(r)) throw codeError('STEP_FAILED', 'the bridge refused a step');
  }

  /**
   * Before a command, once the previous fade has finished: lights someone switched off or
   * recoloured leave the effect as set; before a colour change, lights not read back at bri 1
   * are dealt with as the step says. Returns false when no light is left.
   */
  async function check(step, beforeColour, sceneKey) {
    await t.sleepUntil(t.lastAt() + SETTLE_READ_MS);
    // The lights and the exact names of what the next command writes to, read together.
    const cur = await readNamed(sceneKey || null);
    lastReadOk = !!cur;
    if (inTail) {
      // The safe tail reads first when it can; it dims without a read only while no read in it has
      // succeeded at all (once one has, an unreadable bridge stops it: the lights stay dim, and the
      // verify or the net takes them).
      if (cur) tailReadOk = true;
      else if (tailReadOk) throw codeError('READ_FAILED', 'could not read the lights in the safe tail');
    }
    if (cur) await leaveOut(cur, active);
    if (!beforeColour || !active.length) return active.length > 0;
    const dimCmd = (id) => ({ id: id, state: { bri: DIM, transitiontime: FADE } });
    // Every light also gets a dim of its own (acknowledged and retried by the bulb), not only those
    // read back bright: the bridge reports a room command as done by every light, heard or not.
    // A light whose own dim the bridge refused takes no colour change at all (it leaves the group).
    if (cur) active.filter((id) => !(cur[id] && cur[id].bri <= 2)).forEach((id) => { if (res.redimmed.indexOf(id) < 0) res.redimmed.push(id); });
    const ids = active.slice();
    const dimmed = await lightRound(api, t, ids.map(dimCmd));
    const refused = ids.filter((id) => dimmed.indexOf(id) < 0);
    refused.forEach((id) => { noUp[id] = true; if (res.notDim.indexOf(id) < 0) res.notDim.push(id); });
    await exclude(refused);
    // The colour (Ring blue, or the room's own or each light's own) only once every light's own dim
    // has finished, and never to a light someone changed meanwhile: read again (with the scene's
    // exact name) right before it. Unreadable: no colour change now (a light may have been changed
    // since our dims); the run goes the safe way from here (dims again and a read before any
    // colour; or the net).
    await t.gate();
    await t.sleepUntil(t.lastAt() + SETTLE_READ_MS);
    /** Lights not read dim leave the group (see below); `first`: the lights refused their own dim too. */
    const brightOut = async (cur, first) => {
      const notDim = active.filter((id) => !(cur[id] && cur[id].bri <= 2));
      if (step.needsDim === 'exclude') {
        // Before the blue: a light refused its own dim, or not read back dim, sits this one out and
        // never turns blue. It gets its brightness back (after the blue has gone) only if it reads
        // in its own colour (never faded up in any other colour).
        await exclude(notDim);
        const out = first.concat(notDim);
        out.forEach((id) => { if (sitOut.indexOf(id) < 0) sitOut.push(id); });
        // (Even one read at its own brightness: the read may be stale, and our own dim may have landed.)
        out.filter((id) => cur[id] && cur[id].on && nearOwn(saved[id], cur[id])).forEach((id) => { if (backAfter.indexOf(id) < 0) backAfter.push(id); });
      } else {
        // Before the own colour: a light read brighter than bri 2 (a person raised only its
        // brightness, or our dims did not land) leaves the group and takes no colour change at all,
        // nor a fade-up of its own; the checks put it back the safe way.
        notDim.forEach((id) => { noUp[id] = true; if (res.notDim.indexOf(id) < 0) res.notDim.push(id); });
        await exclude(notDim);
      }
    };
    const now2 = await recheck(sceneKey || null);
    if (!now2) throw codeError('READ_FAILED', 'could not read the lights before the colour change');
    await brightOut(now2, refused);
    // The last read before a room colour command is always taken after the last change to the group
    // (taking a light out takes two requests, time in which a person may change another light): a
    // light left the group since the read, so read again (it may take more out), at most
    // COLOUR_REREADS times. No such read, or still lights leaving: no colour now (the safe tail).
    for (let k = 0; excluded !== readMark && active.length; k++) {
      if (k >= COLOUR_REREADS) throw codeError('READ_FAILED', 'lights still leaving the group before the colour change');
      const again = await recheck(sceneKey || null);
      if (!again) throw codeError('READ_FAILED', 'could not read the lights again before the colour change');
      await brightOut(again, []);
    }
    return active.length > 0;
  }

  /** The last read before a command succeeded (a colour change is sent only after one that did). */
  let lastReadOk = true;
  /** The run is in its safe tail; and a read in it has succeeded. */
  let inTail = false;
  let tailReadOk = false;
  /**
   * The lights and the exact names of what the next command writes to, read together. A read that
   * fails (either) is tried again, READ_RETRIES more times about READ_RETRY_MS apart, while the wait
   * and another read as long still fit before the net's deadline. Resolves the lights (null if no
   * read of them succeeded); throws as assertOurs does when the names cannot be confirmed.
   */
  async function readNamed(sceneKey) {
    for (let k = 0; ; k++) {
      const at = now();
      const both = await Promise.all([readStates(), assertOurs(sceneKey).then(() => null, (e) => e)]);
      if (both[1] && both[1].code !== 'READ_FAILED') throw both[1];
      if (both[0] && !both[1]) { asserted = true; return both[0]; }
      if (k >= READ_RETRIES || !t.fits(READ_RETRY_MS + (now() - at))) {
        if (both[1]) throw both[1];
        asserted = true;
        return null;
      }
      await deps.sleep(READ_RETRY_MS);
    }
  }
  /**
   * Reads the lights (and the exact names the next command writes to); lights someone changed, or
   * reported half-way, leave. Resolves the read (null if it failed).
   */
  async function recheck(sceneKey) {
    const cur = await readNamed(sceneKey);
    // (Any light taken out of the group from here on is "since the last read".)
    readMark = excluded;
    lastReadOk = !!cur;
    if (inTail && cur) tailReadOk = true;
    if (cur) await leaveOut(cur, active);
    return cur;
  }

  /**
   * Lights read at bri <= 2 in a colour neither Ring blue nor their own (a fade reported half-way,
   * or a person's dim night light): never faded up in that colour during the run. They sit the run
   * out (they leave the group), are not taken for a person's change, and only the late check, once
   * the bridge has caught up, puts them back the safe way (colour at bri 1, then up).
   */
  function halfWayIn(cur, ids) {
    return ids.filter((id) => {
      const n = cur[id];
      return !!n && n.on && n.reachable !== false && typeof n.bri === 'number' && n.bri <= 2 && !isBlue(n, info[id]) && !nearOwn(saved[id], n) && res.userChanged.indexOf(id) < 0;
    });
  }
  /** Lights someone changed, and lights read half-way, leave the run (see halfWayIn). */
  async function leaveOut(cur, ids) {
    const changed = noteChanged(cur, ids);
    const half = halfWayIn(cur, ids);
    half.forEach((id) => { if (res.halfWay.indexOf(id) < 0) res.halfWay.push(id); });
    await exclude(changed.concat(half));
  }

  /** Lights whose own dim or own colour the bridge refused: no fade-up of their own. */
  const noUp = {};
  /** How many times lights were taken out of the group, and how many times when the last read was taken. */
  let excluded = 0;
  let readMark = 0;
  /** Lights that sat the blue out, read in their own colour: faded back up once the blue has gone. */
  const backAfter = [];
  /**
   * A colour or fade-up command for one light, sent only after a read of that light (right before
   * it) that `ok` passes. A light left out gets no fade-up of its own; the next read of all the
   * lights (the next step's, or the verify's) takes a light a person changed out of the group.
   */
  function guarded(id, state, ok) {
    return { id: id, state: state, check: ok, left: () => { noUp[id] = true; } };
  }

  async function sendStep(i, tail) {
    const step = plan.steps[i];
    if (firstAt !== null) {
      await t.gate(tail ? null : firstAt + i * STEP_MS);
      if (!(await check(step, !!step.needsDim, step.action ? null : step.scene))) return false;
      // Never a fade-up without a fresh read (a light someone set to another colour since would be
      // raised in it): unreadable (tried again first, see readNamed), the run goes the safe way
      // (dims, a read before any colour or rise; or the net).
      if (step.scene === 'up' && !lastReadOk) throw codeError('READ_FAILED', 'could not read the lights before a fade-up');
    }
    lastIndex = i; // counts as sent even if the answer never comes: it may have been applied
    // A scene recall carries its own 1 s fade too.
    await sendGroup(step.action ? step.action : { scene: sceneIds[step.scene], transitiontime: FADE }, step.action ? null : step.scene);
    if (backAfter.length) {
      // The lights that sat the blue out (out of the group) and read in their own colour get their
      // brightness back, each read again right before its fade-up (only while it still shows its own
      // colour). After the blue, so that nothing comes between the blue's read and the blue.
      const back = backAfter.splice(0, backAfter.length);
      await lightRound(api, t, back.map((id) => guarded(id, { bri: saved[id].bri, transitiontime: FADE }, (s) => s.on && s.reachable !== false && nearOwn(saved[id], s))));
    }
    if (step.redim) {
      // The dim before a colour change goes out a second time once the first has finished.
      await t.gate();
      if (!(await check(step, false))) return false;
      await sendGroup(step.action);
    }
    if (step.unicastColour) {
      // Each light also gets its own colour on its own (still at bri 1), so a lost broadcast
      // cannot leave it blue; a light someone has just changed is left out.
      await t.gate();
      if (!(await check(step, false))) return true;
      const ids = active.slice();
      // Unreadable: no colour change (a light may have been changed since); and so no fade-up of
      // its own either (one that missed the room's colour may still be blue).
      // Each light is read again right before its own colour (its own dim has long finished): one
      // someone switched off, set to a third colour or brightened meanwhile (above bri 2), or that
      // cannot be read, is left out. A colour changes only at bri 1.
      const done = lastReadOk ? await lightRound(api, t, ids.map((id) => guarded(id, ownColourCmd(saved[id]), (s) => s.on && s.reachable !== false && s.bri <= 2 && !thirdColour(s, saved[id], info[id])))) : [];
      ids.forEach((id) => { if (done.indexOf(id) < 0) noUp[id] = true; });
    }
    if (step.unicastUp) {
      // Each light also gets the fade-up on its own (a bulb that missed the room's is not left at
      // bri 1). Not a light whose own dim or colour was refused: it may still be blue, and is never
      // faded up so; the checks put it back. At least SWING_MS after the room's fade-up: a light
      // that heard it (and was then dimmed by someone) never rises twice within 2 s. Read right
      // before them (a light someone changed meanwhile, or read half-way, leaves); never a fade-up
      // without that read.
      await t.gate(t.lastAt() + SWING_MS);
      if (!(await check(step, false)) || !lastReadOk) return true;
      const ids = active.filter((id) => !noUp[id]);
      // And each light is read again right before its own fade-up (never raised in a third colour).
      if (ids.length) await lightRound(api, t, ids.map((id) => guarded(id, { bri: saved[id].bri, transitiontime: FADE }, (s) => s.on && s.reachable !== false && !thirdColour(s, saved[id], info[id]))));
    }
    return true;
  }

  const mine = () => sel.ids.filter((id) => res.userChanged.indexOf(id) < 0);

  /**
   * After the net is gone: reads the lights about LATE_READ_MS after the last command and puts any
   * light still carrying the effect back light by light (up to LATE_FIXES rounds, each read back
   * the same way). Lights someone changed are left alone.
   */
  /** The net-free check's own pacer, once it has run (its commands count as the run's last). */
  let checkPacer = null;
  /** A read taken during a fix after the net has gone: lights someone changed, and lights read half-way, are noted. */
  function noteRead(cur) {
    noteChanged(cur, sel.ids);
    halfWayIn(cur, sel.ids).forEach((id) => { if (res.halfWay.indexOf(id) < 0) res.halfWay.push(id); });
  }
  async function lateCheck() {
    const lt = pacer(deps);
    checkPacer = lt;
    lt.mark(t.lastAt(), t.lastAck());
    for (let fixes = 0; ;) {
      await lt.sleepUntil(lt.lastAt() + LATE_READ_MS);
      const after = await readLights(api, lt);
      if (!after) return;
      noteChanged(after, sel.ids);
      halfWayIn(after, sel.ids).forEach((id) => { if (res.halfWay.indexOf(id) < 0) res.halfWay.push(id); });
      // A light read half-way is the late check's (once the bridge has caught up), not this one's.
      const needs = fixNeeds(saved, after, mine(), info, { halfWay: false });
      if (!needs.colour.length && !needs.bri.length) {
        const reachable = mine().filter((id) => res.halfWay.indexOf(id) < 0 && after[id] && after[id].reachable !== false);
        res.leftBlue = 0;
        res.mismatches = reachable.filter((id) => !isBack(saved[id], after[id])).length;
        return;
      }
      res.leftBlue = needs.colour.length;
      res.mismatches = needs.colour.length + needs.bri.length;
      if (fixes >= LATE_FIXES) return;
      fixes++;
      res.lateFixes += await safeFix(api, saved, needs, lt, null, { info: info, halfWay: false, onRead: noteRead });
    }
  }

  try {
    // Set-up: nothing has changed on any light yet.
    try {
      groupId = createdId(await api.post('/groups', { name: names.tmp, type: 'LightGroup', lights: active }));
      const made = await Promise.all([
        api.get('/groups').catch(() => null),
        api.post('/scenes', { name: names.up, type: 'GroupScene', group: groupId, recycle: true, lightstates: plan.scenes.up }).then(createdId, () => null).catch(() => null),
        api.post('/scenes', { name: names.own, type: 'GroupScene', group: groupId, recycle: true, lightstates: plan.scenes.own }).then(createdId, () => null).catch(() => null),
      ]);
      if (made[1]) sceneIds.up = made[1];
      if (made[2]) sceneIds.own = made[2];
      if (!made[0]) throw codeError('READ_FAILED', 'could not read the groups');
      const g1 = await groupCheck(made[0]);
      if (g1 === 'taken') throw codeError('GROUP_TAKEN', 'the temporary group is not ours');
      if (g1 === 'rival') {
        await removeAll();
        return ignored('busy');
      }
      if (!sceneIds.up || !sceneIds.own) throw codeError('CREATE_FAILED', 'could not make the temporary scenes');
      // The safety net on the bridge itself: if this run is cut short (the TV switched off), the
      // bridge dims (twice), restores colour at bri 1 and fades up on its own, all 1 s fades.
      // Timers count from when the bridge gets them, so they can only run late. They are made
      // last-first (up, own colour, dim, dim): a net cut short while being made never holds a
      // dim without what follows it.
      const net = [
        { bri: DIM, transitiontime: FADE }, { bri: DIM, transitiontime: FADE },
        { scene: sceneIds.own, transitiontime: FADE }, { scene: sceneIds.up, transitiontime: FADE },
      ];
      // The last one (up) is made first, as a timer counted from when the bridge gets it, so it runs
      // NET_AT_S[3] + 1 s or more after netAt was set. It is read back (its start on the bridge's
      // clock, to the second, plus its duration), and each of the others aims at its own second
      // before it: 4, 8 and 12 s earlier, so all four run in order, at least 3 s apart to the second
      // (at least 2 s), the first at netAt or later. Each is read back as soon as it is made; one that
      // does not land on its second or the next (its request reached the bridge late, or early) is
      // taken down and made again, allowing for the difference seen. If it still does not fit, the
      // whole net goes and the run's own restore stands alone. A bridge that does not report a start
      // leaves the timers as counted from when each request was sent (late, never early).
      let anchor = null; // { start, dur, sentAt } of the last timer
      let shiftS = 0;
      for (let k = net.length - 1; k >= 0 && !res.netSkewed; k--) {
        const target = anchor ? anchor.start + anchor.dur - (netAtS[net.length - 1] - netAtS[k]) : null;
        for (let attempt = 0; ; attempt++) {
          const sentAt = now();
          let dur;
          if (!anchor) dur = netAtS[k] + 1;
          else if (anchor.unknown) dur = netAtS[k] + 1 - Math.floor((sentAt - anchor.sentAt) / 1000);
          else dur = target - (anchor.start + Math.floor((sentAt - anchor.sentAt) / 1000) + shiftS);
          dur = Math.max(1, dur);
          netIds[k] = (createdId(await api.post('/schedules', {
            name: names.net(k),
            description: 'Ring doorbell lights: puts the lights back',
            command: { address: (deps.apiBase || '') + '/groups/' + groupId + '/action', method: 'PUT', body: net[k] },
            localtime: hueTimer(dur),
            autodelete: true,
          })));
          const back = await timerStart(api, netIds[k], names.net(k));
          if (back === null) {
            res.netUnverified = true;
            if (!anchor) anchor = { unknown: true, sentAt: sentAt };
            break;
          }
          if (back && !anchor) { anchor = { start: back.start, dur: back.dur, sentAt: sentAt }; break; }
          if (back && anchor.unknown) break;
          if (back && back.start + back.dur >= target && back.start + back.dur <= target + 1) break;
          if (back) shiftS += back.start + back.dur - target - (back.start + back.dur > target + 1 ? 1 : 0);
          if (!(await deleteOurs(api, 'schedules', netIds[k], names.net(k)))) throw codeError('NET_FAILED', 'could not remove a misplaced safety-net timer');
          netIds[k] = null;
          if (attempt >= NET_REMAKES) {
            res.netSkewed = true;
            for (let j = k + 1; j < net.length; j++) {
              if (netIds[j] && !(await deleteOurs(api, 'schedules', netIds[j], names.net(j)))) throw codeError('NET_FAILED', 'could not remove the safety net');
              netIds[j] = null;
            }
            break;
          }
        }
      }
    } catch (e) {
      res.error = e.code || 'ERROR';
      await removeAll();
      return res;
    }

    res.ran = true;
    let deadline = false;
    try {
      // Someone may have changed a light while this run was setting up; and the group must
      // still be ours right before the first light command.
      // All read together, right before the first command (the lights as late as possible); an
      // unreadable light read is tried again (READ_RETRIES more times, READ_RETRY_MS apart).
      let pre;
      for (let k = 0; ; k++) {
        const at = now();
        pre = await Promise.all([groupCheck(null), readStates(), assertOurs(null).then(() => null, (e) => e)]);
        if (pre[1] || pre[0] !== 'ours' || pre[2] || k >= READ_RETRIES || !t.fits(READ_RETRY_MS + (now() - at))) break;
        await deps.sleep(READ_RETRY_MS);
      }
      const g2 = pre[0];
      if (g2 === 'rival') { res.ran = false; res.ignored = true; res.reason = 'busy'; throw codeError('BUSY', 'another run started'); }
      if (g2 !== 'ours') throw codeError('GROUP_TAKEN', 'the temporary group is not ours');
      if (pre[2]) throw pre[2];
      asserted = true;
      const cur0 = pre[1];
      if (cur0) await leaveOut(cur0, active);
      for (let i = 0; i < plan.steps.length; i++) {
        if (!active.length) break;
        if (!(await sendStep(i, false))) break;
      }
    } catch (e) {
      res.error = e.code || 'ERROR';
      deadline = res.error === 'DEADLINE';
      // Bring the lights back the safe way from wherever they are: dim (twice), own colour as a
      // 1 s fade once read back dim, then fade up. A refused step stops the tail.
      if (!deadline && lastIndex >= 0 && lastIndex < 9 && active.length) {
        inTail = true;
        try {
          for (const i of [7, 8, 9]) { if (!(await sendStep(i, true))) break; }
        } catch (e2) {
          res.tailError = e2.code || 'ERROR';
          if (res.tailError === 'DEADLINE') deadline = true;
        }
      }
    }

    // The visible effect is over (its last group step is sent): the app may have its answer now,
    // while this run goes on checking (a ding from here on is held for after it, never stacked).
    if (deps.onVisible && lastIndex >= 0) {
      try { deps.onVisible(copyState(res)); } catch (e) { /* the answer is the caller's business */ }
    }

    // Verify, and put back any light that still carries the effect (up to two fix rounds), all while
    // the net is armed. Lights someone changed are left alone. A bridge may report late (or report a
    // broadcast a bulb missed as applied), so no single early read is the last word:
    //  - the first read is about 2 s after the last command; whatever it shows, the lights are read
    //    again about 8 s after the last command, and only what is still wrong then is fixed (if that
    //    read still fits before the net; otherwise what the first read shows is fixed at once);
    //  - after a fix, the lights are read again about 8 s after it;
    //  - an 8 s read that no longer fits before the net: the net goes, and the same check finishes
    //    light by light without it (lateCheck below).
    let confirmed = lastIndex < 0 && res.error !== undefined; // nothing was sent: nothing to put back
    let outOfTime = false;
    if (!deadline && !confirmed) {
      try {
        // Room for a light-by-light fix of every light after a read (a request each, several at a time).
        const room = () => roundMs(active.length, Math.min(rtt, RTT_CAP_MS), true) + 500;
        const fits = () => t.lastAt() + LATE_READ_MS + room() <= deadlineAt;
        let wait = VERIFY_AFTER_MS;
        let short = false;
        for (let fixes = 0; ;) {
          let at = t.lastAt() + wait;
          short = false;
          if (wait === LATE_READ_MS && !fits()) {
            // The full ~8 s read no longer fits under the net: read as late as still leaves room for
            // a fix (if that is late enough to mean something). It is never the last word: a clean
            // one still gets the full ~8 s read after the net has gone.
            at = deadlineAt - room();
            if (at < t.lastAt() + SHORT_READ_MIN_MS) { outOfTime = true; break; }
            short = true;
            res.shortRead = true;
          }
          await t.sleepUntil(at);
          const after = await readLights(api, t);
          if (!after) {
            // Unreadable (tried again): the ~2 s read gives way to the ~8 s one when that still fits
            // under the net; otherwise the net stays (it puts the lights back the safe way).
            if (wait === VERIFY_AFTER_MS && fits()) { wait = LATE_READ_MS; continue; }
            break;
          }
          await leaveOut(after, sel.ids);
          const needs = fixNeeds(saved, after, mine(), info, { halfWay: false });
          if (!needs.colour.length && !needs.bri.length) {
            const reachable = mine().filter((id) => res.halfWay.indexOf(id) < 0 && after[id] && after[id].reachable !== false);
            confirmed = reachable.every((id) => isBack(saved[id], after[id]));
            res.leftBlue = 0;
            res.mismatches = reachable.filter((id) => !isBack(saved[id], after[id])).length;
            if (wait === LATE_READ_MS) {
              lateDone = confirmed && !short;
              if (short) outOfTime = true; // the full ~8 s read comes once the net has gone
              break;
            }
            wait = LATE_READ_MS;
            continue;
          }
          confirmed = false; // a later read found leftovers
          res.leftBlue = needs.colour.length;
          res.mismatches = needs.colour.length + needs.bri.length;
          if (wait === VERIFY_AFTER_MS && fits()) { wait = LATE_READ_MS; continue; } // look again before fixing
          if (fixes >= 2) break;
          // Lights someone changed during the fix (or read half-way) also leave the group: the net
          // never touches them.
          const n = await safeFix(api, saved, needs, t, null, { info: info, halfWay: false, onRead: (cur) => leaveOut(cur, sel.ids) });
          res.fixes += n;
          fixes++;
          wait = LATE_READ_MS;
        }
      } catch (e) {
        // A fix cut off by the net's deadline (say after its dims, before the colour) keeps the
        // net: it puts the lights back the safe way, whatever the TV does next.
        res.fixError = e.code || 'ERROR';
      }
    }
    // Keep everything (the safety net fires, the next start recovers) unless the lights are
    // confirmed back, or no light is left under the net's care, or the last read no longer fits
    // before the net (the check then finishes without it). A group that is no longer ours keeps
    // nothing: our net (which targets its id) must go now.
    const taken = res.error === 'GROUP_TAKEN' || res.tailError === 'GROUP_TAKEN' || res.fixError === 'GROUP_TAKEN';
    backConfirmed = confirmed;
    res.kept = !confirmed && !outOfTime && active.length > 0 && !taken;
    // Kept: the items (and so "busy") last for the run's declared lifetime; the net is done by then.
    if (res.kept) res.busyUntil = stampAt + lifeS(life) * 1000 + 1000;
    // Even when our group (and so the net) is gone from under us, the lights still get the
    // light-by-light check (backstop): never nothing.
    lateOk = !res.ignored;
  } finally {
    if (!res.kept) await removeAll();
    // Removed only after the net was due: some of it may have fired (a dim, say) while the removal
    // stalled, so the light-by-light check runs whatever the last read said.
    if (removed && lastIndex >= 0 && now() >= netAt) { lateDone = false; res.removedLate = true; }
    res.totalMs = now() - T0;
  }

  // The check's fallback, once the net is gone, when its ~8 s read did not fit before the net: about
  // 8 s after the last command the lights are read again, and any light still carrying the effect is
  // put back light by light (the same safe way: 1 s fades; colour only once dim), then read again
  // about 8 s after that fix.
  if (lateOk && removed && lastIndex >= 0 && !lateDone) {
    res.checkedWithoutNet = true;
    try {
      await lateCheck();
    } catch (e) {
      res.lateError = e.code || 'ERROR';
    }
  }
  if (lastIndex >= 0 && !res.ignored) {
    // What each light's own state is, for a run that follows soon (see `saved` above). Lights someone
    // changed are theirs; the last run's states for lights this one left out are kept (still fresh).
    // Each keeps the time it was really read, so carrying it does not make it younger.
    const entries = {};
    if (prior) Object.keys(prior).forEach((id) => { if (!saved[id] && res.userChanged.indexOf(id) < 0) entries[id] = prior[id]; });
    mine().forEach((id) => { entries[id] = { state: saved[id], at: savedAt[id] }; });
    // While the items are kept, they hold the states (clean-up reads them); otherwise a record does.
    await remember(api, deps, clock, entries, all.filter((x) => x.kind === 'saved'), removed);
    // The late check (runBreathe takes this off the result): this run's lights, read again about 30 s
    // and 60 s after its last command. With its items kept, the net may still fire: then the late
    // check counts from the net's last timer instead, so it never acts while the net does (it then
    // catches what the net's own room commands missed, and the lights the run took out of the group,
    // which the net does not reach).
    const lateEntries = {};
    mine().forEach((id) => { lateEntries[id] = { state: saved[id], info: info[id], at: savedAt[id] }; });
    let lateFrom = Math.max(t.lastAt(), checkPacer ? checkPacer.lastAt() : -Infinity);
    if (res.kept) lateFrom = Math.max(lateFrom, netAt + (netAtS[netAtS.length - 1] - netAtS[0]) * 1000 + 2000);
    res.late = { ids: sel.ids.slice(), entries: lateEntries, from: lateFrom, own: res.kept ? names.tmp : null };
  }
  res.totalMs = now() - T0;
  return res;
}

/**
 * The one recovery path, for runs that ended badly (temporary items past their run's declared
 * lifetime on the bridge's clock, or unstamped ones from older builds). Does nothing while any run
 * is live.
 *  - Before it touches any light it takes the run-level busy lock: a fresh temporary group of its
 *    own (bridge-clock stamp, never renamed, removed at the end); runs and other clean-ups see it
 *    as live, and it backs off from any rival. It sends no light command once the lock is
 *    LOCK_MAX_S old: the lights are put back a few at a time, as many as fit.
 *  - Every dead run's safety-net schedules go first (name-checked; a run whose net will not go is not
 *    touched; a net that was pending means a 2 s wait and a new read); then lights still Ring blue or at bri 1 are put back the safe way (dim,
 *    dim, own colour, up: 1 s fades, at least 2 s apart), using the colours and brightness the
 *    run's scenes saved; then it reads them back.
 *  - The rest of a run's items go once its lights are confirmed back; otherwise they stay for the
 *    next start. A bulb that fails its restore MAX_RESTORE_TRIES times in a row (or is off the
 *    network) is "parked": its own state is kept in a "ringtv parked" scene, which never blocks a
 *    ding, and it is put back as soon as it answers again (named once in `stuck` for Settings).
 * Every delete and write checks the item's exact name first. `pre.parkedOnly`: only the parked
 * bulbs (after an effect). Resolves { deleted, touched, live, unconfirmed, stuck }.
 */
async function cleanStale(api, deps, pre) {
  pre = pre || {};
  const out = { deleted: 0, touched: false, live: false, unconfirmed: false, stuck: [] };
  let lists;
  try {
    lists = await Promise.all([
      pre.config ? pre.config : api.get('/config'),
      pre.groups ? pre.groups : api.get('/groups'),
      pre.scenes ? pre.scenes : api.get('/scenes'),
      pre.schedules ? pre.schedules : api.get('/schedules').catch(() => ({})),
    ]);
  } catch (e) {
    return out;
  }
  const clock = bridgeClock(lists[0], deps);
  if (!clock) return out;
  const all = ourItems(lists[1], lists[2], lists[3]);
  // A parked record (or a run's saved states) is not a run: it is never live and never blocks.
  if (all.some((x) => isRunItem(x) && isLive(x, clock.utcS()))) { out.live = true; return out; }
  const savedRecs = all.filter((x) => x.kind === 'saved');
  if (!pre.parkedOnly) {
    // Saved states older than REMEMBER_MS are of no more use.
    for (const x of savedRecs) {
      if (x.stamp === null || clock.utcS() - x.stamp >= REMEMBER_MS / 1000) await deleteOurs(api, 'scenes', x.id, x.name);
    }
  }
  const items = pre.parkedOnly ? all.filter((x) => x.kind === 'parked') : all.filter((x) => x.kind !== 'saved');
  if (!items.length) return out;

  // The dead runs, each with its items (stamp + nonce; unstamped ones of older builds together);
  // each parked record on its own.
  const runs = {};
  items.forEach((x) => {
    // A run's items share its nonce (and its stamp); older builds' items (no nonce) go by stamp.
    const pn = parseName(x.name);
    const key = x.kind === 'parked' ? 'parked ' + x.table + x.id : pn.nonce ? 'nonce ' + pn.nonce : x.name.split(' ').slice(2, 4).join(' ');
    (runs[key] = runs[key] || { items: [], parked: x.kind === 'parked' }).items.push(x);
  });
  const plans = Object.keys(runs).map((k) => runs[k]);
  /** What a run still has to put back, from a read of the lights. */
  const replan = (run, lights) => {
    const cur = statesOf(lights);
    run.ids = Object.keys(run.saved).filter((id) => cur[id] && cur[id].reachable !== false && !userChanged(cur[id], run.saved[id], run.info[id]));
    run.needs = fixNeeds(run.saved, cur, run.ids, run.info);
  };
  let lightsNow = null;
  for (const run of plans) {
    try {
      if (run.parked) {
        const p = run.items[0];
        const sc = await api.get('/scenes/' + p.id);
        if (!sc || sc.name !== p.name) { run.leave = true; continue; } // not ours (any more): left alone
        if (!lightsNow) lightsNow = await api.get('/lights');
        const ls = sc.lightstates || {};
        run.saved = {};
        run.info = {};
        Object.keys(ls).forEach((id) => {
          const st = savedFrom(ls[id], ls[id]);
          if (st) { run.saved[id] = st; run.info[id] = lightsNow[id] || null; }
        });
        replan(run, lightsNow);
        continue;
      }
      const up = run.items.filter((x) => x.table === 'scenes' && x.kind === 'up')[0];
      const own = run.items.filter((x) => x.table === 'scenes' && (x.kind === 'own' || x.kind === 'owndim'))[0];
      if (!up || !own) continue;
      const sc = await Promise.all([api.get('/scenes/' + up.id), api.get('/scenes/' + own.id)]);
      if (!sc[0] || sc[0].name !== up.name || !sc[1] || sc[1].name !== own.name) continue;
      if (!lightsNow) lightsNow = await api.get('/lights');
      const ups = sc[0].lightstates || {};
      const owns = sc[1].lightstates || {};
      run.saved = {};
      run.info = {};
      Object.keys(owns).forEach((id) => {
        if (!lightsNow[id]) return;
        const st = savedFrom(ups[id], owns[id]);
        if (st) { run.saved[id] = st; run.info[id] = lightsNow[id]; }
      });
      replan(run, lightsNow);
    } catch (e) {
      run.unconfirmed = true; // cannot read: cannot tell; keep it for later
    }
  }
  // Every dead run's safety net goes first, whatever its lights look like now (name-checked; a run
  // whose net will not go is not touched at all). One that was still pending may have fired since
  // we read the lights (even just before it went): let any such command finish (at least 2 s), then
  // plan every run again from a new read.
  let netWasPending = false;
  for (const run of plans) {
    const nets = run.items.filter((i) => i.table === 'schedules');
    if (run.leave || !nets.length) continue;
    let gone = true;
    for (const x of nets) if (!(await deleteOurs(api, 'schedules', x.id, x.name))) gone = false;
    if (!gone) { run.unconfirmed = true; run.needs = null; continue; }
    run.items = run.items.filter((i) => i.table !== 'schedules');
    netWasPending = true;
  }
  if (netWasPending) {
    await deps.sleep(VERIFY_AFTER_MS);
    try {
      lightsNow = await api.get('/lights');
      plans.forEach((r) => { if (r.saved && r.needs) replan(r, lightsNow); });
    } catch (e) {
      plans.forEach((r) => { if (r.saved) { r.unconfirmed = true; r.needs = null; } });
    }
  }
  const work = plans.filter((r) => !r.leave && !r.unconfirmed && r.needs && (r.needs.colour.length || r.needs.bri.length));

  // Light commands go through here: the slowest answer sizes how many lights fit under the lock.
  let slowestMs = 0;
  const timed = Object.assign({}, api, {
    put: (p, b) => {
      const s = deps.now();
      const done = () => { slowestMs = Math.max(slowestMs, deps.now() - s); };
      return api.put(p, b).then((r) => { done(); return r; }, (e) => { done(); throw e; });
    },
  });

  let lock = null;
  /** Milliseconds left for light commands under the lock. */
  const lockLeft = () => (lock ? LOCK_MAX_S * 1000 - (deps.now() - lock.at) : 0);
  /**
   * Before every light command: none once the lock is LOCK_MAX_S old (items kept for next time).
   * The lock is never renamed (a lost answer to a rename could stop a restore half-way); it simply
   * expires, and LOCK_MAX_S keeps every command well inside its one-minute liveness.
   */
  async function refreshLock() {
    if (lock && lockLeft() <= 0) throw codeError('LOCK_TIME', 'the lock is 40 s old');
  }
  /**
   * About how long putting `ids` back takes: its rounds (dims and ups together, dims again, colour,
   * up), each at least RESTORE_GAP_MS and its single-light commands several at a time, each after a
   * read of the lights (safeFix; a read taken about as long as the slowest command). Only sizes
   * the batches: no light command goes out once the lock is LOCK_MAX_S old, whatever this says.
   */
  const estimate = (needs, ids) => {
    const c = ids.filter((id) => needs.colour.indexOf(id) >= 0).length;
    const b = ids.length - c;
    const read = slowestMs + LIGHT_GAP_MS;
    const round = (k, reads) => Math.max(RESTORE_GAP_MS, roundMs(k, slowestMs + LIGHT_GAP_MS, reads)) + read;
    // Dims and ups (each up after its own read), dims again, colour and up (each after its read).
    return round(b + c, b > 0) + (c ? round(c) + 2 * round(c, true) : 0);
  };

  /** A parked record for bulbs that do not answer: their own state, kept until they do. */
  async function park(run, ids) {
    const ls = {};
    ids.forEach((id) => { ls[id] = Object.assign({ on: true, bri: run.saved[id].bri }, ownColour(run.saved[id])); });
    const name = PREFIX + 'parked ' + clock.utcS() + ' ' + newNonce();
    try {
      return !!createdId(await api.post('/scenes', { name: name, type: 'LightScene', lights: ids, lightstates: ls, recycle: false }));
    } catch (e) {
      return false;
    }
  }
  /** Nothing left to put back on a light, by its (last) reported state: back, or changed by someone. */
  const settled = (run, n, id) => {
    if (!n || userChanged(n, run.saved[id], run.info[id])) return true;
    const need = fixNeeds({ x: run.saved[id] }, { x: Object.assign({}, n, { reachable: true }) }, ['x'], { x: run.info[id] });
    return !need.colour.length && !need.bri.length;
  };
  /** Settled and answering (a light gone from the bridge counts as settled; one off the network not). */
  const resolved = (run, cur, id) => !cur[id] || (cur[id].reachable !== false && settled(run, cur[id], id));

  try {
    if (work.length) {
      // The busy lock first: a fresh temporary group of our own; any rival means back off.
      const stamp = clock.utcS();
      const nonce = newNonce();
      const name = PREFIX + 'tmp ' + stamp + ' ' + nonce;
      const lightsOfWork = [];
      work.forEach((r) => r.needs.colour.concat(r.needs.bri).forEach((id) => { if (lightsOfWork.indexOf(id) < 0) lightsOfWork.push(id); }));
      const at = deps.now();
      const lid = createdId(await api.post('/groups', { name: name, type: 'LightGroup', lights: lightsOfWork }));
      slowestMs = deps.now() - at;
      lock = { id: lid, name: name, stamp: stamp, nonce: nonce, at: at };
      const g = await api.get('/groups');
      if (!g || !g[lid] || g[lid].name !== name) { out.live = true; return out; }
      // Clean-ups that lock together would all back off and leave the lights as the dead run left
      // them. A higher nonce steps aside; the lowest waits for that, then checks again (twice at
      // most) and goes on only once a read shows no rival at all (so two writers stay impossible).
      let rivals = rivalNonces(g, name, clock.utcS());
      for (let tries = 0; rivals.length; tries++) {
        if (tries >= 2 || rivals.some((n) => !(n && nonce < n))) { out.live = true; return out; }
        await deps.sleep(LOCK_SETTLE_MS);
        const g2 = await api.get('/groups');
        if (!g2 || !g2[lid] || g2[lid].name !== name) { out.live = true; return out; }
        rivals = rivalNonces(g2, name, clock.utcS());
      }
    }
    const t = pacer(deps, undefined, RESTORE_GAP_MS);
    for (const run of work) {
      await refreshLock();
      // A few lights at a time (each the whole safe way), as many as fit before the lock is 40 s old.
      const ids = run.needs.colour.concat(run.needs.bri);
      for (let i = 0; i < ids.length;) {
        let k = 0;
        while (i + k < ids.length && estimate(run.needs, ids.slice(i, i + k + 1)) <= lockLeft() - LOCK_MARGIN_MS) k++;
        if (!k) throw codeError('LOCK_TIME', 'no time left under the lock');
        const part = ids.slice(i, i + k);
        out.touched = true;
        await safeFix(timed, run.saved, { colour: run.needs.colour.filter((id) => part.indexOf(id) >= 0), bri: run.needs.bri.filter((id) => part.indexOf(id) >= 0) }, t, refreshLock, { info: run.info });
        i += k;
      }
      await t.sleepUntil(t.lastAt() + VERIFY_AFTER_MS);
      let cur = null;
      const curAt = deps.now();
      try { cur = statesOf(await api.get('/lights')); } catch (e) { cur = null; }
      if (!cur) { run.unconfirmed = true; continue; }
      // Read back as restored: their own state, really read now (for a run that follows soon).
      run.back = {};
      Object.keys(run.saved).forEach((id) => {
        const n = cur[id];
        if (n && n.reachable !== false && !userChanged(n, run.saved[id], run.info[id]) && settled(run, n, id)) run.back[id] = { state: run.saved[id], at: curAt };
      });
      const notBack = Object.keys(run.saved).filter((id) => cur[id] && cur[id].reachable !== false && !resolved(run, cur, id));
      if (run.parked) {
        // Parked bulbs that still do not answer stay parked: no "restoring", no count, no new name.
        run.done = Object.keys(run.saved).every((id) => resolved(run, cur, id));
        continue;
      }
      if (!notBack.length) continue;
      const up = run.items.filter((x) => x.table === 'scenes' && x.kind === 'up')[0];
      const tries = (parseName(up.name).n || 0) + 1;
      if (tries >= MAX_RESTORE_TRIES) {
        // Given up: these bulbs do not answer. Their own state is parked (put back as soon as they
        // answer, never blocking a ding); they are named once for Settings.
        if (await park(run, notBack)) {
          run.parkedIds = notBack;
          notBack.forEach((id) => out.stuck.push({ id: id, name: String((lightsNow[id] && lightsNow[id].name) || id) }));
        } else {
          run.unconfirmed = true;
        }
        continue;
      }
      run.unconfirmed = true;
      // Count the failed try on the bridge (the dead run's "up" scene), so it survives restarts.
      const name = up.name.replace(/ \d$/, '') + ' ' + tries;
      try {
        const sc = await api.get('/scenes/' + up.id);
        if (sc && sc.name === up.name && ok(await api.put('/scenes/' + up.id, { name: name }))) up.name = name;
      } catch (e) {
        /* counted next time */
      }
    }
    // The rest of each finished run goes (schedules, scenes, then its group), name-checked. Its
    // bulbs that are off the network and not back are parked first (their own state is kept).
    const order = { schedules: 0, scenes: 1, groups: 2 };
    for (const run of plans) {
      if (run.leave) continue;
      if (run.unconfirmed) { out.unconfirmed = true; continue; }
      if (run.parked) {
        if (run.done === undefined) {
          // Not worked on (nothing it could do now): gone once every bulb is resolved.
          const cur = lightsNow ? statesOf(lightsNow) : null;
          run.done = !!cur && Object.keys(run.saved || {}).every((id) => resolved(run, cur, id));
        }
        if (!run.done) continue;
      } else if (run.saved && lightsNow) {
        const cur = statesOf(lightsNow);
        const off = Object.keys(run.saved).filter((id) => (run.parkedIds || []).indexOf(id) < 0 && cur[id] && cur[id].reachable === false && !settled(run, cur[id], id));
        if (off.length && !(await park(run, off))) { out.unconfirmed = true; continue; }
      }
      const its = run.items.slice().sort((a, b) => order[a.table] - order[b.table]);
      for (let k = 0; k < its.length; k++) {
        if (k) await deps.sleep(LIGHT_GAP_MS);
        if (await deleteOurs(api, its[k].table, its[k].id, its[k].name)) out.deleted++;
      }
    }
  } catch (e) {
    // The bridge stopped answering, or the lock ran out: try again next time. Parked records never
    // make a ding wait.
    if (work.some((r) => !r.parked)) out.unconfirmed = true;
  } finally {
    if (lock) await deleteOurs(api, 'groups', lock.id, lock.name);
  }
  // Give the lights it moved time to finish before any run that follows.
  if (out.touched) {
    await deps.sleep(CLEAN_PAUSE_MS);
    // A run soon after must not take a light still on its way back (bri 1) for its own state. What
    // the last run saved (still fresh) is kept with it.
    let base = memoryEntries(deps);
    if (!base) base = await readSaved(api, newestSaved(savedRecs), clock, deps);
    const entries = Object.assign({}, base || {});
    work.forEach((r) => { Object.keys(r.back || {}).forEach((id) => { entries[id] = r.back[id]; }); });
    try {
      await remember(api, deps, clock, entries, savedRecs, true);
    } catch (e) {
      /* memory only */
    }
  }
  return out;
}

/** Wraps `fn` so a call while one is still running is ignored ({ ignored: true }), never stacked. */
function singleFlight(fn) {
  let busy = false;
  return function () {
    if (busy) return Promise.resolve({ ignored: true });
    busy = true;
    let p;
    try { p = Promise.resolve(fn.apply(null, arguments)); } catch (e) { p = Promise.reject(e); }
    return p.then((v) => { busy = false; return v; }, (e) => { busy = false; throw e; });
  };
}

module.exports = {
  BLUE: BLUE,
  DIM: DIM,
  FADE: FADE,
  STEP_MS: STEP_MS,
  MIN_AFTER_ACK_MS: MIN_AFTER_ACK_MS,
  RECENT_S: RECENT_S,
  NET_DELAY_MS: NET_DELAY_MS,
  NET_AT_S: NET_AT_S,
  selectLights: selectLights,
  buildPlan: buildPlan,
  fixNeeds: fixNeeds,
  isBlue: isBlue,
  blueFor: blueFor,
  parseName: parseName,
  lifeS: lifeS,
  netDelayS: netDelayS,
  parseHueTime: parseHueTime,
  runBreathe: runBreathe,
  cleanStale: cleanStale,
  forgetRecords: forgetRecords,
  singleFlight: singleFlight,
};
