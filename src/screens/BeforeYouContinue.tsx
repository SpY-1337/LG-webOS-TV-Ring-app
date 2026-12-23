import { useState } from 'preact/hooks';
import { accept } from '../legal/acceptance';
import { Button } from '../ui/Button';
import { useFocusable } from '../ui/focus/FocusProvider';
import { Icon } from '../ui/Icon';
import { cascade } from '../ui/motion';
import { useRouter } from '../ui/router';

export const POINTS: { lead: string; rest: string }[] = [
  { lead: '', rest: 'This application is independently developed and is not affiliated with Ring, Amazon, or LG.' },
  { lead: 'Not a primary security system.', rest: ' Live feeds and alerts may be delayed, interrupted, or unavailable.' },
  { lead: 'Service availability is not guaranteed.', rest: ' Ring may change its services at any time, causing this app to stop working.' },
  { lead: 'Account security.', rest: ' Your TV may store a session token to keep you signed in. Sign out on shared devices.' },
];
export const AGREE_TEXT = 'I have read and agree to the Terms of Service and understand the risks of using this unofficial application.';

/** First-launch agreement. `onAgreed` runs after the acceptance is saved. */
export function BeforeYouContinue(props: { active: boolean; onAgreed: () => void }) {
  const router = useRouter();
  const [ticked, setTicked] = useState(false);
  const { ref, focused } = useFocusable('byc-agree-box', { autoFocus: true, onOk: () => setTicked((t) => !t) });

  const agree = () => {
    if (!ticked) return;
    accept();
    props.onAgreed();
  };

  return (
    <div class="byc">
      <h1 class="byc-title">Before You Continue</h1>
      <div class="byc-sub">Unofficial Ring App for LG Smart TVs</div>
      <ul class="byc-points">
        {POINTS.map((p, i) => {
          const fx = cascade(i);
          return (
            <li key={p.rest} class={'byc-point ' + fx.class} style={fx.style}>
              {p.lead && <strong>{p.lead}</strong>}
              {p.rest}
            </li>
          );
        })}
      </ul>
      <div
        role="checkbox"
        aria-checked={ticked ? 'true' : 'false'}
        class={'byc-check' + (focused ? ' focused' : '')}
        ref={(el: HTMLDivElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
      >
        <span class={'mvp-box' + (ticked ? ' mvp-box-on' : '')}>{ticked && <Icon name="check" />}</span>
        <span class="byc-check-text">{AGREE_TEXT}</span>
      </div>
      <div class="byc-row">
        <Button id="byc-terms" label="Read Terms of Service" onOk={() => router.push({ name: 'legal', doc: 'terms' })} />
        <span class="set-gap" />
        <Button id="byc-privacy" label="Read Privacy Notice" onOk={() => router.push({ name: 'legal', doc: 'privacy' })} />
      </div>
      <div class="byc-row">
        <Button id="byc-agree" label="I Agree & Continue" primary disabled={!ticked} onOk={agree} />
        <span class="set-gap" />
        <Button id="byc-decline" label="Decline & Exit" onOk={() => window.close()} />
      </div>
    </div>
  );
}
