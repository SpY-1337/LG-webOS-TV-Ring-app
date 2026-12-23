import { useEffect, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { Button } from '../ui/Button';
import { CameraCard } from '../ui/CameraCard';
import { Icon } from '../ui/Icon';
import { cascade } from '../ui/motion';
import { useRouter } from '../ui/router';

import { SNAPSHOT_REFRESH_MS } from '../ring/snapshots';
export const DEVICES_REFRESH_MS = 300_000;

/** Ring-style home: a top bar, then each location's cameras as snapshot tiles, 4 per row. */
export function Dashboard(props: { active: boolean }) {
  const { locations, cameras, snapshots, reloadDevices } = useApp();
  const router = useRouter();
  const [, setTick] = useState(0);

  // Only while on top: a covered Dashboard would re-render and repoint its hidden <img> tags for
  // every new snapshot. Coming back on top catches up with whatever arrived meanwhile.
  useEffect(() => {
    if (!props.active) return;
    const off = snapshots.subscribe(() => setTick((n) => n + 1));
    setTick((n) => n + 1);
    return off;
  }, [props.active, snapshots]);

  const ids = cameras.map((c) => c.id);
  const idKey = ids.join(',');
  useEffect(() => {
    if (!props.active || ids.length === 0) return;
    const go = () => { snapshots.refresh(ids).catch(() => {}); };
    go();
    const t = setInterval(go, SNAPSHOT_REFRESH_MS);
    return () => clearInterval(t);
  }, [props.active, idKey, snapshots]);

  // Battery, Wi-Fi and privacy cover change slowly: refresh the devices now and then.
  useEffect(() => {
    if (!props.active) return;
    const t = setInterval(() => {
      try {
        Promise.resolve(reloadDevices()).catch(() => {}); // e.g. rate-limited: skip this tick
      } catch (e) {
        // skip this tick
      }
    }, DEVICES_REFRESH_MS);
    return () => clearInterval(t);
  }, [props.active, reloadDevices]);

  const showHeaders = locations.length >= 2;
  const firstId = cameras.length ? cameras[0].id : null;
  /** Running card index across locations, for the cascade. */
  let n = 0;

  return (
    <div class="dash">
      <div class="dash-bar">
        <Icon name="ringLogo" class="dash-logo" />
        <div class="dash-bar-btns">
          <Button id="dash-multiview" label="Multi-view" icon="gridViewOutline" onOk={() => router.push({ name: 'multiviewChoice' })} />
          <Button id="dash-history" label="History" icon="alerts" onOk={() => router.push({ name: 'history' })} />
          <Button id="dash-settings" label="Settings" icon="settingsGear" onOk={() => router.push({ name: 'settings' })} />
        </div>
      </div>
      <div class="dash-body">
        {locations.map((l) => (
          <section key={l.id} class="dash-loc">
            {showHeaders && <h2 class="loc-head">{l.name}</h2>}
            <div class="cam-grid">
              {l.cameras.map((c) => {
                const fx = cascade(n++);
                return (
                  <div key={c.id} class={'cam-cell ' + fx.class} style={fx.style}>
                    <CameraCard
                      camera={c}
                      snapshot={snapshots.get(c.id)}
                      snapshotFailed={snapshots.hasFailed(c.id)}
                      autoFocus={c.id === firstId}
                      onOk={() => router.push({ name: 'live', cameraId: c.id })}
                    />
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
