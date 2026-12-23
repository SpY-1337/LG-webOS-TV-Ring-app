import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { toRemoteKey } from '../platform/keys';
import { isOkHeld, okIsRepeat } from '../platform/okHeld';
import { clearSnooze, getVolumes, setMotionAlerts, setVolume, snoozeMotion, VOLUME_MAX } from '../ring/cameraSettings';
import type { Volumes } from '../ring/cameraSettings';
import { agedRingSeconds } from '../ring/sirenState';
import { signalLevel } from '../ring/signal';
import type { SignalLevel } from '../ring/signal';
import type { Camera, CameraHealth } from '../ring/types';
import { Button } from '../ui/Button';
import { Cascade } from '../ui/Cascade';
import { useBackHandler, useFocusControl, useFocusable } from '../ui/focus/FocusProvider';
import { onSecond } from '../ui/secondTicker';
import { MSG_REFRESH_FAILED, pageTitle } from './cameraTitle';
import { MSG_CAMERA_MISSING } from './LiveView';

/** Shown for anything Ring did not report. */
export const NOT_REPORTED = 'Not reported';

/** Under a shared camera's title: why nothing on its page can be changed. */
export const SHARED_NOTE = "Only the camera's owner can change its settings.";

/** The rows, in order (exact copy). */
export const ROW_LABELS = ['Battery', 'Power', 'Wi-Fi signal', 'Network', 'Firmware', 'Status', 'Moves (pan and tilt)'];

// Camera settings copy (camera quick settings plan, Task 2).
export const HEAD_ALERTS = 'Ring alerts';
export const HEAD_VOLUME = 'Volume';
export const HEAD_ABOUT = 'About this camera';
export const LABEL_MOTION = 'Motion alerts to phones';
export const LABEL_SNOOZE = 'Snooze motion alerts';
/** Between the two alerts rows: these are Ring's alerts, not the TV's (Settings → Doorbell alerts). */
export const ALERTS_NOTE = "Ring's alerts on your phones. TV alerts are in Settings.";
export const SNOOZE_CHOICES: Array<{ label: string; minutes: 30 | 60 | 120 | 240 }> = [
  { label: '30 minutes', minutes: 30 },
  { label: '1 hour', minutes: 60 },
  { label: '2 hours', minutes: 120 },
  { label: '4 hours', minutes: 240 },
];
export const STOP_SNOOZE = 'Stop snooze';
export const MSG_SAVING = 'Saving…';
export const MSG_LOADING = 'Loading…';
export const MSG_VOLUMES_FAILED = "Couldn't load volumes";
/** Ring refused a change: the last confirmed value stays. */
export const msgSaveFailed = (value: string) => "Couldn't save — still " + value;

/** A volume is sent this long after its last Left/Right press, as one change of the final value. */
export const VOLUME_SETTLE_MS = 600;
/**
 * OK does nothing on the snooze choices this long after they open (the Replies panel's guard). They
 * also wait for the OK that opened them to be let go (see CameraInfo's `choicesArmed`).
 */
export const CHOICES_OK_GUARD_MS = 300;
/**
 * Motion alerts take presses again this long after a change finishes (Light's LIGHT_COOLDOWN_MS): a
 * long press may end in both a held OK and a Magic Remote click, which must not switch it back.
 */
export const ALERTS_COOLDOWN_MS = 1000;

const VOLUME_ROWS: Array<{ key: keyof Volumes; label: string }> = [
  { key: 'voice', label: 'Speaker' },
  { key: 'mic', label: 'Microphone' },
  { key: 'doorbell', label: 'Doorbell chime' },
];

const POWER: { [k in NonNullable<CameraHealth['power']>]: string } = { battery: 'Battery', wired: 'Wired', solar: 'Solar' };
const LEVEL: { [k in SignalLevel]: string } = { strong: 'Strong', medium: 'Medium', poor: 'Poor' };

const onOff = (on: boolean) => (on ? 'On' : 'Off');
const snoozeText = (secs: number) => (secs > 0 ? 'Snoozed · ' + Math.ceil(secs / 60) + ' min left' : 'Off');
const volumeText = (n: number) => n + ' of ' + VOLUME_MAX;

function wifiText(rssi: number | null): string | null {
  if (rssi === null) return null;
  const level = signalLevel(rssi);
  return (level ? LEVEL[level] + ' (' : '(') + rssi + ' dBm)';
}

function values(c: Camera): Array<string | null> {
  const h = c.health;
  return [
    h.battery === null ? null : h.battery + '%',
    h.power === null ? null : POWER[h.power],
    wifiText(h.wifi.rssi),
    h.wifi.network,
    h.firmware,
    h.online === null ? null : h.online ? 'Online' : 'Offline',
    c.canMove ? 'Yes' : 'No',
  ];
}

/** A label on the left and a value on the right; null is Not reported. `muted`: a passing state (Loading…). */
function StaticRow(props: { label: string; value: string | null; muted?: boolean }) {
  const none = props.value === null || !!props.muted;
  return (
    <div class="cs-row">
      <span class="cs-label">{props.label}</span>
      <span class={'cs-value' + (none ? ' cs-none' : '')}>{props.value === null ? NOT_REPORTED : props.value}</span>
    </div>
  );
}

/** The same row as a control: it takes the focus, and OK runs `onOk` (a volume has none: Left/Right change it). */
function ControlRow(props: {
  id: string;
  label: string;
  value: string;
  autoFocus?: boolean;
  onOk?: () => void;
  attrs: { [k: string]: string };
}) {
  const { ref, focused } = useFocusable(props.id, { autoFocus: props.autoFocus, onOk: props.onOk });
  return (
    <div
      id={props.id}
      class={'cs-row cs-ctl' + (focused ? ' focused' : '')}
      {...props.attrs}
      ref={(el: HTMLDivElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      <span class="cs-label">{props.label}</span>
      <span class="cs-value">{props.value}</span>
    </div>
  );
}

/**
 * Snooze's choices under its row: the first has the focus, and Back closes them. OK picks one only
 * once `armed()` says the OK that opened them has been let go, and CHOICES_OK_GUARD_MS has passed.
 */
function SnoozeChoices(props: {
  snoozed: boolean;
  armed(): boolean;
  onChoose(minutes: 30 | 60 | 120 | 240): void;
  onStop(): void;
  onClose(): void;
}) {
  useBackHandler(() => { props.onClose(); });
  const ready = useRef(false);
  useEffect(() => {
    const t = setTimeout(() => { ready.current = true; }, CHOICES_OK_GUARD_MS);
    return () => clearTimeout(t);
  }, []);
  const guarded = (f: () => void) => () => { if (ready.current && props.armed()) f(); };
  return (
    <div class="set-opts cs-choices">
      {SNOOZE_CHOICES.map((c, i) => (
        <Button key={c.minutes} id={'cs-snooze-' + c.minutes} label={c.label} autoFocus={i === 0} onOk={guarded(() => props.onChoose(c.minutes))} />
      ))}
      {props.snoozed && <Button id="cs-snooze-stop" label={STOP_SNOOZE} onOk={guarded(props.onStop)} />}
    </div>
  );
}

/** `refused`: Ring refused the last change; the note is built at render from the value shown then. */
interface RowState { busy?: boolean; refused?: boolean }
/** A value Ring accepted when the reload after it failed, and the `loadedAt` of the camera data it outdates. */
interface Accepted<T> { value: T; at: number | undefined }

/** The accepted value, until camera data loaded after it (a later reload, from here or elsewhere) replaces it. */
function stillAccepted<T>(a: Accepted<T> | null, c: Camera): Accepted<T> | null {
  if (!a) return null;
  return c.loadedAt !== undefined && (a.at === undefined || c.loadedAt > a.at) ? null : a;
}
type RowKey = 'alerts' | 'snooze' | keyof Volumes;
type VolumeLoad = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; v: Volumes };

/**
 * One camera's page, reached from its Live View (the control bar's button, labelled with the page's
 * title). A shared camera gets Camera info: read-only, it shows what Ring's device data says, with
 * SHARED_NOTE under the title. An owned camera gets Camera settings: Ring's motion alerts to phones
 * and their snooze, the volumes, then the same info under About this camera. Back returns to Live
 * View (or closes the snooze choices first).
 *
 * On entry it reloads the devices (spec: load the current state on entering). The cached values
 * show at once and the fresh ones replace them when Ring answers. A failed reload keeps the cached
 * values, which are Ring's own last report (never defaults), and says so under the title. The
 * volumes are read from Ring's settings on entry too.
 *
 * Ring decides what shows: after a change, alerts and snooze show the reloaded devices and a volume
 * shows the PATCH reply. Refused, the last confirmed value stays with "Couldn't save — still …";
 * accepted but the reload failed, the accepted value shows with "Couldn't refresh just now". A row
 * says Saving… while its change is under way and ignores presses meanwhile (Motion alerts also for
 * ALERTS_COOLDOWN_MS after).
 *
 * Each visit has its own `alive` guard: an answer after leaving (or for an earlier visit) updates
 * nothing, though the change itself still finishes at Ring and the devices are still reloaded. A
 * camera that disappears or turns shared drops to the missing message or the read-only page, and a
 * volume still waiting to be sent is dropped with it.
 */
export function CameraInfo(props: { active: boolean; cameraId: number }) {
  const { cameras, reloadDevices, client } = useApp();
  const camera = cameras.filter((c) => c.id === props.cameraId)[0];
  const editable = !!camera && !camera.shared;
  const focus = useFocusControl();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [vols, setVols] = useState<VolumeLoad>({ kind: 'loading' });
  /** What Ring accepted when the reload after it failed (null: show the camera's own value). */
  const [alertsAccepted, setAlertsAccepted] = useState<Accepted<boolean> | null>(null);
  /** The same for snooze: when the accepted snooze ends (ms since epoch; 0 for a stop). */
  const [snoozeAccepted, setSnoozeAccepted] = useState<Accepted<number> | null>(null);
  const [choicesOpen, setChoicesOpen] = useState(false);
  /** The choices have been open: the snooze row takes the focus back each time it returns. */
  const [backToSnooze, setBackToSnooze] = useState(false);
  const [, setTick] = useState(0);

  // Read synchronously by key presses and timers (two presses can come before a re-render).
  const rowRef = useRef<{ [k: string]: RowState }>({});
  const [rowState, setRowView] = useState(rowRef.current);
  const setRow = (k: RowKey, s: RowState) => {
    rowRef.current = { ...rowRef.current, [k]: s };
    setRowView(rowRef.current);
  };
  const busy = (k: RowKey) => !!(rowRef.current[k] && rowRef.current[k].busy);
  /** Volumes shown but not yet sent (waiting VOLUME_SETTLE_MS after the last press). */
  const pendRef = useRef<{ [k: string]: number }>({});
  const [pend, setPendView] = useState(pendRef.current);
  const setPend = (k: keyof Volumes, v: number | undefined) => {
    const next = { ...pendRef.current };
    if (v === undefined) delete next[k]; else next[k] = v;
    pendRef.current = next;
    setPendView(next);
  };
  const timers = useRef<{ [k: string]: ReturnType<typeof setTimeout> }>({});
  /** Bumped on entering and on leaving: an answer carrying an older number belongs to a gone visit. */
  const visit = useRef(0);
  /**
   * The snooze choices take OK only once OK has been let go since they opened (or another key was
   * pressed): the OK that opened them, held, must never pick the first choice (useZoomKeys' box).
   * A key sets it; an OK let go (keyup or blur) shows as !isOkHeld() (the choices' `armed`).
   */
  const choicesArmed = useRef(true);
  /** Motion alerts take presses again from this time (ms since epoch): see ALERTS_COOLDOWN_MS. */
  const alertsReadyAt = useRef(0);

  const now = Date.now();
  const alertsOver = camera ? stillAccepted(alertsAccepted, camera) : null;
  const snoozeOver = camera ? stillAccepted(snoozeAccepted, camera) : null;
  const alertsShown = !camera ? null : alertsOver ? alertsOver.value : camera.motionAlerts;
  const snoozeSecs = !camera ? 0
    : snoozeOver ? Math.max(0, Math.ceil((snoozeOver.value - now) / 1000))
      : agedRingSeconds(camera.snoozeSecondsLeft, camera.loadedAt, now);
  const loadedAt = camera ? camera.loadedAt : undefined;
  const latest = useRef({ editable, vols, loadedAt });
  latest.current = { editable, vols, loadedAt };

  useEffect(() => {
    if (!props.active) return undefined;
    const mine = ++visit.current;
    const alive = () => visit.current === mine;
    setRefreshFailed(false);
    // A visit starts clean: a Saving… or note from the last one would otherwise stay for good.
    rowRef.current = {};
    setRowView({});
    setAlertsAccepted(null);
    setSnoozeAccepted(null);
    setChoicesOpen(false);
    alertsReadyAt.current = 0;
    const failed = () => { if (alive()) setRefreshFailed(true); };
    try {
      Promise.resolve(reloadDevices()).then(() => undefined, failed);
    } catch (e) {
      failed();
    }
    // An answer after leaving belongs to an old visit.
    return () => { visit.current++; };
  }, [props.active]);

  // The volumes, read on entry (and when an owned camera turns up after it).
  useEffect(() => {
    if (!props.active || !editable) return undefined;
    let alive = true;
    setVols({ kind: 'loading' });
    getVolumes(client, props.cameraId).then(
      (v) => { if (alive) setVols({ kind: 'ready', v }); },
      () => { if (alive) setVols({ kind: 'failed' }); },
    );
    return () => {
      alive = false;
      const waiting = pendRef.current;
      Object.keys(timers.current).forEach((k) => clearTimeout(timers.current[k]));
      timers.current = {};
      pendRef.current = {};
      setPendView({});
      // Leaving with a volume still waiting: send it now, as shown. The camera gone or turned
      // shared: send nothing (Review Focus 5).
      const l = latest.current;
      if (!l.editable || l.vols.kind !== 'ready') return;
      const confirmed = l.vols.v;
      (Object.keys(waiting) as Array<keyof Volumes>).forEach((k) => {
        if (waiting[k] !== confirmed[k]) setVolume(client, props.cameraId, k, waiting[k]).catch(() => {});
      });
    };
  }, [props.active, editable]);

  // A camera turned shared (or gone) takes its open choices with it: they never come back on their own.
  useEffect(() => { if (!editable) setChoicesOpen(false); }, [editable]);

  // The snooze counts down on screen and turns Off by itself, without a reload (Review Focus 2).
  const snoozing = snoozeSecs > 0;
  useEffect(() => {
    if (!props.active || !snoozing) return undefined;
    return onSecond(() => setTick((t) => t + 1));
  }, [props.active, snoozing]);

  /** A change to `row` has finished: Motion alerts wait out ALERTS_COOLDOWN_MS before the next press. */
  const finished = (row: RowKey) => {
    if (row === 'alerts') alertsReadyAt.current = Date.now() + ALERTS_COOLDOWN_MS;
  };
  /**
   * Ring accepted a change: the reloaded devices show it, or (the reload failed) `accept` shows what
   * Ring accepted, with "Couldn't refresh just now", until camera data loaded later replaces it.
   */
  const reloadAfter = (row: 'alerts' | 'snooze', mine: number, accept: (at: number | undefined) => void) => {
    // Reloaded even after leaving (only the screen updates are guarded, as for Light): the app's
    // devices, for the Dashboard and the next visit, must show the change.
    const done = (ok: boolean) => {
      if (visit.current !== mine) return;
      setRow(row, {});
      finished(row);
      if (!ok) {
        accept(latest.current.loadedAt);
        return;
      }
      // Fresh devices: no accepted value is needed any more, on either row, and the title no longer
      // says the values are the cached ones.
      setAlertsAccepted(null);
      setSnoozeAccepted(null);
      setRefreshFailed(false);
    };
    try {
      Promise.resolve(reloadDevices()).then(() => done(true), () => done(false));
    } catch (e) {
      done(false);
    }
  };
  const refused = (row: RowKey, mine: number) => {
    if (visit.current !== mine) return;
    setRow(row, { refused: true });
    finished(row);
  };

  const toggleAlerts = () => {
    const cur = alertsShown;
    if (!editable || cur === null || busy('alerts') || Date.now() < alertsReadyAt.current) return;
    const mine = visit.current;
    setRow('alerts', { busy: true });
    setMotionAlerts(client, props.cameraId, !cur).then(
      () => reloadAfter('alerts', mine, (at) => setAlertsAccepted({ value: !cur, at })),
      () => refused('alerts', mine),
    );
  };

  const openChoices = () => {
    if (!editable || busy('snooze')) return;
    // Opened by OK (still held): the choices wait for it to be let go. By a pointer click: ready.
    choicesArmed.current = !isOkHeld();
    setChoicesOpen(true);
    setBackToSnooze(true);
  };
  const closeChoices = () => setChoicesOpen(false);
  /** A snooze choice (minutes) or Stop snooze (null). The row shows Ring's reloaded snooze, never `time_remaining`. */
  const changeSnooze = (minutes: 30 | 60 | 120 | 240 | null) => {
    closeChoices();
    if (!editable || busy('snooze')) return;
    const mine = visit.current;
    setRow('snooze', { busy: true });
    const sent: Promise<unknown> = minutes === null ? clearSnooze(client, props.cameraId) : snoozeMotion(client, props.cameraId, minutes);
    sent.then(
      () => reloadAfter('snooze', mine, (at) => setSnoozeAccepted({ value: minutes === null ? 0 : Date.now() + minutes * 60000, at })),
      () => refused('snooze', mine),
    );
  };

  const sendVolume = (key: keyof Volumes) => {
    delete timers.current[key];
    const value = pendRef.current[key];
    setPend(key, undefined);
    const l = latest.current;
    if (value === undefined || !l.editable || l.vols.kind !== 'ready') return;
    const confirmed = l.vols.v[key];
    if (value === confirmed) return;
    const mine = visit.current;
    setRow(key, { busy: true });
    setVolume(client, props.cameraId, key, value).then(
      (v) => {
        if (visit.current !== mine) return;
        // Only this row's key: an older reply landing after another row's must not undo that row.
        setVols((p) => {
          const next: Volumes = { ...(p.kind === 'ready' ? p.v : {}) };
          if (v[key] === undefined) delete next[key]; else next[key] = v[key];
          return { kind: 'ready', v: next };
        });
        setRow(key, {});
      },
      () => refused(key, mine),
    );
  };
  /** Left/Right on a volume: the number changes at once, clamped to 0..11; it is sent VOLUME_SETTLE_MS after the last press. */
  const nudge = (key: keyof Volumes, step: number) => {
    const l = latest.current;
    if (!l.editable || l.vols.kind !== 'ready' || busy(key)) return;
    const confirmed = l.vols.v[key];
    if (typeof confirmed !== 'number') return;
    const waiting = pendRef.current[key];
    const from = waiting !== undefined ? waiting : confirmed;
    const next = Math.max(0, Math.min(VOLUME_MAX, from + step));
    if (next === from) return;
    setPend(key, next);
    if (rowRef.current[key]) setRow(key, {});
    if (timers.current[key] !== undefined) clearTimeout(timers.current[key]);
    timers.current[key] = setTimeout(() => sendVolume(key), VOLUME_SETTLE_MS);
  };
  const nudgeRef = useRef(nudge);
  nudgeRef.current = nudge;

  /*
   * Keys read on the window in the capture phase, before the focus system:
   * - A held OK changes nothing more: its auto-repeats are stopped here, so one press is one change
   *   (Ring settings must not flip back and forth while OK is held). webOS may not mark repeats, so
   *   okIsRepeat also counts an OK keydown with no keyup since the last one, including the OK that
   *   opened this page if it is still held (its repeats must not press the first row).
   * - Left/Right on a focused volume row change it, and are stopped so the focus never moves sideways.
   */
  useEffect(() => {
    if (!props.active || !editable) return undefined;
    choicesArmed.current = true;
    const onKey = (ev: KeyboardEvent) => {
      const k = toRemoteKey(ev);
      if (k === 'ok' && okIsRepeat(ev)) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (k) choicesArmed.current = true;
      if ((k !== 'left' && k !== 'right') || !focus) return;
      const row = VOLUME_ROWS.filter((r) => focus.isFocused('cs-vol-' + r.key))[0];
      if (!row) return;
      ev.preventDefault();
      ev.stopPropagation();
      nudgeRef.current(row.key, k === 'left' ? -1 : 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [props.active, editable]);

  if (!camera) {
    return (
      <div class="set cs">
        <p class="cs-missing">{MSG_CAMERA_MISSING}</p>
      </div>
    );
  }
  const vals = values(camera);
  const head = (
    <Cascade i={0} class="cs-head">
      <h1 class="set-title cs-title">{pageTitle(camera)}</h1>
      <div class="cs-sub">{camera.model !== null ? camera.name + ' · ' + camera.model : camera.name}</div>
      {!editable && <p class="set-note cs-shared">{SHARED_NOTE}</p>}
      {refreshFailed && <div class="cs-note" role="status">{MSG_REFRESH_FAILED}</div>}
    </Cascade>
  );
  const about = ROW_LABELS.map((label, i) => <StaticRow key={label} label={label} value={vals[i]} />);
  if (!editable) {
    return (
      <div class="set cs">
        {head}
        <Cascade i={1} class="cs-rows">{about}</Cascade>
      </div>
    );
  }

  /** The rows are controls unless the snooze choices have the keys. */
  const controls = !choicesOpen;
  const saving = (k: RowKey) => !!(rowState[k] && rowState[k].busy);
  /**
   * Under a row: a refusal names the value shown now (it follows a countdown), and an accepted value
   * still standing in for the camera data says the reload failed.
   */
  const note = (k: RowKey, shown: string, accepted: boolean) => {
    const s = rowState[k];
    if (saving(k)) return null;
    const text = s && s.refused ? msgSaveFailed(shown) : accepted ? MSG_REFRESH_FAILED : '';
    return text ? <p class="cs-msg" role="status">{text}</p> : null;
  };

  const alertsText = alertsShown === null ? null : saving('alerts') ? MSG_SAVING : onOff(alertsShown);
  const alertsRow = alertsShown === null || !controls
    ? <StaticRow label={LABEL_MOTION} value={alertsText} />
    : (
      <ControlRow
        id="cs-alerts"
        label={LABEL_MOTION}
        value={alertsText as string}
        onOk={toggleAlerts}
        attrs={{ role: 'switch', 'aria-checked': alertsShown ? 'true' : 'false' }}
      />
    );
  const snoozeValue = saving('snooze') ? MSG_SAVING : snoozeText(snoozeSecs);
  const snoozeRow = !controls
    ? <StaticRow label={LABEL_SNOOZE} value={snoozeValue} />
    : <ControlRow id="cs-snooze" label={LABEL_SNOOZE} value={snoozeValue} autoFocus={backToSnooze} onOk={openChoices} attrs={{ role: 'button' }} />;

  const volumeRows = VOLUME_ROWS.filter((r) => r.key !== 'doorbell' || camera.isDoorbell).map((r) => {
    if (vols.kind === 'loading') return <StaticRow key={r.key} label={r.label} value={MSG_LOADING} muted />;
    const confirmed = vols.kind === 'ready' ? vols.v[r.key] : undefined;
    if (typeof confirmed !== 'number') return <StaticRow key={r.key} label={r.label} value={null} />;
    const shown = pend[r.key] !== undefined ? pend[r.key] : confirmed;
    const text = saving(r.key) ? MSG_SAVING : volumeText(shown);
    return (
      <div key={r.key}>
        {controls
          ? (
            <ControlRow
              id={'cs-vol-' + r.key}
              label={r.label}
              value={text}
              attrs={{ role: 'slider', 'aria-valuemin': '0', 'aria-valuemax': String(VOLUME_MAX), 'aria-valuenow': String(shown) }}
            />
          )
          : <StaticRow label={r.label} value={text} />}
        {note(r.key, volumeText(confirmed), false)}
      </div>
    );
  });

  return (
    <div class="set cs">
      {head}
      {/* Two columns, so the whole page fits on screen: nothing below the controls would get the focus to scroll it into view. */}
      <div class="cs-cols">
        <Cascade i={1} class="cs-col cs-edit">
          <h2 class="set-head">{HEAD_ALERTS}</h2>
          {alertsRow}
          {note('alerts', alertsShown === null ? NOT_REPORTED : onOff(alertsShown), !!alertsOver)}
          <p class="set-note cs-sep">{ALERTS_NOTE}</p>
          {snoozeRow}
          {note('snooze', snoozeText(snoozeSecs), !!snoozeOver)}
          {choicesOpen && (
            <SnoozeChoices snoozed={snoozing} armed={() => choicesArmed.current || !isOkHeld()} onChoose={changeSnooze} onStop={() => changeSnooze(null)} onClose={closeChoices} />
          )}
          <h2 class="set-head cs-sec-head">{HEAD_VOLUME}</h2>
          <div class="cs-vols">
            {vols.kind === 'failed' ? <p class="cs-msg">{MSG_VOLUMES_FAILED}</p> : volumeRows}
          </div>
        </Cascade>
        <Cascade i={2} class="cs-col cs-about">
          <h2 class="set-head">{HEAD_ABOUT}</h2>
          <div class="cs-rows">{about}</div>
        </Cascade>
      </div>
    </div>
  );
}
