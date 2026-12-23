import type { IconName } from './icons';
import { iconFor } from './icons';
import { Icon } from './Icon';
import { useFocusable } from './focus/FocusProvider';
import type { Camera } from '../ring/types';
import { SignalBadge } from './SignalBadge';

/** Battery glyph for a charge level in percent. */
export function batteryIcon(level: number): IconName {
  if (level <= 10) return 'battery0';
  if (level <= 35) return 'battery20';
  if (level <= 65) return 'battery50';
  if (level <= 90) return 'battery80';
  return 'battery100';
}

/** One camera tile: snapshot (or camera glyph, filled while focused), name, and offline / battery / lock badges (32 px). */
export function CameraCard(props: { camera: Camera; snapshot: string | null; snapshotFailed?: boolean; autoFocus?: boolean; onOk: () => void }) {
  const c = props.camera;
  const { ref, focused } = useFocusable('cam-' + c.id, { autoFocus: props.autoFocus, onOk: props.onOk });
  return (
    <div class={'cam-card' + (focused ? ' focused' : '')} role="button" ref={(el: HTMLDivElement | null) => { (ref as any).current = el; }}>
      <div class="cam-media">
        {c.privacyCover ? (
          <div class="cam-cover">
            <Icon name="lock" class="cam-cover-icon" />
            <span>Privacy Cover is Closed</span>
          </div>
        ) : props.snapshot ? <img class="cam-snap" src={props.snapshot} alt="" /> : <Icon name={iconFor('camera', focused)} class="cam-placeholder" />}
        {!c.privacyCover && !props.snapshot && c.online && props.snapshotFailed && (
          <span class="cam-nosnap">No snapshot. The privacy cover may be closed.</span>
        )}
        {!c.online && (
          <span class="cam-badge cam-offline">
            <Icon name="offline" /> Offline
          </span>
        )}
      </div>
      <div class="cam-info">
        <span class="cam-name">{c.name}</span>
        {c.encrypted && <Icon name="lock" class="cam-lock" />}
        <SignalBadge signal={c.signal} class="cam-signal" />
        {c.hasBattery && c.batteryLife !== null && <Icon name={batteryIcon(c.batteryLife)} class="cam-battery" />}
      </div>
    </div>
  );
}
