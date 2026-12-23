import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { RingClient } from '../ring/client';
import type { SnapshotCache } from '../ring/snapshots';
import type { Camera, Location } from '../ring/types';

export interface AppContextValue {
  client: RingClient;
  /** Locations in display order, each with its cameras. Empty until the devices are loaded. */
  locations: Location[];
  /** Every camera, in the same order as in `locations`. */
  cameras: Camera[];
  snapshots: SnapshotCache;
  /** Fetches the devices again and updates `locations` and `cameras`. Rejects on failure. */
  reloadDevices(): Promise<void>;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const v = useContext(AppContext);
  if (!v) throw new Error('useApp must be used inside <App>');
  return v;
}
