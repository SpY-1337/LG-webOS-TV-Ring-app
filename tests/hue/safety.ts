// The photosensitive-epilepsy safety limits, checked against every command that actually reached
// each light in the fake bridge (whatever sent it: steps, tails, fix rounds, clean-up recovery).
import { colourKey } from './fakeHueApi';
import type { Applied } from './fakeHueApi';

export const BLUE = [0.1578, 0.2248];
const BLUE_KEY = colourKey({ colormode: 'xy', xy: BLUE });

function cmdColour(c: any): string | null {
  if (c.xy) return colourKey({ colormode: 'xy', xy: c.xy });
  if (c.ct !== undefined) return colourKey({ colormode: 'ct', ct: c.ct });
  if (c.hue !== undefined) return colourKey({ colormode: 'hs', hue: c.hue, sat: c.sat });
  return null;
}

/**
 * Problems for one light: no fade under 1 s; at most one brightness swing per 2 s (ups at least
 * 2 s apart, downs too); colour changes only while settled at bri 1 and staying at bri 1; nothing
 * instant while bright; Ring blue or the light's own colour only; never above its own brightness;
 * never switched on.
 */
export function lightProblems(id: string, hist: Applied[], saved: any): string[] {
  const out: string[] = [];
  const own = colourKey(saved);
  let lastUp = -Infinity;
  let lastDown = -Infinity;
  /** Colours a person set on this light (we may still fade its brightness until we notice). */
  const userColours: string[] = [];
  for (const a of hist) {
    if (a.source === 'user') {
      const uc = cmdColour(a.cmd);
      if (uc) userColours.push(uc);
      continue;
    }
    const c = a.cmd;
    const b = a.before;
    const at = `light ${id} @${a.t} ${JSON.stringify(c)}`;
    const tt = c.transitiontime === undefined ? 4 : c.transitiontime;
    if (c.on === true) out.push(`${at}: switches a light on`);
    if (c.bri !== undefined && c.bri > saved.bri) out.push(`${at}: above its own brightness ${saved.bri}`);
    const briChanges = c.bri !== undefined && c.bri !== b.briTarget;
    if (briChanges && tt < 10) out.push(`${at}: brightness change faster than 1 s`);
    if (briChanges && c.bri > b.briTarget) {
      if (a.t - lastUp < 2000) out.push(`${at}: second brightness rise within 2 s`);
      lastUp = a.t;
    }
    if (briChanges && c.bri < b.briTarget) {
      if (a.t - lastDown < 2000) out.push(`${at}: second brightness drop within 2 s`);
      lastDown = a.t;
    }
    const colour = cmdColour(c) || b.colour;
    if (colour !== BLUE_KEY && colour !== own && !(colour === b.colour && userColours.indexOf(colour) >= 0)) out.push(`${at}: colour other than Ring blue or its own`);
    const settledDim = b.briTarget <= 1 && b.fadeEnd <= a.t;
    const after = c.bri === undefined ? b.briTarget : c.bri;
    if (colour !== b.colour && !(settledDim && after <= 1)) out.push(`${at}: colour change while not settled at bri 1`);
    if (tt < 10 && (briChanges || colour !== b.colour)) out.push(`${at}: instant change (nothing may be instant)`);
  }
  return out;
}

/** End state: exactly the saved state, or what the user set; never left Ring blue (unless that is its own colour). */
export function endProblems(id: string, final: any, saved: any, hist: Applied[]): string[] {
  const user = hist.filter((a) => a.source === 'user');
  const out: string[] = [];
  if (user.length) {
    const lastOn = user.map((u) => u.cmd.on).filter((v) => v !== undefined).pop();
    if (lastOn !== undefined && final.on !== lastOn) out.push(`light ${id}: the user's on=${lastOn} was not kept`);
    if (final.on && colourKey(final) === BLUE_KEY && colourKey(saved) !== BLUE_KEY) out.push(`light ${id}: left Ring blue`);
    return out;
  }
  if (final.on !== saved.on || final.bri !== saved.bri || colourKey(final) !== colourKey(saved)) {
    out.push(`light ${id}: ended ${JSON.stringify([final.on, final.bri, colourKey(final)])}, saved ${JSON.stringify([saved.on, saved.bri, colourKey(saved)])}`);
  }
  return out;
}

/** All problems for every light that was on at the start. */
export function allProblems(f: { history: Record<string, Applied[]>; lights: Record<string, any> }, before: Record<string, any>): string[] {
  const out: string[] = [];
  Object.keys(before).forEach((id) => {
    const saved = before[id].state;
    if (!f.history[id]) return;
    out.push(...lightProblems(id, f.history[id], saved));
    if (saved.reachable !== false) out.push(...endProblems(id, f.lights[id].state, saved, f.history[id]));
  });
  return out;
}
