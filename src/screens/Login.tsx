import { useEffect, useRef, useState } from 'preact/hooks';
import { startLogin as oauthStartLogin } from '../ring/oauth';
import type { LoginResult } from '../ring/oauth';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { TextField } from '../ui/TextField';
import { Cascade } from '../ui/Cascade';
import { useRouter } from '../ui/router';

export const MSG_MISSING = 'Enter your email address and password.';
export const MSG_FAILED = 'Something went wrong. Try again.';

export interface LoginProps {
  active: boolean;
  /** Called once Ring has accepted the login (the refresh token is saved). */
  onLoggedIn: () => void;
  startLogin?: (email: string, password: string) => Promise<LoginResult>;
}

/** Email and password, typed with LG's on-screen keyboard. The password is never kept. */
export function Login(props: LoginProps) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const submit = () => {
    if (busy) return;
    const e = email.trim();
    if (!e || !password) {
      setError(MSG_MISSING);
      return;
    }
    const pw = password;
    setPassword('');
    setBusy(true);
    setError('');
    (props.startLogin || oauthStartLogin)(e, pw).then(
      (r) => {
        if (!mounted.current) return;
        setBusy(false);
        if (r.kind === 'ok') props.onLoggedIn();
        else if (r.kind === 'needs2fa') router.push({ name: 'twoFactor', prompt: r.prompt });
        else setError(r.message);
      },
      () => {
        if (!mounted.current) return;
        setBusy(false);
        setError(MSG_FAILED);
      },
    );
  };

  return (
    <div class="auth">
      <Icon name="ringLogo" class="auth-logo" />
      <h1 class="auth-title">Log in to Ring</h1>
      <form
        class="auth-form"
        onSubmit={(ev) => {
          ev.preventDefault();
          submit();
        }}
      >
        <Cascade i={0}>
          <TextField id="login-email" label="Email address" type="email" autoComplete="username" autoFocus value={email} onInput={setEmail} disabled={busy} />
        </Cascade>
        <Cascade i={1}>
          <TextField id="login-password" label="Password" type="password" autoComplete="current-password" value={password} onInput={setPassword} onEnter={submit} disabled={busy} />
        </Cascade>
        <Cascade i={2}>
          <Button id="login-submit" label={busy ? 'Logging in…' : 'Log in'} primary disabled={busy} onOk={submit} />
        </Cascade>
      </form>
      <p class="auth-error" role="alert">{error}</p>
    </div>
  );
}
