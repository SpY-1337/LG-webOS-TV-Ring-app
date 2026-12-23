// @vitest-environment jsdom
import { render, cleanup } from '@testing-library/preact';
import { afterEach } from 'vitest';
import { SignalBadge } from '../../src/ui/SignalBadge';
import { ICONS } from '../../src/ui/icons';

afterEach(cleanup);

describe('SignalBadge', () => {
  it.each([
    ['strong', 'wifi4', 'Wi-Fi: Strong'],
    ['medium', 'wifi2', 'Wi-Fi: Medium'],
    ['poor', 'wifi1', 'Wi-Fi: Poor'],
  ] as const)('%s shows %s and %s', (level, icon, label) => {
    const r = render(<SignalBadge signal={{ rssi: -50, level }} showLabel />);
    expect(r.container.textContent).toContain(ICONS[icon]);
    expect(r.container.textContent).toContain(label);
  });
  it('icon only without showLabel', () => {
    const r = render(<SignalBadge signal={{ rssi: -50, level: 'strong' }} />);
    expect(r.container.textContent).toBe(ICONS.wifi4);
  });
  it('renders nothing for a null level', () => {
    const r = render(<SignalBadge signal={{ rssi: null, level: null }} showLabel />);
    expect(r.container.innerHTML).toBe('');
  });
});
