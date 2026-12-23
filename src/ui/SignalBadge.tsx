import { Icon } from './Icon';
import type { IconName } from './icons';
import type { Camera } from '../ring/types';
import type { SignalLevel } from '../ring/signal';

const ICON: { [k in SignalLevel]: IconName } = { strong: 'wifi4', medium: 'wifi2', poor: 'wifi1' };
export const SIGNAL_LABEL: { [k in SignalLevel]: string } = { strong: 'Wi-Fi: Strong', medium: 'Wi-Fi: Medium', poor: 'Wi-Fi: Poor' };

/** Wi-Fi strength glyph, optionally with its words. Nothing when the level is unknown. */
export function SignalBadge(props: { signal: Camera['signal']; showLabel?: boolean; class?: string }) {
  const level = props.signal.level;
  if (!level) return null;
  return (
    <span class={'signal signal-' + level + (props.class ? ' ' + props.class : '')} aria-label={SIGNAL_LABEL[level]}>
      <Icon name={ICON[level]} />
      {props.showLabel && <span class="signal-label">{SIGNAL_LABEL[level]}</span>}
    </span>
  );
}
