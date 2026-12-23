import { useEffect, useRef, useState } from 'preact/hooks';
import { cancelLogin as oauthCancelLogin, submitCode as oauthSubmitCode } from '../ring/oauth';
import type { LoginResult } from '../ring/oauth';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { TextField } from '../ui/TextField';
import { useBackHandler } from '../ui/focus/FocusProvider';
import { useRouter } from '../ui/router';
import { Cascade } from '../ui/Cascade';

export const MSG_NO_CODE = 'Enter the code.';
const MSG_FAILED = 'Something went wrong. Try again.';

export interface TwoFactorProps {
  active: boolean;
  /** Ring's instruction, e.g. "Enter the code sent to … by text message." */
  prompt: string;
  onLoggedIn: () => void;
  submitCode?: (code: string) => Promise<LoginResult>;
  cancelLogin?: () => void;
}

/** The verification code step. Back abandons the login and returns to the email form. */
export function TwoFactor(props: TwoFactorProps) {
  const router = useRouter();
  const [prompt, setPrompt] = useState(props.prompt);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const send = (value: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    (props.submitCode || oauthSubmitCode)(value).then(
      (r) => {
        if (!mounted.current) return;
        setBusy(false);
        if (r.kind === 'ok') {
          props.onLoggedIn();
        } else if (r.kind === 'needs2fa') {
          setPrompt(r.prompt);
          setCode('');
        } else {
          setError(r.message);
          setCode('');
        }
      },
      () => {
        if (!mounted.current) return;
        setBusy(false);
        setError(MSG_FAILED);
      },
    );
  };
  const verify = () => {
    const c = code.trim();
    if (!c) setError(MSG_NO_CODE);
    else send(c);
  };

  useBackHandler(() => {
    (props.cancelLogin || oauthCancelLogin)();
    router.pop();
  });

  return (
    <div class="auth">
      <Icon name="ringLogo" class="auth-logo" />
      <h1 class="auth-title">Verification code</h1>
      <p class="auth-prompt">{prompt}</p>
      <form
        class="auth-form"
        onSubmit={(ev) => {
          ev.preventDefault();
          verify();
        }}
      >
        <Cascade i={0}>
          <TextField id="code-input" label="Code" type="tel" autoComplete="one-time-code" autoFocus value={code} onInput={setCode} onEnter={verify} disabled={busy} />
        </Cascade>
        <Cascade i={1}>
          <Button id="code-submit" label={busy ? 'Checking…' : 'Verify'} primary disabled={busy} onOk={verify} />
        </Cascade>
        <Cascade i={2}>
          <Button id="code-resend" label="Send a new code" disabled={busy} onOk={() => send('')} />
        </Cascade>
      </form>
      <p class="auth-error" role="alert">{error}</p>
    </div>
  );
}
