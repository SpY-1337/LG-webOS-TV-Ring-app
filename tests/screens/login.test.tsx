// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, vi } from 'vitest';
import { ScreenStack } from '../../src/ui/router';
import type { Route } from '../../src/ui/router';
import { Login } from '../../src/screens/Login';
import { TwoFactor } from '../../src/screens/TwoFactor';
import type { LoginResult } from '../../src/ring/oauth';
import { afterEnter, afterExit, afterPress } from '../motionHelpers';

afterEach(cleanup);

const flush = () => act(async () => {});

const key = (keyCode: number, k: string, target: EventTarget = document) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: k });
  Object.defineProperty(e, 'keyCode', { value: keyCode });
  act(() => { target.dispatchEvent(e); });
  return e;
};

interface Fakes {
  startLogin: any;
  submitCode: any;
  cancelLogin: any;
  onLoggedIn: any;
}

function setup(first: LoginResult, code: LoginResult = { kind: 'ok' }, initial: Route = { name: 'login' }) {
  const f: Fakes = {
    startLogin: vi.fn(async () => first),
    submitCode: vi.fn(async () => code),
    cancelLogin: vi.fn(),
    onLoggedIn: vi.fn(),
  };
  const r = render(
    <ScreenStack
      initial={initial}
      render={(route, active) =>
        route.name === 'twoFactor' ? (
          <TwoFactor active={active} prompt={route.prompt} onLoggedIn={f.onLoggedIn} submitCode={f.submitCode} cancelLogin={f.cancelLogin} />
        ) : (
          <Login active={active} onLoggedIn={f.onLoggedIn} startLogin={f.startLogin} />
        )
      }
    />,
  );
  const email = r.container.querySelector('input[type="email"]') as HTMLInputElement;
  const password = r.container.querySelector('input[type="password"]') as HTMLInputElement;
  return { r, f, email, password };
}

function fill(input: HTMLInputElement, value: string) {
  input.value = value;
  fireEvent.input(input);
}

async function logIn(s: ReturnType<typeof setup>, email = 'mum@example.co.uk', pw = 'secret') {
  fill(s.email, email);
  fill(s.password, pw);
  fireEvent.click(s.r.getByText('Log in'));
  await afterPress(); // Task 19: the press squash comes first
  await flush();
  await afterEnter(); // and a code screen's entrance, before the form is covered
}

describe('Login', () => {
  it('uses plain email and password inputs so the TV keyboard opens', () => {
    const s = setup({ kind: 'ok' });
    expect(s.email).toBeTruthy();
    expect(s.password).toBeTruthy();
  });

  it('submitting calls startLogin with the email and password, then clears the password', async () => {
    const s = setup({ kind: 'error', message: 'nope' });
    await logIn(s);
    expect(s.f.startLogin).toHaveBeenCalledWith('mum@example.co.uk', 'secret');
    expect(s.password.value).toBe('');
    expect(s.email.value).toBe('mum@example.co.uk');
  });

  it('needs2fa routes to the code screen showing the prompt', async () => {
    const s = setup({ kind: 'needs2fa', prompt: 'Enter the code sent to +44 7700 900123 by text message.' });
    await logIn(s);
    expect(s.r.getByText('Enter the code sent to +44 7700 900123 by text message.')).toBeTruthy();
    expect(s.r.container.querySelector('.screen:not(.screen-covered) input[type="password"]')).toBeNull();
  });

  it('an error result shows its message under the form', async () => {
    const s = setup({ kind: 'error', message: 'Ring did not accept that email and password.' });
    await logIn(s);
    const alert = s.r.getByRole('alert');
    expect(alert.textContent).toBe('Ring did not accept that email and password.');
    const form = s.r.container.querySelector('form') as HTMLElement;
    expect(form.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('ok calls onLoggedIn', async () => {
    const s = setup({ kind: 'ok' });
    await logIn(s);
    expect(s.f.onLoggedIn).toHaveBeenCalledTimes(1);
  });

  it('asks for both fields before calling Ring', async () => {
    const s = setup({ kind: 'ok' });
    fill(s.email, 'mum@example.co.uk');
    fireEvent.click(s.r.getByText('Log in'));
    await afterPress();
    await flush();
    expect(s.f.startLogin).not.toHaveBeenCalled();
    expect(s.r.getByRole('alert').textContent).toBe('Enter your email address and password.');
  });

  it('Enter in the password field submits', async () => {
    const s = setup({ kind: 'ok' });
    fill(s.email, 'mum@example.co.uk');
    fill(s.password, 'secret');
    key(13, 'Enter', s.password);
    await flush();
    expect(s.f.startLogin).toHaveBeenCalledWith('mum@example.co.uk', 'secret');
  });

  it('OK on a field puts the caret in it (opens the on-screen keyboard)', () => {
    const s = setup({ kind: 'ok' });
    expect(s.email.className).toContain('focused');
    key(13, 'Enter');
    expect(document.activeElement).toBe(s.email);
  });
});

describe('Login and code motion (Task 19)', () => {
  it('the Login fields and button cascade in, each with its index', () => {
    const { r } = setup({ kind: 'ok' });
    const items = Array.from(r.container.querySelectorAll('.auth-form > .cascade')) as HTMLElement[];
    expect(items.map((e) => e.style.getPropertyValue('--i'))).toEqual(['0', '1', '2']);
    expect(items[0].querySelector('input[type="email"]')).not.toBeNull();
    expect(items[2].textContent).toBe('Log in');
  });

  it('the code screen cascades its field and buttons too', () => {
    const { r } = setup({ kind: 'ok' }, { kind: 'ok' }, { name: 'twoFactor', prompt: 'Enter the code' });
    const items = Array.from(r.container.querySelectorAll('.auth-form > .cascade')) as HTMLElement[];
    expect(items.map((e) => e.style.getPropertyValue('--i'))).toEqual(['0', '1', '2']);
  });

  it('a field wears its focus ring on a wrapper (an <input> has no ::after)', () => {
    const { email } = setup({ kind: 'ok' });
    const box = email.parentElement as HTMLElement;
    expect(box.className).toContain('field-box');
    expect(box.className).toContain('focused');
    expect(email.className).toContain('focused');
  });
});

describe('TwoFactor', () => {
  function codeSetup(code: LoginResult) {
    const s = setup({ kind: 'needs2fa', prompt: 'Enter the code from your authenticator app.' }, code);
    return s;
  }

  async function toCodeScreen(s: ReturnType<typeof setup>) {
    await logIn(s);
    return s.r.container.querySelector('.screen:not(.screen-covered) input') as HTMLInputElement;
  }

  it('submits the code and finishes the login', async () => {
    const s = codeSetup({ kind: 'ok' });
    const input = await toCodeScreen(s);
    fill(input, ' 123456 ');
    fireEvent.click(s.r.getByText('Verify'));
    await afterPress();
    await flush();
    expect(s.f.submitCode).toHaveBeenCalledWith('123456');
    expect(s.f.onLoggedIn).toHaveBeenCalledTimes(1);
  });

  it('shows a wrong-code message and clears the code', async () => {
    const s = codeSetup({ kind: 'error', message: 'Ring did not accept that code. Check it and try again.' });
    const input = await toCodeScreen(s);
    fill(input, '000000');
    fireEvent.click(s.r.getByText('Verify'));
    await afterPress();
    await flush();
    expect(s.r.getByRole('alert').textContent).toBe('Ring did not accept that code. Check it and try again.');
    expect(input.value).toBe('');
  });

  it('Send a new code asks Ring again and shows the new prompt', async () => {
    const s = codeSetup({ kind: 'needs2fa', prompt: 'Enter the code Ring sent by email.' });
    await toCodeScreen(s);
    fireEvent.click(s.r.getByText('Send a new code'));
    await afterPress();
    await flush();
    expect(s.f.submitCode).toHaveBeenCalledWith('');
    expect(s.r.getByText('Enter the code Ring sent by email.')).toBeTruthy();
  });

  it('Back cancels the half-finished login and returns to the form', async () => {
    const s = codeSetup({ kind: 'ok' });
    await toCodeScreen(s);
    key(461, 'GoBack');
    expect(s.f.cancelLogin).toHaveBeenCalledTimes(1);
    await afterExit(); // Task 19: the code screen plays its exit, then unmounts
    expect(s.r.queryByText('Verify')).toBeNull();
    expect(s.r.getByText('Log in')).toBeTruthy();
  });
});
