import { Component } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { HistoryFeed } from '../ring/events';
import type { RingEvent } from '../ring/types';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import type { IconName } from '../ui/icons';
import { iconFor } from '../ui/icons';
import { Cascade } from '../ui/Cascade';
import { useFocusable } from '../ui/focus/FocusProvider';
import { useRouter } from '../ui/router';
import { AI_LABEL, rememberEvents } from './eventInfo';

/** Rows from the end that, once focused, load the next page. */
export const NEAR_END_ROWS = 3;
/** With fewer than this many rows for the chosen camera, keep loading. */
const MIN_ROWS = 6;

export function eventLabel(e: RingEvent): string {
  if (e.kind === 'ding') return 'Doorbell';
  if (e.person) return 'Person';
  if (e.kind === 'motion') return 'Motion';
  if (e.kind === 'on_demand') return 'Live view';
  return e.kind ? e.kind.charAt(0).toUpperCase() + e.kind.slice(1) : 'Event';
}

export function eventIcon(e: RingEvent): IconName {
  if (e.kind === 'ding') return 'alerts';
  if (e.person) return 'person';
  if (e.kind === 'motion') return 'motion';
  if (e.kind === 'on_demand') return 'liveView';
  return 'event';
}

const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** `Today 14:05`, `Yesterday 09:12` or `Wed 21 Oct, 18:30`. */
export function formatEventTime(date: Date, now: Date = new Date()): string {
  const time = date.toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((dayStart(now) - dayStart(date)) / 86400000);
  if (days === 0) return 'Today ' + time;
  if (days === 1) return 'Yesterday ' + time;
  const weekday = date.toLocaleString('en-GB', { weekday: 'short' });
  const dayMonth = date.toLocaleString('en-GB', { day: 'numeric', month: 'short' });
  return weekday + ' ' + dayMonth + ', ' + time;
}

export const MSG_HISTORY_FAILED = 'Could not load history.';

export function History(props: { active: boolean; cameraId?: number }) {
  const { client, cameras, snapshots } = useApp();
  const router = useRouter();
  const [, setTick] = useState(0);
  const bump = () => setTick((n) => n + 1);
  const [selected, setSelected] = useState<number | null>(props.cameraId === undefined ? null : props.cameraId);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [done, setDone] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const busy = useRef(false);
  const alive = useRef(true);
  const camsRef = useRef(cameras);
  camsRef.current = cameras;

  const idKey = cameras.map((c) => c.id).join(',');
  const feed = useMemo(() => new HistoryFeed(client, camsRef.current), [client, idKey]);
  // Rows come from the sorted list each finished load returns, never from the feed mid-load: any
  // re-render during a load (e.g. as the screen closes) would otherwise mount a half page of
  // unsorted rows, which on webOS 5 cost most of a second.
  const [loaded, setLoaded] = useState<{ feed: HistoryFeed; list: RingEvent[] } | null>(null);
  const all = loaded && loaded.feed === feed ? loaded.list : [];
  // While inactive (closing, or under the player) a finished page waits here and shows on return.
  const activeRef = useRef(props.active);
  activeRef.current = props.active;
  const parked = useRef<{ feed: HistoryFeed; list: RingEvent[] } | null>(null);
  useEffect(() => {
    if (props.active && parked.current) {
      setLoaded(parked.current);
      parked.current = null;
    }
  }, [props.active]);
  const rows = selected === null ? all : all.filter((e) => e.cameraId === selected);

  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => snapshots.subscribe(bump), [snapshots]);
  useEffect(() => {
    if (!props.active || !cameras.length) return;
    snapshots.refresh(cameras.map((c) => c.id)).catch(() => {});
  }, [props.active, idKey, snapshots]);

  const load = async () => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const before = feed.filter(null).length;
      const list = await feed.loadMore();
      // An answer after leaving (or logging out) is not kept: the cache was forgotten with the login.
      if (alive.current) {
        rememberEvents(list);
        if (activeRef.current) setLoaded({ feed, list });
        else parked.current = { feed, list };
      }
      // Nothing new is the end only when no camera failed: a failed one keeps its key for a retry.
      if ((feed.exhausted() || (list.length === before && !feed.lastLoadFailed())) && alive.current) setDone(true);
    } catch (e) {
      if (alive.current) setFailed(true);
    } finally {
      busy.current = false;
      if (alive.current) {
        setLoading(false);
        setLoadedOnce(true);
      }
    }
  };

  useEffect(() => {
    setDone(false);
    setFailed(false);
    setLoadedOnce(false);
    load();
  }, [feed]);

  // A camera with few events keeps loading until the list has something to scroll (only while
  // active: an inactive list does not grow, see `parked`, so it would load on and on).
  useEffect(() => {
    if (props.active && loadedOnce && !loading && !done && !failed && rows.length < MIN_ROWS) load();
  }, [props.active, selected, loadedOnce, loading, done, failed, rows.length]);

  const openEvent = (e: RingEvent) => {
    if (!e.hasRecording) return;
    rememberEvents([e]);
    router.push({ name: 'player', eventId: e.id });
  };
  // One stable object, refreshed every render: rows call through it, so they need not re-render.
  const actions = useRef<RowActions>({ open: openEvent, nearEnd: () => {} }).current;
  actions.open = openEvent;
  actions.nearEnd = () => { if (!done && !failed) load(); };

  return (
    <div class="hist">
      <h1 class="hist-title">History</h1>
      <div class="hist-filters">
        <Chip id="hist-all" label="All" on={selected === null} autoFocus={selected === null} onOk={() => setSelected(null)} />
        {cameras.map((c) => (
          <Chip key={c.id} id={'hist-cam-' + c.id} label={c.name} on={selected === c.id} autoFocus={selected === c.id} onOk={() => setSelected(c.id)} />
        ))}
      </div>
      <div class="hist-list">
        {rows.map((e, i) => (
          <Cascade key={e.id} i={i}>
            <RowMemo event={e} thumb={snapshots.get(e.cameraId)} nearEnd={i >= rows.length - NEAR_END_ROWS} actions={actions} />
          </Cascade>
        ))}
        {failed && (
          <div class="hist-msg">
            <p>{MSG_HISTORY_FAILED}</p>
            <Button id="hist-retry" label="Try again" primary autoFocus={!rows.length} onOk={load} />
          </div>
        )}
        {!failed && loading && !rows.length && <p class="hist-msg">Loading…</p>}
        {!failed && !loading && loadedOnce && !rows.length && <p class="hist-msg">No events yet.</p>}
      </div>
    </div>
  );
}

function Chip(props: { id: string; label: string; on: boolean; autoFocus: boolean; onOk: () => void }) {
  const { ref, focused } = useFocusable(props.id, { autoFocus: props.autoFocus, onOk: props.onOk });
  return (
    <button
      type="button"
      id={props.id}
      aria-pressed={props.on ? 'true' : 'false'}
      class={'hist-chip' + (props.on ? ' hist-chip-on' : '') + (focused ? ' focused' : '')}
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      {props.label}
    </button>
  );
}

interface RowActions { open: (e: RingEvent) => void; nearEnd: () => void }
interface RowProps { event: RingEvent; thumb: string | null; nearEnd: boolean; actions: RowActions }

/**
 * A row re-renders only when its own data changes (or its focus flips, via useFocusable). History
 * can hold hundreds of rows, and on webOS 5 re-rendering them all, e.g. when the screen turns
 * inactive as it closes, took most of a second.
 */
class RowMemo extends Component<RowProps> {
  shouldComponentUpdate(next: RowProps) {
    const p = this.props;
    return next.event !== p.event || next.thumb !== p.thumb || next.nearEnd !== p.nearEnd || next.actions !== p.actions;
  }
  render() {
    return <Row {...this.props} />;
  }
}

function Row(props: RowProps) {
  const e = props.event;
  const { ref, focused } = useFocusable('ev-' + e.id, { onOk: () => props.actions.open(e) });
  useEffect(() => {
    if (focused && props.nearEnd) props.actions.nearEnd();
  }, [focused, props.nearEnd]);
  // Ring's text, as a text node only (never HTML); bounded and trimmed at ingress, null when none.
  const desc = e.description;
  return (
    <div class={'hist-row' + (desc ? ' hist-row-ai' : '') + (focused ? ' focused' : '')} role="button" ref={(el: HTMLDivElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}>
      <div class="hist-thumb">
        {props.thumb ? <img class="hist-img" src={props.thumb} alt="" /> : <Icon name={iconFor('camera', focused)} class="hist-noimg" />}
      </div>
      <div class="hist-info">
        <span class="hist-label">
          <Icon name={iconFor(eventIcon(e), focused)} class="hist-icon" /> {eventLabel(e)}
        </span>
        <span class="hist-meta">{e.cameraName}, {formatEventTime(e.createdAt)}</span>
        {desc && <span class="hist-desc"><span class="hist-ai">{AI_LABEL}</span> {desc}</span>}
      </div>
      {!e.hasRecording && <span class="hist-norec">No recording</span>}
    </div>
  );
}
