import { Button } from '../ui/Button';
import { CornerGlow } from '../ui/CornerGlow';
import { Icon } from '../ui/Icon';
import { FocusProvider } from '../ui/focus/FocusProvider';

/** Shown while the saved login is checked and the cameras load; `error` offers "Try again". */
export function Loading(props: { error: string | null; onRetry: () => void }) {
  return (
    <div class="screen screen-enter" data-route="loading">
      <CornerGlow />
      <FocusProvider>
        <div class="auth">
          <Icon name="ringLogo" class="auth-logo" />
          {props.error ? (
            <div class="loading-error">
              <p class="auth-error" role="alert">{props.error}</p>
              <Button id="loading-retry" label="Try again" primary autoFocus onOk={props.onRetry} />
            </div>
          ) : (
            <p class="loading-text">Connecting to Ring…</p>
          )}
        </div>
      </FocusProvider>
    </div>
  );
}
