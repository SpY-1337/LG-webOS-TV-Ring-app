// A fake HueApi (the app side of the luna calls) for the trigger and screen tests.
import { vi } from 'vitest';
import type { HueApi } from '../../src/hue/hueClient';

export function fakeApi() {
  const runs: Array<(v: unknown) => void> = [];
  const keeps: Array<{ bridge: unknown; stopped: boolean }> = [];
  const api = {
    discover: vi.fn(async (): Promise<any> => []),
    pair: vi.fn(async (_ip: string): Promise<any> => ({ status: 'waiting' })),
    groups: vi.fn(async (_b: unknown): Promise<any> => []),
    breathe: vi.fn((_b: unknown, _ids: string[], _o?: any): Promise<any> => new Promise<any>((r) => { runs.push(r); })),
    claim: vi.fn(async (_b: unknown, _tv: string, _force?: boolean): Promise<any> => ({ status: 'mine' })),
    release: vi.fn(async (_b: unknown, _tv: string): Promise<any> => ({ status: 'released' })),
    forget: vi.fn(async (_b: unknown): Promise<any> => ({ deleted: 0 })),
    relocate: vi.fn(async (_b: unknown): Promise<string | null> => null),
    keepAlive: vi.fn((b: unknown) => {
      const k = { bridge: b, stopped: false };
      keeps.push(k);
      return () => { k.stopped = true; };
    }),
  };
  return { api: api as unknown as HueApi & typeof api, runs, keeps };
}
