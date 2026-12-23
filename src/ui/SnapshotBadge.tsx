import { useLayoutEffect, useState } from 'preact/hooks';
import type { BadgeInfo } from '../live/stillScheduler';
import type { SnapshotCache } from '../ring/snapshots';
import { onSecond } from './secondTicker';

/** `m:ss`, rounded up to the whole second. */
export function mss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const sec = s % 60;
  return Math.floor(s / 60) + ':' + (sec < 10 ? '0' : '') + sec;
}

export const SNAPSHOT_BADGE = 'SNAPSHOT';

/** The time a picture was taken, as the badge shows it: 24-hour `HH:MM` (en-GB). */
export function hhmm(t: number): string {
  return new Date(t).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/** The badge as the snapshot cache's own schedule has it: a countdown, or plain when overdue or failed. */
export function cacheBadge(snapshots: Pick<SnapshotCache, 'nextRefreshAt' | 'hasFailed'>): (id: number) => BadgeInfo {
  return (id) => {
    const due = snapshots.nextRefreshAt(id);
    return due !== null && !snapshots.hasFailed(id) ? { kind: 'countdown', at: due } : { kind: 'plain' };
  };
}

/**
 * The corner badge of a still tile: `SNAPSHOT · updates in m:ss` until its next picture,
 * `SNAPSHOT · from HH:MM` when the next one can't be told (the legacy Shuffle schedule), or just
 * `SNAPSHOT` (overdue, failed, no picture). Ticks on the shared 1 s ticker (only while `running`)
 * and re-renders only itself.
 */
export function SnapshotBadge(props: {
  cameraId: number;
  info: (id: number) => BadgeInfo;
  now?: () => number;
  /** Counts down only while true (its screen is on top); default true. */
  running?: boolean;
  class?: string;
}) {
  const [, setTick] = useState(0);
  const running = props.running !== false;
  // A layout effect: it always pairs with its cleanup, even if the tile unmounts within a frame.
  useLayoutEffect(() => (running ? onSecond(() => setTick((n) => n + 1)) : undefined), [running]);
  const now = props.now ? props.now() : Date.now();
  const info = props.info(props.cameraId);
  const text =
    info.kind === 'countdown' && info.at - now > 0
      ? SNAPSHOT_BADGE + ' · updates in ' + mss(info.at - now)
      : info.kind === 'from'
        ? SNAPSHOT_BADGE + ' · from ' + hhmm(info.at)
        : SNAPSHOT_BADGE;
  return <span class={'snap-badge' + (props.class ? ' ' + props.class : '')}>{text}</span>;
}
