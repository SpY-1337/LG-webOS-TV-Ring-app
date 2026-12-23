import { Button } from './Button';
import { FocusProvider } from './focus/FocusProvider';

/**
 * A Yes/No question over the current screen, with its own focus scope. "No" is focused first so
 * an accidental OK never does the destructive thing; Back means No.
 */
export function ConfirmDialog(props: { message: string; active?: boolean; onAnswer: (yes: boolean) => void }) {
  return (
    <div class="dialog-scrim" role="dialog" aria-modal="true">
      <FocusProvider active={props.active !== false} onBack={() => props.onAnswer(false)}>
        <div class="dialog">
          <p class="dialog-message">{props.message}</p>
          <div class="dialog-buttons">
            <Button id="dialog-yes" label="Yes" onOk={() => props.onAnswer(true)} />
            <Button id="dialog-no" label="No" autoFocus onOk={() => props.onAnswer(false)} />
          </div>
        </div>
      </FocusProvider>
    </div>
  );
}
