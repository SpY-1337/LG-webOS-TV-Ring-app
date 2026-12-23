import { useEffect, useRef, useState } from 'preact/hooks';
import { doorbellLights, errorCode, MOVED_CODES, RECONNECT_CODES } from '../hue/doorbellLights';
import type { DoorbellLights } from '../hue/doorbellLights';
import type { HueArea, HueBridge } from '../hue/hueClient';
import { clearHue, loadHue, loadLastFail, loadStuck, onHueChange, saveHue } from '../hue/hueSettings';
import type { HueSettings as Stored } from '../hue/hueSettings';
import { Button } from '../ui/Button';
import { Cascade } from '../ui/Cascade';
import { HueMark } from '../ui/HueMark';
import { TextField } from '../ui/TextField';
import { useRouter } from '../ui/router';
import { Option } from './Settings';

export const HUE_TITLE = 'Doorbell lights';
export const HUE_SUBTITLE = 'Works with Philips Hue';
export const HUE_TEXT =
  "When someone rings your doorbell, your Philips Hue lights gently breathe blue, so you can see someone is at the door even if you don't hear the chime. Helpful if you're hard of hearing, wearing headphones or have the TV turned up.";
export const HUE_SAFE = "The effect is slow and smooth and never flashes, so it's suitable for people who are sensitive to flashing lights.";
export const HUE_OPEN = 'Works while the Ring app is open.';
export const HUE_TRADEMARK = 'Philips Hue is a trademark of Signify. This app is not made by or connected to Signify.';

export const MSG_FINDING = 'Looking for your Hue Bridge…';
export const MSG_MANUAL = 'Could not find a Hue Bridge. Enter its IP address.';
export const MSG_PRESS = 'Press the button on your Hue Bridge';
export const MSG_TIMEOUT = 'The button was not pressed in time.';
export const MSG_FAILED = 'Could not connect to the Hue Bridge.';
export const MSG_CONNECTED = 'Connected to your Hue Bridge.';
export const MSG_LOADING = 'Loading your rooms…';
export const MSG_UNREACHABLE = 'Could not reach your Hue Bridge.';
export const MSG_NO_AREAS = 'No rooms found on your Hue Bridge.';
export const MSG_NONE_ON = 'None of the ticked lights are on.';
export const MSG_WATCHING = "Also when I'm watching that doorbell";
export const MSG_WATCHING_HINT = 'Pulse the lights even if that doorbell is already on screen.';
export const MSG_RESTORING = 'Lights are being restored.';
export const MSG_OTHER_TV = 'Doorbell lights are set up on another TV.';
export const MSG_BUSY = 'The lights are busy with another doorbell. Try again in a minute.';
export const MSG_TEST_FAILED = 'The test did not run. Check your Hue Bridge and try again.';
export const MSG_DISCONNECT = 'Disconnect from your Hue Bridge?';
/** The bridge no longer accepts this TV (UNAUTHORISED) or has a new certificate (PIN_MISMATCH): Disconnect, then Connect. */
export const MSG_RECONNECT = 'Connect to your Hue Bridge again.';
export const MSG_DING_FAILED = "The lights didn't respond to the last doorbell.";
export const MSG_TICK_ONE = 'Tick at least one room below.';
/** A bulb the service gave up restoring. */
export const msgStuck = (name: string) => `${name} isn't responding. Doorbell lights will skip it.`;

/** How long the user has to press the bridge's link button. */
export const PAIR_SECONDS = 30;
/** Failed polls in a row that pairing tries again within its window (a lost answer while the user walks to the bridge). */
export const PAIR_TOLERATED_FAILS = 3;
const POLL_MS = 1000;

type Flow =
  | { kind: 'idle' }
  | { kind: 'finding' }
  | { kind: 'manual' }
  | { kind: 'pressing'; ip: string; id?: string }
  | { kind: 'timeout'; ip: string; id?: string }
  | { kind: 'failed' };

/** Settings → Doorbell lights: connect a Hue Bridge, choose areas, switch on or off, Test, Disconnect. */
export function HueSettings(props: { active: boolean; lights?: DoorbellLights; logo?: string | null }) {
  const lights = props.lights || doorbellLights();
  const api = lights.api;
  const router = useRouter();
  const [stored, setStored] = useState<Stored>(loadHue);
  const [flow, setFlow] = useState<Flow>({ kind: 'idle' });
  const [count, setCount] = useState(PAIR_SECONDS);
  const [ip, setIp] = useState('');
  const [areas, setAreas] = useState<HueArea[] | null>(null);
  /** Why the rooms could not be loaded (the service's error code), or ''. */
  const [areasFailed, setAreasFailed] = useState('');
  // A ding's run counts too: Test waits for it, and "Testing…" ends with it.
  const [testing, setTesting] = useState(lights.isRunning());
  useEffect(() => lights.onRunChange(() => setTesting(lights.isRunning())), []);
  const [testNote, setTestNote] = useState('');
  /** Test was turned away because another TV is the bridge's controller. */
  const [testOther, setTestOther] = useState(false);
  const [controller, setController] = useState(lights.getController());
  useEffect(() => lights.onControllerChange(() => {
    setController(lights.getController());
    if (lights.getController() === 'mine') setTestOther(false);
  }), []);
  const [stuck, setStuck] = useState(loadStuck);
  const [lastFail, setLastFail] = useState(loadLastFail);
  // The stored connection can change from elsewhere too (the bridge found at a new address).
  useEffect(() => onHueChange(() => {
    setStuck(loadStuck());
    setLastFail(loadLastFail());
    setStored(loadHue());
  }), []);
  const alive = useRef(true);
  /** Bumped to stop a pairing in progress (cancel, success, timeout, leaving the screen). */
  const pairing = useRef(0);
  const timers = useRef<number[]>([]);

  const clearTimers = () => {
    timers.current.forEach((t) => { clearTimeout(t); clearInterval(t); });
    timers.current = [];
  };
  const stopPairing = () => {
    pairing.current++;
    clearTimers();
  };

  const save = (next: Stored) => {
    saveHue(next);
    setStored(next);
  };

  /** `again`: after the bridge was found at a new address (it is looked for only once). */
  const loadAreas = (bridge: HueBridge, again = false) => {
    setAreas(null);
    setAreasFailed('');
    api.groups(bridge).then(
      (list) => { if (alive.current) setAreas(list); },
      (e) => {
        if (!alive.current) return;
        const code = errorCode(e);
        if (again || MOVED_CODES.indexOf(code) < 0) { setAreasFailed(code); return; }
        lights.relocate(bridge).then((moved) => {
          if (!alive.current) return;
          if (moved) loadAreas(moved, true);
          else setAreasFailed(code);
        });
      },
    );
  };

  useEffect(() => {
    if (stored.bridge) loadAreas(stored.bridge);
    return () => {
      alive.current = false;
      stopPairing();
    };
  }, []);

  /** `id`: the bridge id discovery gave; the service checks the certificate carries it. */
  const startPairing = (addr: string, id?: string) => {
    stopPairing();
    const gen = pairing.current;
    let left = PAIR_SECONDS;
    setFlow({ kind: 'pressing', ip: addr, id });
    setCount(left);
    let fails = 0;
    timers.current.push(setInterval(() => {
      if (gen !== pairing.current) return;
      left--;
      setCount(left);
      if (left <= 0) {
        stopPairing();
        setFlow({ kind: 'timeout', ip: addr, id });
      }
    }, 1000) as unknown as number);
    const poll = () => {
      if (gen !== pairing.current) return;
      (id ? api.pair(addr, id) : api.pair(addr)).then(
        (r) => {
          if (gen !== pairing.current || !alive.current) return;
          fails = 0;
          if (r.status === 'paired') {
            stopPairing();
            save({ bridge: r.bridge, enabled: false, groupIds: [], alsoWhenWatching: false });
            setFlow({ kind: 'idle' });
            loadAreas(r.bridge);
          } else {
            timers.current.push(setTimeout(poll, POLL_MS) as unknown as number);
          }
        },
        () => {
          if (gen !== pairing.current || !alive.current) return;
          if (++fails <= PAIR_TOLERATED_FAILS) {
            timers.current.push(setTimeout(poll, POLL_MS) as unknown as number);
            return;
          }
          stopPairing();
          setFlow({ kind: 'failed' });
        },
      );
    };
    poll();
  };

  const connect = () => {
    stopPairing();
    const gen = pairing.current;
    setFlow({ kind: 'finding' });
    api.discover().then(
      (found) => {
        if (gen !== pairing.current || !alive.current) return;
        if (found.length) startPairing(found[0].ip, found[0].id || undefined);
        else setFlow({ kind: 'manual' });
      },
      () => { if (gen === pairing.current && alive.current) setFlow({ kind: 'manual' }); },
    );
  };

  const cancel = () => {
    stopPairing();
    setFlow({ kind: 'idle' });
  };

  const toggleArea = (id: string) => {
    const has = stored.groupIds.indexOf(id) >= 0;
    save({ ...stored, groupIds: has ? stored.groupIds.filter((g) => g !== id) : stored.groupIds.concat([id]) });
  };

  const reconnect = (code: string) => RECONNECT_CODES.indexOf(code) >= 0;

  const test = () => {
    const p = lights.test();
    // A doorbell's run has just started (the button had not caught up yet).
    if (!p) { setTestNote(MSG_BUSY); return; }
    setTestNote('');
    setTestOther(false);
    p.then(
      (r) => {
        if (!alive.current) return;
        if (r && r.ignored) {
          if (r.reason === 'restoring' || r.reason === 'restored') setTestNote(MSG_RESTORING);
          // Another TV holds the bridge: said once, with "Use this TV instead".
          else if (r.reason === 'not-controller') setTestOther(true);
          // Disconnected meanwhile: nothing to say.
          else if (r.reason !== 'disconnected') setTestNote(MSG_BUSY);
        } else if (r && r.error) setTestNote(reconnect(String(r.error)) ? MSG_RECONNECT : MSG_TEST_FAILED);
        else if (r && r.ran === false && !r.lights) setTestNote(MSG_NONE_ON);
      },
      (e) => {
        if (!alive.current) return;
        setTestNote(reconnect(errorCode(e)) ? MSG_RECONNECT : MSG_UNREACHABLE);
      },
    );
  };

  const disconnect = () => {
    router.confirm(MSG_DISCONNECT).then((yes) => {
      if (!yes || !alive.current) return;
      // Our records on the bridge (saved light states, parked bulbs) go first; best effort: an
      // unreachable bridge never stops Disconnect.
      if (stored.bridge) api.forget(stored.bridge).catch(() => {});
      clearHue();
      setStored(loadHue());
      setAreas(null);
      setFlow({ kind: 'idle' });
    });
  };

  const connected = stored.bridge !== null;
  /** Another TV is this bridge's controller: dings and Test do nothing here. */
  const otherTv = connected && stored.enabled && controller === 'other';
  /** Say so, with "Use this TV instead": that, or Test was just turned away for it (the feature off). */
  const showOther = otherTv || (connected && testOther);
  const areasReconnect = reconnect(areasFailed);
  /** The last doorbell failed in a way only connecting again puts right (not already said above). */
  const failReconnect = !!lastFail && reconnect(lastFail) && testNote !== MSG_RECONNECT && !areasReconnect;

  const connectSection = () => {
    switch (flow.kind) {
      case 'finding':
        return <p class="hue-status">{MSG_FINDING}</p>;
      case 'manual':
        return (
          <div>
            <p class="hue-status">{MSG_MANUAL}</p>
            <div class="hue-ip">
              <TextField id="hue-ip" label="Bridge IP address" type="text" value={ip} onInput={setIp} onEnter={() => ip.trim() && startPairing(ip.trim())} autoFocus />
            </div>
            <div class="set-opts">
              <Button id="hue-ip-ok" label="Connect" primary onOk={() => { if (ip.trim()) startPairing(ip.trim()); }} />
              <span class="set-gap" />
              <Button id="hue-cancel" label="Cancel" onOk={cancel} />
            </div>
          </div>
        );
      case 'pressing':
        return (
          <div class="hue-press">
            <div class="hue-count" aria-live="polite">{String(count)}</div>
            <div>
              <p class="hue-status">{MSG_PRESS}</p>
              <Button id="hue-cancel" label="Cancel" autoFocus onOk={cancel} />
            </div>
          </div>
        );
      case 'timeout':
      case 'failed':
        return (
          <div>
            <p class="hue-status">{flow.kind === 'timeout' ? MSG_TIMEOUT : MSG_FAILED}</p>
            <Button id="hue-retry" label="Try again" primary autoFocus onOk={() => (flow.kind === 'timeout' ? startPairing(flow.ip, flow.id) : connect())} />
          </div>
        );
      default:
        return <Button id="hue-connect" label="Connect to Hue" primary autoFocus onOk={connect} />;
    }
  };

  const areasSection = () => {
    if (areasFailed) {
      return (
        <div>
          <p class="hue-status">{areasReconnect ? MSG_RECONNECT : MSG_UNREACHABLE}</p>
          <Button id="hue-reload" label="Try again" onOk={() => stored.bridge && loadAreas(stored.bridge)} />
        </div>
      );
    }
    if (areas === null) return <p class="hue-status">{MSG_LOADING}</p>;
    if (!areas.length) return <p class="hue-status">{MSG_NO_AREAS}</p>;
    return (
      <div class="set-opts hue-areas">
        {areas.map((a) => (
          <Option key={a.id} id={'hue-area-' + a.id} label={a.name} on={stored.groupIds.indexOf(a.id) >= 0} autoFocus={false} onOk={() => toggleArea(a.id)} />
        ))}
      </div>
    );
  };

  return (
    <div class="set hue">
      <Cascade i={0} class="hue-head">
        <div>
          <h1 class="set-title hue-title">{HUE_TITLE}</h1>
          <div class="hue-sub">{HUE_SUBTITLE}</div>
        </div>
        <HueMark logo={props.logo} />
      </Cascade>
      <Cascade i={1} class="set-sec">
        <p class="set-note hue-text">{HUE_TEXT}</p>
        <p class="set-note hue-text">{HUE_SAFE}</p>
        <p class="set-note hue-text">{HUE_OPEN}</p>
      </Cascade>
      {!connected && <Cascade i={2} class="set-sec">{connectSection()}</Cascade>}
      {connected && (
        <Cascade i={2} class="set-sec">
          <p class="hue-status">{MSG_CONNECTED}</p>
          <h2 class="set-head">Use doorbell lights</h2>
          <div class="set-opts">
            <Option id="hue-on" label="On" on={stored.enabled} autoFocus={stored.enabled} onOk={() => save({ ...stored, enabled: true })} />
            <Option id="hue-off" label="Off" on={!stored.enabled} autoFocus={!stored.enabled} onOk={() => save({ ...stored, enabled: false })} />
          </div>
          {stored.enabled && !stored.groupIds.length && <p class="set-note hue-hint">{MSG_TICK_ONE}</p>}
          <div class="set-opts hue-watching">
            <Option id="hue-watching" label={MSG_WATCHING} on={stored.alsoWhenWatching} autoFocus={false} onOk={() => save({ ...stored, alsoWhenWatching: !stored.alsoWhenWatching })} />
          </div>
          <p class="set-note hue-hint">{MSG_WATCHING_HINT}</p>
        </Cascade>
      )}
      {showOther && (
        <Cascade i={3} class="set-sec">
          <p class="hue-status">{MSG_OTHER_TV}</p>
          <Button id="hue-takeover" label="Use this TV instead" primary onOk={() => { lights.takeOver(); }} />
        </Cascade>
      )}
      {connected && (
        <Cascade i={3} class="set-sec">
          <h2 class="set-head">Choose lights</h2>
          {areasSection()}
        </Cascade>
      )}
      {connected && (
        <Cascade i={4} class="set-sec">
          <div class="set-opts">
            <Button id="hue-test" label={testing ? 'Testing…' : 'Test'} disabled={testing || !stored.groupIds.length || otherTv} onOk={test} />
            <span class="set-gap" />
            <Button id="hue-disconnect" label="Disconnect" onOk={disconnect} />
          </div>
          {testNote && <p class="hue-status">{testNote}</p>}
          {lastFail && <p class="hue-status">{MSG_DING_FAILED}</p>}
          {failReconnect && <p class="hue-status">{MSG_RECONNECT}</p>}
          {stuck.map((s) => <p key={s.id} class="hue-status hue-stuck">{msgStuck(s.name)}</p>)}
        </Cascade>
      )}
      <Cascade i={5}>
        <p class="set-note hue-tm">{HUE_TRADEMARK}</p>
      </Cascade>
    </div>
  );
}
