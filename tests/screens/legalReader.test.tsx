// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { useEffect } from 'preact/hooks';
import { afterEach, beforeEach, vi } from 'vitest';
import { LegalReader } from '../../src/screens/LegalReader';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { ScreenStack, useRouter } from '../../src/ui/router';
import { Settings } from '../../src/screens/Settings';
import { TERMS } from '../../src/legal/terms';
import { afterExit, afterPress } from '../motionHelpers';

beforeEach(() => { localStorage.clear(); vi.stubGlobal('__FLAVOR__', 'modern'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// Task 19: a click (OK) squashes for 90 ms before its action; Back's screen exits for 150 ms.
const key = async (code: number) => { act(() => { fireEvent.keyDown(document, { keyCode: code }); }); if (code === BACK) await afterExit(); };
const click = async (el: Element) => { act(() => { fireEvent.click(el); }); await afterPress(); };
const DOWN = 40;
const UP = 38;
const BACK = 461;

function Opener(props: { doc: 'terms' | 'privacy' }) {
  const r = useRouter();
  useEffect(() => { r.push({ name: 'legal', doc: props.doc }); }, []);
  return null;
}

function mount(doc: 'terms' | 'privacy') {
  return render(
    <ScreenStack
      initial={{ name: 'settings' }}
      render={(route, active) => (route.name === 'legal' ? <LegalReader active={active} doc={route.doc} /> : <div />)}
    >
      <Opener doc={doc} />
    </ScreenStack>,
  );
}

describe('LegalReader', () => {
  it('renders the 21.x headings as h3 and section 21 as h2', () => {
    const r = mount('terms');
    expect(r.container.querySelectorAll('h3.legal-h3').length).toBe(9);
    expect(r.getByText('21.9 Reservation of Rights').tagName).toBe('H3');
    expect(r.getByText(/^21\. Intellectual Property/).tagName).toBe('H2');
  });
  it('renders the version, effective date and the blocks', () => {
    const r = mount('terms');
    const meta = r.container.querySelector('.legal-meta')!.textContent!;
    expect(meta).toContain('Version 1.1');
    expect(meta).toContain('23 October 2026');
    expect(r.getByText('6. Limitation of Liability')).toBeTruthy();
    expect(r.container.querySelectorAll('.legal-body > *').length).toBe(TERMS.blocks.length);
  });

  it('scrolls 80% of the viewport on Down and back on Up', async () => {
    const r = mount('terms');
    const body = r.container.querySelector('.legal-scroll') as HTMLElement;
    Object.defineProperty(body, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(body, 'scrollHeight', { value: 5000, configurable: true });
    await key(DOWN);
    expect(body.scrollTop).toBe(400);
    await key(DOWN);
    expect(body.scrollTop).toBe(800);
    await key(UP);
    expect(body.scrollTop).toBe(400);
  });

  it('Back pops the reader', async () => {
    const r = mount('privacy');
    expect(r.getByText('PRIVACY NOTICE')).toBeTruthy();
    await key(BACK);
    expect(r.queryByText('PRIVACY NOTICE')).toBeNull();
  });
});

describe('Settings legal rows', () => {
  it('open the reader for each document', async () => {
    const ctx = { client: {}, locations: [], cameras: [] } as unknown as AppContextValue;
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack
          initial={{ name: 'settings' }}
          render={(route, active) => (route.name === 'legal' ? <LegalReader active={active} doc={route.doc} /> : <Settings active={active} />)}
        />
      </AppContext.Provider>,
    );
    await click(r.getByText('Terms of Service'));
    expect(r.getByText('TERMS OF SERVICE & LIABILITY DISCLAIMER')).toBeTruthy();
    await key(BACK);
    await click(r.getByText('Privacy Notice'));
    expect(r.getByText('PRIVACY NOTICE')).toBeTruthy();
  });
});
