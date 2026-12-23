import { describe, it, expect, vi } from 'vitest';
import { DingPoller, DINGS_URL } from '../../src/ring/dings';
import { LoggedOutError, RateLimitedError, RingHttpError } from '../../src/ring/types';
import { makeFakeClock } from '../fakes/fakeClock';

const ding = (id: string, kind = 'ding', cam = 7) => ({ id_str: id, kind, doorbot_id: cam, doorbot_description: 'Front door' });

function setup(responses: Array<unknown | Error>) {
  const clock = makeFakeClock();
  let i = 0;
  const client = {
    request: vi.fn(async (_url: string) => {
      const r = responses[Math.min(i++, responses.length - 1)];
      if (r instanceof Error) throw r;
      return r;
    }),
  };
  const poller = new DingPoller(client as any, { setTimer: clock.setTimer });
  const got: any[] = [];
  poller.onDoorbell((d) => got.push(d));
  return { clock, client, poller, got };
}

describe('DingPoller', () => {
  it('polls the active dings endpoint at once and every 4 s', async () => {
    const { clock, client, poller } = setup([[]]);
    poller.start();
    await clock.flush();
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request.mock.calls[0][0]).toBe(DINGS_URL);
    expect(DINGS_URL).toBe('https://api.ring.com/clients_api/dings/active');
    await clock.advance(3999);
    expect(client.request).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  it('never fires for motion or other kinds', async () => {
    const { clock, poller, got } = setup([[ding('1', 'motion'), ding('2', 'on_demand')]]);
    poller.start();
    await clock.flush();
    expect(got).toEqual([]);
  });

  it('fires a ding once even if it stays in three polls', async () => {
    const { clock, poller, got } = setup([[ding('1')]]);
    poller.start();
    await clock.advance(8000);
    expect(got).toEqual([{ dingId: '1', cameraId: 7, cameraName: 'Front door' }]);
  });

  it('remembers only the last 50 ids', async () => {
    const many = [] as any[];
    for (let i = 0; i < 51; i++) many.push(ding('d' + i));
    const { clock, poller, got } = setup([many, [ding('d0')], [ding('d50')]]);
    poller.start();
    await clock.advance(8000);
    expect(got).toHaveLength(52); // d0 forgotten and fires again, d50 does not
  });

  it('waits 15 s after an error and 60 s after a 429', async () => {
    const { clock, client, poller } = setup([new RingHttpError(500, ''), new RateLimitedError(), []]);
    poller.start();
    await clock.flush();
    await clock.advance(14999);
    expect(client.request).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    expect(client.request).toHaveBeenCalledTimes(2);
    await clock.advance(59999);
    expect(client.request).toHaveBeenCalledTimes(2);
    await clock.advance(1);
    expect(client.request).toHaveBeenCalledTimes(3);
  });

  it('stop cancels the timer and ignores an answer in flight', async () => {
    const { clock, client, poller, got } = setup([[ding('1')]]);
    poller.start();
    await clock.flush();
    poller.stop();
    expect(clock.pending()).toBe(0);
    await clock.advance(20000);
    expect(client.request).toHaveBeenCalledTimes(1);
    const s2 = setup([[ding('9')]]);
    s2.poller.start();
    s2.poller.stop(); // stopped before the answer arrives
    await s2.clock.flush();
    expect(s2.got).toEqual([]);
    expect(s2.clock.pending()).toBe(0);
    expect(got).toHaveLength(1);
  });

  it('stops polling for good on LoggedOutError', async () => {
    const { clock, client, poller } = setup([new LoggedOutError(), []]);
    poller.start();
    await clock.flush();
    expect(clock.pending()).toBe(0);
    await clock.advance(120000);
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('start twice does not double the polling', async () => {
    const { clock, client, poller } = setup([[]]);
    poller.start();
    poller.start();
    await clock.flush();
    expect(client.request).toHaveBeenCalledTimes(1);
  });
});
