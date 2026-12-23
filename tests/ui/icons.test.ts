import { ICONS, iconFor } from '../../src/ui/icons';

describe('ICONS', () => {
  it('maps known glyphs', () => {
    expect(ICONS.camera).toBe('');
    expect(ICONS.play).toBe('');
  });
  it('stays within the icon font range', () => {
    expect(Object.values(ICONS).every((c) => c.codePointAt(0)! >= 0xe900 && c.codePointAt(0)! <= 0xeaff)).toBe(true);
  });
});

describe('filled glyphs on focus (Task 19)', () => {
  const cp = (c: string) => c.codePointAt(0)!.toString(16);
  it('uses the APK codepoints', () => {
    expect(cp(ICONS.alertsFilled)).toBe('e9d9');
    expect(cp(ICONS.gridViewOutline)).toBe('ea6f');
    expect(cp(ICONS.settingsGear)).toBe('e910');
  });
  it('swaps to the filled glyph only when focused and only where the font has one', () => {
    expect(iconFor('camera', true)).toBe('cameraFilled');
    expect(iconFor('alerts', true)).toBe('alertsFilled');
    expect(iconFor('gridViewOutline', true)).toBe('gridView');
    expect(iconFor('camera', false)).toBe('camera');
    expect(iconFor('settingsGear', true)).toBe('settingsGear');
  });
});
