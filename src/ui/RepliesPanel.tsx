import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ReplyCategory, QuickReply } from '../ring/replies';
import { useBackHandler, useFocusable } from './focus/FocusProvider';

export const MSG_REPLIES_LOADING = 'Loading replies…';
/** Ring app's own wording. */
export const MSG_REPLY_FAILED = "Your message didn't play. Please try again.";
/**
 * OK does nothing in the panel this long after it opens: a quick double OK (or key auto-repeat) on
 * Reply would otherwise play the first reply, which has the focus.
 */
export const REPLIES_OK_GUARD_MS = 300;

const PRIMARY = ['UK English', 'Messages for cameras'];
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.toLowerCase();

/** The two sections shown first (in that order), and Ring's other categories in Ring's order. */
export function splitCategories(cats: ReplyCategory[]): { primary: ReplyCategory[]; rest: ReplyCategory[] } {
  const primary: ReplyCategory[] = [];
  for (const name of PRIMARY) {
    const hit = cats.filter((c) => sameName(c.name, name))[0];
    if (hit) primary.push(hit);
  }
  return { primary, rest: cats.filter((c) => primary.indexOf(c) < 0) };
}

function ReplyItem(props: { id: string; reply: QuickReply; first: boolean; disabled: boolean; onPlay: (r: QuickReply) => void }) {
  const { reply, disabled } = props;
  const { ref, focused } = useFocusable(props.id, {
    autoFocus: props.first,
    // While a reply plays there is no action: OK does nothing.
    onOk: disabled ? undefined : () => props.onPlay(reply),
    immediate: true,
  });
  return (
    <button
      type="button"
      id={props.id}
      class={'reply-item' + (disabled ? ' is-disabled' : '') + (focused ? ' focused' : '')}
      aria-disabled={disabled ? 'true' : 'false'}
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      {reply.message}
    </button>
  );
}

function MoreRow(props: { open: boolean; onToggle: () => void }) {
  const { ref, focused } = useFocusable('reply-more', { onOk: props.onToggle, immediate: true });
  return (
    <button
      type="button"
      id="reply-more"
      class={'reply-more' + (focused ? ' focused' : '')}
      aria-expanded={props.open ? 'true' : 'false'}
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      {props.open ? 'Fewer…' : 'More…'}
    </button>
  );
}

/**
 * The Replies panel over the video, on the right. It lives in the live view's focus scope and
 * takes Back (closing itself). Choosing a message plays it on the camera: nothing plays without OK
 * on a specific message.
 */
export function RepliesPanel(props: {
  /** null while loading. */
  categories: ReplyCategory[] | null;
  playing: string | null;
  error: string | null;
  onPlay: (r: QuickReply) => void;
  onClose: () => void;
}) {
  useBackHandler(() => { props.onClose(); });
  const [more, setMore] = useState(false);
  const ready = useRef(false);
  // Re-armed when the list first appears: after a slow first load a held OK would otherwise play reply 0.
  const hasList = !!props.categories;
  useLayoutEffect(() => {
    ready.current = false;
    const t = setTimeout(() => { ready.current = true; }, REPLIES_OK_GUARD_MS);
    return () => clearTimeout(t);
  }, [hasList]);
  const onPlay = (r: QuickReply) => { if (ready.current) props.onPlay(r); };
  const onToggle = () => { if (ready.current) setMore((m) => !m); };
  const split = props.categories ? splitCategories(props.categories) : null;
  const disabled = props.playing !== null;
  let n = 0;
  const section = (c: ReplyCategory) => (
    <div class="reply-section" key={c.name}>
      <h3 class="reply-heading">{c.name}</h3>
      {c.replies.map((r) => {
        const idx = n++;
        return <ReplyItem key={c.name + r.id} id={'reply-' + idx} reply={r} first={idx === 0} disabled={disabled} onPlay={onPlay} />;
      })}
    </div>
  );
  return (
    <div class="replies" role="dialog" aria-label="Replies">
      <h2 class="replies-title">Replies</h2>
      {props.playing !== null && <div class="replies-status" role="status">{'Playing: ' + props.playing}</div>}
      {props.error && <div class="replies-error" role="alert">{props.error}</div>}
      {!split && <div class="replies-loading">{MSG_REPLIES_LOADING}</div>}
      {split && (
        <div class="replies-list">
          {split.primary.map(section)}
          {split.rest.length > 0 && split.primary.length > 0 && <MoreRow open={more} onToggle={onToggle} />}
          {split.rest.length > 0 && (more || split.primary.length === 0) && split.rest.map(section)}
        </div>
      )}
    </div>
  );
}
