import { ICONS, IconName } from './icons';

/** The only icon sizes: 32 (badges, inline), 40 (buttons, controls), 56 (placeholders). */
export type IconSize = 32 | 40 | 56;

export function Icon(props: { name: IconName; size?: IconSize; class?: string }) {
  let cls = props.class ? `rs-icon ${props.class}` : 'rs-icon';
  if (props.size) cls += ` icon-${props.size}`;
  return (
    <span class={cls} aria-hidden="true">
      {ICONS[props.name]}
    </span>
  );
}
