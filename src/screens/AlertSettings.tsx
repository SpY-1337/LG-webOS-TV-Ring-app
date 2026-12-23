import { useEffect, useRef, useState } from 'preact/hooks';
import type { AlertPrefs, AlertsFeedApi, AlertsStatus } from '../alerts/alertsClient';
import { AlertsError } from '../alerts/alertsClient';
import { isLegacy } from '../platform/flavor';
import { Button } from '../ui/Button';
import { useFocusControl } from '../ui/focus/FocusProvider';
import { Option } from './Settings';

// Copy (spec "Settings"; English (UK)).
export const ALERTS_HEAD = 'Doorbell alerts';
/** The explanation (spec "Settings"), for "Stays until I press a button" and while the style is unknown. */
export const ALERTS_TEXT =
  "When Ring is closed, the TV shows a message when someone presses your doorbell, even while you're watching something else. Press the message to see them.";
/** The same for "Quick bubble", which can't be pressed (controller ruling, Task 4 fix round 1). */
export const ALERTS_TEXT_BUBBLE =
  "When Ring is closed, the TV shows a message when someone presses your doorbell, even while you're watching something else. Open Ring within 2 minutes to see them.";
export const LABEL_SWITCH = 'Alerts';
export const LABEL_TRIGGER = 'Alert me for';
export const LABEL_STYLE = 'Message';
/** The style's label on a TV that shows the doorbell bar over other apps (final review I2 ruling). */
export const LABEL_STYLE_BAR = "If the bar can't be shown:";
/** Above the style on such a TV. */
export const MSG_BAR = 'This TV shows the doorbell bar over other apps.';
export const OPT_DINGS = 'Doorbell presses';
export const OPT_MOTION = 'Doorbell presses and motion';
export const OPT_STAY = 'Stays until I press a button';
export const OPT_BUBBLE = 'Quick bubble';
/** Under the style choice: what the chosen style does. The bubble can't be pressed (spike A). */
export const HINT_STAY = 'Shows View and Dismiss, and stays on screen until you press one.';
export const HINT_BUBBLE = "Goes away by itself and can't be pressed.";
export const MSG_LISTENING = 'Listening';
export const MSG_NOT_LISTENING = 'Not listening. Open Ring once to start it.';
/** Ring keeps refusing this TV's requests (status.paused RING_REFUSED): the service tries every 15 minutes. */
export const MSG_NOT_LISTENING_REFUSED = 'Not listening. Ring is refusing this TV for now; it tries again every 15 minutes.';
/** The TV's one-time pairing prompt (SSAP) for "Stays until I press a button". */
export const MSG_PAIR = "Select Allow, then accept the TV's request, so messages can stay on screen.";
/** webOS 5: the prompt's focus starts on Decline, and Accept is to its right (spike A). */
export const MSG_PAIR_LEGACY = "Select Allow, then on the TV's request press Right, then OK, so messages can stay on screen.";
export const MSG_PAIR_DECLINED = "The TV's request was declined. Select Allow to try again.";
export const MSG_PAIR_TIMEOUT = "The TV's request wasn't answered. Select Allow to try again.";
export const MSG_PAIR_FAILED = "Couldn't ask the TV. Try again in a minute.";
export const MSG_PREFS_UNREAD = "Couldn't read your alert settings. Try again in a minute.";
export const MSG_SAVE_FAILED = "Couldn't save that. Try again.";

/** The defaults (spec "Settings"), as the service keeps them (services/ringtv-alerts/prefs.js). */
export const DEFAULT_PREFS: AlertPrefs = { enabled: true, motion: false, style: 'stay' };

/** How often the status line is asked again while Settings is open. */
export const STATUS_EVERY_MS = 10000;

type Pairing = 'idle' | 'asking' | 'declined' | 'timeout' | 'failed';

/**
 * Settings → Doorbell alerts: On/Off, doorbell presses or also motion, the message style, and a
 * status line from the alerts service. Choices go to the service (`setPrefs`) and show once it has
 * saved them. Both styles are offered: "Quick bubble" is text-only (spike A, owner ruling), and
 * opening Ring within 2 minutes of a bubble opens that camera (src/alerts/launch.ts).
 */
export function AlertSettings(props: { active: boolean; api: Pick<AlertsFeedApi, 'status' | 'setPrefs' | 'pair'> }) {
  const { api } = props;
  /** null: not answered yet; 'down': the service could not be reached. */
  const [status, setStatus] = useState<AlertsStatus | 'down' | null>(null);
  const [prefs, setPrefsState] = useState<AlertPrefs | null>(null);
  const [note, setNote] = useState('');
  const [pairing, setPairing] = useState<Pairing>('idle');
  const focus = useFocusControl();
  const alive = useRef(true);
  /** Bumped by each change sent: a status asked before it never overwrites what it saved. */
  const changes = useRef(0);

  const refresh = () => {
    const mine = changes.current;
    api.status().then(
      (s) => {
        if (!alive.current) return;
        setStatus(s);
        if (mine === changes.current) setPrefsState(s.prefsUnread ? null : s.prefs);
      },
      () => { if (alive.current) setStatus('down'); },
    );
  };

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!props.active) return;
    refresh();
    const t = setInterval(refresh, STATUS_EVERY_MS);
    return () => clearInterval(t);
  }, [props.active]);

  const choose = (change: Partial<AlertPrefs>) => {
    const mine = ++changes.current;
    setNote('');
    api.setPrefs(change).then(
      (saved) => {
        if (!alive.current || mine !== changes.current) return;
        setPrefsState(saved);
        refresh();
      },
      (e) => {
        if (!alive.current || mine !== changes.current) return;
        setNote(e instanceof AlertsError && e.code === 'PREFS_UNREAD' ? MSG_PREFS_UNREAD : MSG_SAVE_FAILED);
      },
    );
  };

  const allow = () => {
    if (pairing === 'asking') return;
    setPairing('asking');
    api.pair().then(
      () => {
        if (!alive.current) return;
        setPairing('idle');
        // The Allow row goes once the service says paired: keep the focus in this section (on the
        // style it was for) rather than letting it fall back to the top of the page.
        if (focus && focus.isFocused('alerts-allow')) focus.focus('alerts-stay');
        refresh();
      },
      (e) => {
        if (!alive.current) return;
        const code = e instanceof AlertsError ? e.code : '';
        setPairing(code === 'PAIRING_REJECTED' ? 'declined' : code === 'PAIRING_TIMEOUT' ? 'timeout' : 'failed');
        refresh();
      },
    );
  };

  const s = status && status !== 'down' ? status : null;
  const unread = !!s && s.prefsUnread;
  const p = prefs;
  /** The status line: only with alerts on (or unknown because the service can't be reached). */
  let statusLine = '';
  if (status === 'down') statusLine = MSG_NOT_LISTENING;
  else if (s && !unread && p && p.enabled) statusLine = s.listening ? MSG_LISTENING : s.paused === 'RING_REFUSED' ? MSG_NOT_LISTENING_REFUSED : MSG_NOT_LISTENING;
  /** This TV shows the doorbell bar: the style is what shows when the bar can't be (and after a bar nobody answered, for "stays"). */
  const barTv = !!s && s.barState === 'available';
  const needsPairing = !!s && s.pairingNeeded && !!p && p.enabled && p.style === 'stay';
  const pairLine =
    pairing === 'declined' ? MSG_PAIR_DECLINED
      : pairing === 'timeout' ? MSG_PAIR_TIMEOUT
        : pairing === 'failed' ? MSG_PAIR_FAILED
          : isLegacy() ? MSG_PAIR_LEGACY : MSG_PAIR;

  return (
    <div class="alerts">
      <h2 class="set-head">{ALERTS_HEAD}</h2>
      <p class="set-note alerts-text">{p && p.style === 'bubble' ? ALERTS_TEXT_BUBBLE : ALERTS_TEXT}</p>
      <div class="alerts-row">
        <span class="alerts-label">{LABEL_SWITCH}</span>
        <Option id="alerts-on" label="On" on={!!p && p.enabled} autoFocus={false} onOk={() => choose({ enabled: true })} />
        <Option id="alerts-off" label="Off" on={!!p && !p.enabled} autoFocus={false} onOk={() => choose({ enabled: false })} />
      </div>
      <div class="alerts-row">
        <span class="alerts-label">{LABEL_TRIGGER}</span>
        <Option id="alerts-dings" label={OPT_DINGS} on={!!p && !p.motion} autoFocus={false} onOk={() => choose({ motion: false })} />
        <Option id="alerts-motion" label={OPT_MOTION} on={!!p && p.motion} autoFocus={false} onOk={() => choose({ motion: true })} />
      </div>
      {barTv && <p class="set-note alerts-bar">{MSG_BAR}</p>}
      <div class="alerts-row">
        <span class="alerts-label">{barTv ? LABEL_STYLE_BAR : LABEL_STYLE}</span>
        <Option id="alerts-stay" label={OPT_STAY} on={!!p && p.style === 'stay'} autoFocus={false} onOk={() => choose({ style: 'stay' })} />
        <Option id="alerts-bubble" label={OPT_BUBBLE} on={!!p && p.style === 'bubble'} autoFocus={false} onOk={() => choose({ style: 'bubble' })} />
      </div>
      {p && <p class="set-note alerts-hint">{p.style === 'bubble' ? HINT_BUBBLE : HINT_STAY}</p>}
      {needsPairing && (
        <div class="alerts-pair">
          <Button id="alerts-allow" label="Allow" disabled={pairing === 'asking'} onOk={allow} />
          <span class="set-gap" />
          <span class="alerts-line">{pairLine}</span>
        </div>
      )}
      {(unread || note) && <p class="alerts-line alerts-warn">{note || MSG_PREFS_UNREAD}</p>}
      {statusLine && (
        <p class="alerts-line alerts-status" aria-live="polite">
          <span class={'alerts-dot' + (statusLine === MSG_LISTENING ? ' alerts-dot-on' : '')} />
          {statusLine}
        </p>
      )}
    </div>
  );
}
