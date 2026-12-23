import { useMemo, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { useFocusable } from '../ui/focus/FocusProvider';
import { useRouter } from '../ui/router';
import { Cascade } from '../ui/Cascade';
import { flavor } from '../platform/flavor';
import { getTheme, setTheme } from '../ui/theme';
import type { Theme } from '../ui/theme';
import { createAlertsClient } from '../alerts/alertsClient';
import type { AlertsFeedApi } from '../alerts/alertsClient';
import { AlertSettings } from './AlertSettings';

export const COPYRIGHT_LINE =
  '© 2026 SpY. All rights reserved. Unauthorised copying, modification, redistribution or rebranding is prohibited except as permitted by law.';
export const ABOUT_NOTE =
  "This is an unofficial app. It is not made by, endorsed by or connected to Ring LLC or Amazon. It uses Ring's private API, which may change or stop working at any time.";
export const MULTIVIEW_NOTE =
  "Multi-view depends on your TV's hardware. Some cameras may update slowly. Newer TVs may play them more smoothly.";
export const MSG_LOGOUT = 'Log out of Ring on this TV?';

const VERSION = '1.0.0';

/** `alerts`: the alerts service (the app passes its one client; tests a fake). */
export function Settings(props: { active: boolean; alerts?: Pick<AlertsFeedApi, 'status' | 'setPrefs' | 'pair'> }) {
  const { client } = useApp();
  const alerts = useMemo(() => props.alerts || createAlertsClient(), []);
  const router = useRouter();
  const [theme, setCurrent] = useState<Theme>(getTheme);

  const choose = (t: Theme) => {
    setTheme(t);
    setCurrent(t);
  };

  const logOut = () => {
    router.confirm(MSG_LOGOUT).then((yes) => {
      // Clears the saved login and the client's access token, then the app returns to Login.
      if (yes) client.logout();
    });
  };

  return (
    <div class="set">
      <h1 class="set-title">Settings</h1>
      <Cascade i={0} class="set-sec">
        <h2 class="set-head">Theme</h2>
        <div class="set-opts">
          <Option id="set-dark" label="Dark" on={theme === 'dark'} autoFocus={theme === 'dark'} onOk={() => choose('dark')} />
          <Option id="set-light" label="Light" on={theme === 'light'} autoFocus={theme === 'light'} onOk={() => choose('light')} />
        </div>
      </Cascade>
      <Cascade i={1} class="set-sec">
        <AlertSettings active={props.active} api={alerts} />
      </Cascade>
      {/* One row (heading, subtitle, button). */}
      <Cascade i={2} class="set-sec set-hue">
        <h2 class="set-head set-hue-head">Doorbell lights</h2>
        <span class="set-sub">Works with Philips Hue</span>
        <span class="set-gap" />
        <Button id="set-hue" label="Set up" onOk={() => router.push({ name: 'hue' })} />
      </Cascade>
      <Cascade i={3} class="set-sec">
        <h2 class="set-head">About</h2>
        <div class="set-app">
          <Icon name="ringLogo" class="set-logo" />
          <div>
            <div class="set-name">Ring for LG TV</div>
            <div class="set-version">{VERSION + ' (' + flavor() + ')'}</div>
          </div>
        </div>
        <p class="set-note">{ABOUT_NOTE}</p>
        <p class="set-note">{MULTIVIEW_NOTE}</p>
        <p class="set-note">{COPYRIGHT_LINE}</p>
      </Cascade>
      <Cascade i={4} class="set-sec">
        <h2 class="set-head">Legal</h2>
        <div class="set-opts">
          <Button id="set-terms" label="Terms of Service" onOk={() => router.push({ name: 'legal', doc: 'terms' })} />
          <span class="set-gap" />
          <Button id="set-privacy" label="Privacy Notice" onOk={() => router.push({ name: 'legal', doc: 'privacy' })} />
        </div>
      </Cascade>
      <Cascade i={5}>
        <Button id="set-logout" label="Log out" onOk={logOut} />
      </Cascade>
    </div>
  );
}

/** A ticked/unticked pill choice (also used by the Shuffle setup). */
export function Option(props: { id: string; label: string; on: boolean; autoFocus: boolean; onOk: () => void }) {
  const { ref, focused } = useFocusable(props.id, { autoFocus: props.autoFocus, onOk: props.onOk });
  return (
    <button
      type="button"
      id={props.id}
      aria-pressed={props.on ? 'true' : 'false'}
      class={'set-opt' + (props.on ? ' set-opt-on' : '') + (focused ? ' focused' : '')}
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      {props.on && <Icon name="check" class="set-check" />}
      {props.label}
    </button>
  );
}
