// The owner-supplied Philips Hue logo: used when present in assets/hue, words + bulb otherwise.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { spawnSync } from 'node:child_process';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { tmpdir } from 'node:os';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { join } from 'node:path';
import { hueLogo } from '../../build/assets.mjs';

declare const process: { execPath: string };

describe('Hue logo in the build', () => {
  it('finds assets/hue/philips-hue-logo.svg or .png, or nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'ring-hue-'));
    try {
      expect(hueLogo(root)).toBe('');
      mkdirSync(join(root, 'assets', 'hue'), { recursive: true });
      writeFileSync(join(root, 'assets', 'hue', 'philips-hue-logo.png'), 'x');
      expect(hueLogo(root)).toBe('assets/hue/philips-hue-logo.png');
      writeFileSync(join(root, 'assets', 'hue', 'philips-hue-logo.svg'), '<svg/>');
      expect(hueLogo(root)).toBe('assets/hue/philips-hue-logo.svg');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the build ships the logo and points the mark at it', () => {
    const root = mkdtempSync(join(tmpdir(), 'ring-build-'));
    const dir = join(root, 'app');
    try {
      const r = spawnSync(process.execPath, ['build/build.mjs', '--out', dir], { encoding: 'utf8' });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(existsSync(join(dir, 'assets', 'hue', 'philips-hue-logo.png'))).toBe(true);
      expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain('assets/hue/philips-hue-logo.png');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});
