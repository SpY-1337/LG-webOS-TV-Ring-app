import { setSiren } from '../../src/ring/siren';
import { RingHttpError } from '../../src/ring/types';

describe('setSiren', () => {
  it('PUTs siren_on / siren_off for the camera', async () => {
    const request = vi.fn(async () => ({}));
    await setSiren({ request } as any, 42, true);
    await setSiren({ request } as any, 42, false);
    expect(request).toHaveBeenNthCalledWith(1, 'https://api.ring.com/clients_api/doorbots/42/siren_on', { method: 'PUT' });
    expect(request).toHaveBeenNthCalledWith(2, 'https://api.ring.com/clients_api/doorbots/42/siren_off', { method: 'PUT' });
  });

  it('rejects when Ring rejects', async () => {
    const request = vi.fn(async () => { throw new RingHttpError(500, 'x'); });
    await expect(setSiren({ request } as any, 1, true)).rejects.toBeInstanceOf(RingHttpError);
  });
});
