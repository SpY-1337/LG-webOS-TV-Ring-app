import { fetchLocations, offersMove } from '../../src/ring/devices';
import { RingHttpError } from '../../src/ring/types';

const DEVICES = 'https://api.ring.com/clients_api/ring_devices';
const LOCATIONS = 'https://api.ring.com/devices/v1/locations';

function cam(over: Record<string, unknown> = {}) {
  return { id: 1, description: 'cam', kind: 'lpd_v2', location_id: 'L1', battery_life: null, alerts: { connection: 'online' }, settings: { live_view_disabled: false, video_settings: { encryption_enabled: false } }, ...over };
}

function client(devices: unknown, locations: unknown | Error) {
  return {
    request: vi.fn(async (url: string) => {
      if (url === DEVICES) return devices;
      if (url === LOCATIONS) {
        if (locations instanceof Error) throw locations;
        return locations;
      }
      throw new Error('unexpected ' + url);
    }),
  } as any;
}

const LOCS = { user_locations: [{ location_id: 'L1', name: 'Home' }] };

async function one(c: Record<string, unknown>, group = 'doorbots') {
  const res = await fetchLocations(client({ [group]: [cam(c)] }, LOCS));
  return res[0].cameras[0];
}

describe('fetchLocations', () => {
  it('maps kinds to icons and doorbell flag', async () => {
    const d = await one({ kind: 'lpd_v2' });
    expect(d.isDoorbell).toBe(true);
    expect(d.iconName).toBe('alerts');
    expect((await one({ kind: 'spotlightw_v2' }, 'stickup_cams')).iconName).toBe('spotlight');
    expect((await one({ kind: 'stickup_cam_mini_v2' }, 'stickup_cams')).iconName).toBe('stickupCam');
    const m = await one({ kind: 'mystery_cam_v9' }, 'stickup_cams');
    expect(m.iconName).toBe('camera');
    expect(m.isDoorbell).toBe(false);
  });

  it('maps status fields', async () => {
    expect((await one({ alerts: { connection: 'offline' } })).online).toBe(false);
    expect((await one({ battery_life: null })).batteryLife).toBeNull();
    expect((await one({ battery_life: '' })).batteryLife).toBeNull();
    expect((await one({ battery_life: '87' })).batteryLife).toBe(87);
    expect((await one({ settings: { live_view_disabled: true } })).liveViewDisabled).toBe(true);
    expect((await one({ settings: { video_settings: { encryption_enabled: true } } })).encrypted).toBe(true);
  });

  it('maps the siren: present only when Ring sends siren_status', async () => {
    const none = await one({}, 'stickup_cams');
    expect(none.hasSiren).toBe(false);
    expect(none.sirenSecondsRemaining).toBe(0);
    const s = await one({ siren_status: { seconds_remaining: 0 } }, 'stickup_cams');
    expect(s.hasSiren).toBe(true);
    expect(s.sirenSecondsRemaining).toBe(0);
    expect((await one({ siren_status: { seconds_remaining: 17 } }, 'stickup_cams')).sirenSecondsRemaining).toBe(17);
    expect((await one({ siren_status: {} }, 'stickup_cams')).hasSiren).toBe(true);
  });

  it('maps motionAlerts from subscribed_motions only when boolean', async () => {
    expect((await one({ subscribed_motions: true })).motionAlerts).toBe(true);
    expect((await one({ subscribed_motions: false })).motionAlerts).toBe(false);
    expect((await one({})).motionAlerts).toBeNull();
    expect((await one({ subscribed_motions: 'true' })).motionAlerts).toBeNull();
    expect((await one({ subscribed_motions: null })).motionAlerts).toBeNull();
  });

  it('maps snoozeSecondsLeft from either carrier, 0 when absent or malformed', async () => {
    expect((await one({ motion_snooze: { temporary: { seconds_left: 59 } } })).snoozeSecondsLeft).toBe(59);
    expect((await one({ snooze_settings: [{ event_type: 'motion', seconds_left: 59 }] })).snoozeSecondsLeft).toBe(59);
    expect((await one({ snooze_settings: [{ event_type: 'ding', seconds_left: 5 }, { event_type: 'motion', seconds_left: 40 }] })).snoozeSecondsLeft).toBe(40);
    expect((await one({ motion_snooze: { temporary: { seconds_left: 10 } }, snooze_settings: [{ event_type: 'motion', seconds_left: 99 }] })).snoozeSecondsLeft).toBe(10);
    expect((await one({ motion_snooze: null, snooze_settings: null })).snoozeSecondsLeft).toBe(0);
    expect((await one({})).snoozeSecondsLeft).toBe(0);
    expect((await one({ motion_snooze: { temporary: {} } })).snoozeSecondsLeft).toBe(0);
    expect((await one({ motion_snooze: { temporary: { seconds_left: 'x' } } })).snoozeSecondsLeft).toBe(0);
    expect((await one({ motion_snooze: { temporary: { seconds_left: -3 } } })).snoozeSecondsLeft).toBe(0);
    expect((await one({ snooze_settings: [{ event_type: 'ding', seconds_left: 5 }] })).snoozeSecondsLeft).toBe(0);
    expect((await one({ snooze_settings: 'bad' })).snoozeSecondsLeft).toBe(0);
  });

  it('maps light from led_status: on / off, anything else null', async () => {
    expect((await one({ led_status: 'on' })).light).toBe('on');
    expect((await one({ led_status: 'off' })).light).toBe('off');
    expect((await one({})).light).toBeNull();
    expect((await one({ led_status: 'auto' })).light).toBeNull();
    expect((await one({ led_status: true })).light).toBeNull();
  });

  it('hasBattery: only real battery cameras', async () => {
    const hb = async (over: Record<string, unknown>) => (await one(over, 'stickup_cams')).hasBattery;
    expect(await hb({ kind: 'stickup_cam_v4', battery_life: 76 })).toBe(true);
    expect(await hb({ kind: 'stickup_cam_mini', battery_life: 100, settings: { power_mode: 'wired' } })).toBe(false);
    expect(await hb({ kind: 'spotlightw_v2', battery_life: 100 })).toBe(false);
    expect(await hb({ kind: 'lpd_v2', battery_life: null })).toBe(false);
    expect(await hb({ kind: 'floodlight_v1', battery_life: 90 })).toBe(false);
    expect(await hb({ kind: 'cocoa_floodlight', battery_life: 90 })).toBe(false);
    expect(await hb({ kind: 'hp_cam_v1', battery_life: 90 })).toBe(false);
    expect(await hb({ kind: 'stickup_cam_elite', battery_life: 90 })).toBe(false);
    expect(await hb({ kind: 'stickup_cam_lunar_wired', battery_life: 90 })).toBe(false);
    expect(await hb({ kind: 'stickup_cam_v4', battery_life: 76, settings: { power_mode: 'battery' } })).toBe(true);
  });

  it('marks shared cameras', async () => {
    expect((await one({}, 'authorized_doorbots')).shared).toBe(true);
    expect((await one({})).shared).toBe(false);
  });

  it('sorts locations by name, doorbells first then by name', async () => {
    const res = await fetchLocations(client(
      { doorbots: [cam({ id: 1, description: 'zdoor', location_id: 'B' })], stickup_cams: [cam({ id: 2, description: 'acam', kind: 'x', location_id: 'B' }), cam({ id: 3, description: 'bcam', kind: 'x', location_id: 'B' })], chimes: [cam({ id: 9 })] },
      { user_locations: [{ location_id: 'B', name: 'Zed' }, { location_id: 'A', name: 'Alpha' }] },
    ));
    expect(res.map((l) => l.name)).toEqual(['Alpha', 'Zed']);
    expect(res[1].cameras.map((c) => c.id)).toEqual([1, 2, 3]);
  });

  it('falls back to one Home location when locations fails', async () => {
    const res = await fetchLocations(client(
      { doorbots: [cam({ id: 1, location_id: 'Q' })], stickup_cams: [cam({ id: 2, kind: 'x', location_id: 'R' })] },
      new RingHttpError(500, 'x'),
    ));
    expect(res).toHaveLength(1);
    expect(res[0].name).toBe('Home');
    expect(res[0].cameras).toHaveLength(2);
  });
});

describe('fetchLocations signal and privacy cover', () => {
  it('reads health.rssi and category', async () => {
    const c = await one({ health: { rssi: -52, rssi_category: 'good' } });
    expect(c.signal).toEqual({ rssi: -52, level: 'strong' });
    expect((await one({ health: { rssi: -62, rssi_category: 'good' } })).signal.level).toBe('medium');
    expect((await one({ health: { rssi_category: 'very_poor' } })).signal).toEqual({ rssi: null, level: 'poor' });
    expect((await one({})).signal).toEqual({ rssi: null, level: null });
  });
  it('maps the privacy cover from alerts or health', async () => {
    expect((await one({ alerts: { connection: 'online', privacy_cover_enabled: true } })).privacyCover).toBe(true);
    expect((await one({ health: { privacy_cover_enabled: true } })).privacyCover).toBe(true);
    expect((await one({ alerts: { connection: 'online', privacy_cover_enabled: false } })).privacyCover).toBe(false);
    expect((await one({})).privacyCover).toBe(false);
  });
});

/*
 * Task 2: capabilities and health. Shapes follow Task 1's sanitized ring_devices inventory
 * (docs/superpowers/notes/2026-10-28-signal-spike.md); ids and names are made up.
 */
const PTZ_RPCS = ['PTZ.Calibrate', 'PTZ.Get', 'PTZ.Pan.Continuous', 'PTZ.Pan.Step', 'PTZ.Set', 'PTZ.Tilt.Continuous', 'PTZ.Tilt.Step'];
function mini(over: Record<string, unknown> = {}, health: Record<string, unknown> = {}, features: Record<string, unknown> = {}) {
  return {
    kind: 'stickup_cam_mini_v2',
    battery_life: 100,
    firmware_version: 'Up to Date',
    alerts: { connection: 'online' },
    settings: { power_mode: 'wired', live_view_disabled: false, video_settings: { encryption_enabled: false } },
    features: { ptz_setup_complete: false, ...features },
    health: {
      connected: true, rssi: -48, rssi_category: 'good', wifi_name: 'HomeNet', firmware_version: 'cam-1.2.3',
      ac_power: 0, external_connection: false, battery_percentage_category: 'unknown', supported_rpc_commands: [], ...health,
    },
    ...over,
  };
}
const ptz = (setup: boolean) => mini({ kind: 'stickup_cam_mini_ptz_v1' }, { supported_rpc_commands: PTZ_RPCS, ptz_connected: 'emperor' }, { ptz_setup_complete: setup });

describe('fetchLocations capabilities (canMove)', () => {
  it('a pan/tilt camera with setup complete can move', async () => {
    expect((await one(ptz(true), 'stickup_cams')).canMove).toBe(true);
  });
  it('a pan/tilt camera with setup unfinished can still move (owner ruling)', async () => {
    expect((await one(ptz(false), 'stickup_cams')).canMove).toBe(true);
  });
  it('a non-pan/tilt mini carrying ptz_setup_complete cannot move', async () => {
    expect((await one(mini({}, {}, { ptz_setup_complete: false }), 'stickup_cams')).canMove).toBe(false);
    expect((await one(mini({}, {}, { ptz_setup_complete: true }), 'stickup_cams')).canMove).toBe(false);
  });
  it('the ptz kind alone is enough (no health or features)', async () => {
    expect((await one({ kind: 'stickup_cam_mini_ptz_v1' }, 'stickup_cams')).canMove).toBe(true);
    expect((await one({ kind: 'some_future_PTZ_cam' }, 'stickup_cams')).canMove).toBe(true);
  });
  it('a pan/tilt step command in Ring health data is a feature signal on its own', async () => {
    expect((await one(mini({ kind: 'new_cam_v9' }, { supported_rpc_commands: ['PTZ.Pan.Step'] }), 'stickup_cams')).canMove).toBe(true);
    expect((await one(mini({ kind: 'new_cam_v9' }, { supported_rpc_commands: ['PTZ.Tilt.Step'] }), 'stickup_cams')).canMove).toBe(true);
    expect((await one(mini({ kind: 'new_cam_v9' }, { supported_rpc_commands: ['Other.Thing'] }), 'stickup_cams')).canMove).toBe(false);
    expect((await one(mini({ kind: 'new_cam_v9' }, { supported_rpc_commands: 'PTZ.Pan.Step' }), 'stickup_cams')).canMove).toBe(false);
  });
  it('Move is offered only on a camera this account owns: shared (authorized_doorbots) keeps canMove but gets no Move', async () => {
    const own = await one(mini({ kind: 'new_cam_v9' }, { supported_rpc_commands: ['PTZ.Pan.Step'] }), 'doorbots');
    const shared = await one(mini({ kind: 'new_cam_v9' }, { supported_rpc_commands: ['PTZ.Pan.Step'] }), 'authorized_doorbots');
    expect([own.canMove, own.shared, offersMove(own)]).toEqual([true, false, true]);
    expect([shared.canMove, shared.shared, offersMove(shared)]).toEqual([true, true, false]);
    expect(offersMove(await one(ptz(true), 'stickup_cams'))).toBe(true);
    expect(offersMove(await one({ kind: 'lpd_v2' }))).toBe(false);
  });
  it('doorbells, spotlights and unknown kinds cannot move', async () => {
    expect((await one({ kind: 'lpd_v2' })).canMove).toBe(false);
    expect((await one({ kind: 'spotlightw_v2' }, 'stickup_cams')).canMove).toBe(false);
    expect((await one({ kind: '' }, 'stickup_cams')).canMove).toBe(false);
  });
});

describe('fetchLocations model', () => {
  it('names the account kinds a public source maps exactly (python-ring-doorbell)', async () => {
    expect((await one({ kind: 'stickup_cam_mini_ptz_v1' }, 'stickup_cams')).model).toBe('Pan-Tilt Indoor Cam');
    expect((await one({ kind: 'stickup_cam_mini_v2' }, 'stickup_cams')).model).toBe('Indoor Cam (2nd Gen)');
    expect((await one({ kind: 'lpd_v2' })).model).toBe('Doorbell Pro');
  });
  it('shows an unsourced kind as itself (spotlightw_v2 has no fixed name upstream)', async () => {
    expect((await one({ kind: 'spotlightw_v2' }, 'stickup_cams')).model).toBe('spotlightw_v2');
  });
  it('shows the raw kind when not in the table, and null when there is no kind', async () => {
    expect((await one({ kind: 'mystery_cam_v9' }, 'stickup_cams')).model).toBe('mystery_cam_v9');
    expect((await one({ kind: undefined }, 'stickup_cams')).model).toBeNull();
    expect((await one({ kind: '' }, 'stickup_cams')).model).toBeNull();
  });
});

describe('fetchLocations health', () => {
  it('maps a wired pan/tilt mini', async () => {
    const c = await one(ptz(false), 'stickup_cams');
    expect(c.health).toEqual({
      // battery_life is 100 on wired minis: not a battery reading.
      battery: null,
      power: 'wired',
      wifi: { rssi: -48, network: 'HomeNet' },
      firmware: 'cam-1.2.3',
      online: true,
    });
  });
  it('maps a battery camera', async () => {
    const c = await one({ kind: 'stickup_cam_v4', battery_life: 76, settings: { power_mode: 'battery' }, health: { rssi: -71, wifi_name: 'Garden', firmware_version: 'cam-9', connected: true }, alerts: { connection: 'offline' } }, 'stickup_cams');
    expect(c.health).toEqual({ battery: 76, power: 'battery', wifi: { rssi: -71, network: 'Garden' }, firmware: 'cam-9', online: false });
  });
  it('a battery camera without power_mode keeps its level, but power is not reported', async () => {
    const c = await one({ kind: 'stickup_cam_v4', battery_life: '64', settings: {} }, 'stickup_cams');
    expect(c.health.battery).toBe(64);
    expect(c.health.power).toBeNull();
  });
  it('power: only an explicit power_mode counts; ac_power, external_connection and the kind do not', async () => {
    // Spotlight Cam Wired and the doorbell carry no power_mode: not reported, not guessed.
    expect((await one({ kind: 'spotlightw_v2', battery_life: 100, settings: {}, health: { ac_power: 0, external_connection: false } }, 'stickup_cams')).health.power).toBeNull();
    expect((await one({ kind: 'lpd_v2', settings: {}, health: { ac_power: 0, external_connection: false } })).health.power).toBeNull();
    expect((await one({ kind: 'x', settings: { power_mode: 'solar' } }, 'stickup_cams')).health.power).toBe('solar');
    expect((await one({ kind: 'x', settings: { power_mode: 'mains_maybe' } }, 'stickup_cams')).health.power).toBeNull();
  });
  it('battery_life on a known wired kind is not a reading', async () => {
    expect((await one({ kind: 'spotlightw_v2', battery_life: 100, settings: {} }, 'stickup_cams')).health.battery).toBeNull();
  });
  it('missing fields become null, never false or a default', async () => {
    const c = await one({ kind: 'mystery_cam_v9', battery_life: undefined, alerts: undefined, settings: undefined, health: undefined, firmware_version: undefined }, 'stickup_cams');
    expect(c.health).toEqual({ battery: null, power: null, wifi: { rssi: null, network: null }, firmware: null, online: null });
  });
  it('ignores values of the wrong type and empty strings', async () => {
    const c = await one({ kind: 'x', firmware_version: '', alerts: { connection: 'weird' }, health: { rssi: 'strong', wifi_name: '', firmware_version: 7, connected: 'yes' } }, 'stickup_cams');
    expect(c.health.wifi).toEqual({ rssi: null, network: null });
    expect(c.health.firmware).toBeNull();
    expect(c.health.online).toBeNull();
  });
  it('online: alerts.connection first, then health.connected', async () => {
    expect((await one({ alerts: { connection: 'online' }, health: { connected: false } })).health.online).toBe(true);
    expect((await one({ alerts: { connection: 'offline' }, health: { connected: true } })).health.online).toBe(false);
    expect((await one({ alerts: {}, health: { connected: false } })).health.online).toBe(false);
    expect((await one({ alerts: {}, health: { connected: true } })).health.online).toBe(true);
  });
  it('firmware: health.firmware_version first, then the top-level value as reported', async () => {
    expect((await one({ firmware_version: 'cam-0.1', health: {} })).health.firmware).toBe('cam-0.1');
    expect((await one({ firmware_version: 'cam-0.1', health: { firmware_version: 'cam-0.2' } })).health.firmware).toBe('cam-0.2');
  });
});
