import { useEffect } from 'preact/hooks';
import type { IconName } from './icons';
import { iconFor } from './icons';
import { Icon } from './Icon';
import { useFocusable } from './focus/FocusProvider';

/** A focusable button: OK (or a pointer click) runs `onOk`. An `icon` swaps to its filled glyph on focus. */
export function Button(props: {
  id: string;
  label: string;
  onOk: () => void;
  primary?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  icon?: IconName;
  /** Told when the button gains or loses the focus. */
  onFocusChange?: (focused: boolean) => void;
}) {
  const { ref, focused } = useFocusable(props.id, {
    autoFocus: props.autoFocus,
    onOk: props.disabled ? undefined : props.onOk,
  });
  const onFocusChange = props.onFocusChange;
  useEffect(() => { if (onFocusChange) onFocusChange(focused); }, [focused]);
  // `focused` is part of the class prop so a class change (e.g. busy) never drops the focus ring.
  const cls = 'btn' + (props.primary ? ' btn-primary' : '') + (props.disabled ? ' btn-disabled' : '') + (focused ? ' focused' : '');
  return (
    <button type="button" id={props.id} class={cls} aria-disabled={props.disabled ? 'true' : undefined} ref={(el: HTMLButtonElement | null) => { (ref as any).current = el; }}>
      {props.icon && <Icon name={iconFor(props.icon, focused)} size={40} class="btn-icon" />}
      {props.icon ? <span class="btn-label">{props.label}</span> : props.label}
    </button>
  );
}
