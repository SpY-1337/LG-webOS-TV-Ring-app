import { useEffect } from 'preact/hooks';
import { useFocusable } from './focus/FocusProvider';

export interface TextFieldProps {
  id: string;
  label: string;
  type: 'email' | 'password' | 'tel' | 'text';
  value: string;
  onInput: (value: string) => void;
  /** Enter on the field (also the on-screen keyboard's Enter/Done key). */
  onEnter?: () => void;
  autoFocus?: boolean;
  autoComplete?: string;
  disabled?: boolean;
}

/**
 * A plain <input> on the remote's focus grid. OK puts the caret in it, which opens LG's on-screen
 * keyboard; moving the remote focus away (or Back) takes the caret out again.
 */
export function TextField(props: TextFieldProps) {
  const { ref, focused } = useFocusable(props.id, {
    autoFocus: props.autoFocus,
    // The keyboard opens straight from the key press, with no squash first.
    immediate: true,
    onOk: () => {
      const el = ref.current as HTMLInputElement | null;
      if (el && !props.disabled) el.focus();
    },
  });

  useEffect(() => {
    const el = ref.current;
    if (!focused && el && document.activeElement === el) el.blur();
  }, [focused]);

  const onKeyDown = (ev: KeyboardEvent) => {
    const el = ev.currentTarget as HTMLInputElement;
    if (ev.keyCode === 13 || ev.key === 'Enter') {
      ev.preventDefault();
      el.blur();
      if (props.onEnter) props.onEnter();
    } else if (ev.keyCode === 461 || ev.key === 'Escape' || ev.key === 'GoBack') {
      // Back while typing only leaves the field; it must not close the screen.
      ev.preventDefault();
      ev.stopPropagation();
      el.blur();
    }
  };

  return (
    <label class="field">
      <span class="field-label">{props.label}</span>
      {/* The focus ring is a pseudo-element, which an <input> cannot have: the box wears it. */}
      <span class={focused ? 'field-box focused' : 'field-box'}>
      <input
        ref={(el: HTMLInputElement | null) => { (ref as any).current = el; }}
        class={focused ? 'field-input focused' : 'field-input'}
        // Preact's typings narrow `type` per input variant; these four are all plain text inputs.
        type={props.type as 'text'}
        value={props.value}
        onInput={(ev) => props.onInput((ev.currentTarget as HTMLInputElement).value)}
        onKeyDown={onKeyDown}
        autoComplete={props.autoComplete || 'off'}
        autoCapitalize="off"
        spellcheck={false}
        disabled={props.disabled}
      />
      </span>
    </label>
  );
}
