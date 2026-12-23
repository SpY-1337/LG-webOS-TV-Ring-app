import { useEffect, useRef } from 'preact/hooks';
import { PRIVACY } from '../legal/privacy';
import { TERMS } from '../legal/terms';
import type { LegalBlock } from '../legal/types';
import { toRemoteKey } from '../platform/keys';
import { useBackHandler } from '../ui/focus/FocusProvider';
import { useDialogOpen, useRouter } from '../ui/router';

function renderBlock(b: LegalBlock, i: number) {
  const body = b.runs.map((r, j) => (r.bold ? <strong key={j}>{r.text}</strong> : r.text));
  switch (b.type) {
    case 'h1':
      return <h1 key={i} class="legal-h1">{body}</h1>;
    case 'h2':
      return <h2 key={i} class="legal-h2">{body}</h2>;
    case 'h3':
      return <h3 key={i} class="legal-h3">{body}</h3>;
    case 'li':
      return <div key={i} class="legal-li"><span class="legal-mark">{'•'}</span><span class="legal-li-text">{body}</span></div>;
    case 'oli':
      return <div key={i} class="legal-li legal-oli"><span class="legal-li-text">{body}</span></div>;
    default:
      return <p key={i} class="legal-p">{body}</p>;
  }
}

/**
 * Reads the Terms or the Privacy Notice. Up/Down scroll by 80% of the viewport; Back closes.
 */
export function LegalReader(props: { active: boolean; doc: 'terms' | 'privacy' }) {
  const router = useRouter();
  const doc = props.doc === 'terms' ? TERMS : PRIVACY;
  const scroller = useRef<HTMLDivElement | null>(null);
  useBackHandler(() => router.pop());
  // A modal (the doorbell bar) has the keys: Up/Down must not scroll the text underneath.
  const dialogOpen = useDialogOpen();
  const dialogRef = useRef(dialogOpen);
  dialogRef.current = dialogOpen;

  useEffect(() => {
    if (!props.active) return;
    const onKey = (ev: KeyboardEvent) => {
      const k = toRemoteKey(ev);
      const el = scroller.current;
      if (!el || dialogRef.current || (k !== 'down' && k !== 'up')) return;
      const step = Math.round(el.clientHeight * 0.8);
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      const next = el.scrollTop + (k === 'down' ? step : -step);
      el.scrollTop = Math.max(0, Math.min(max, next));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [props.active]);

  return (
    <div class="legal">
      <div class="legal-meta">{'Version ' + doc.version + ' · Effective ' + doc.effective + ' · Press Down to keep reading, Back to return'}</div>
      <div class="legal-scroll" ref={scroller}>
        <div class="legal-body">{doc.blocks.map(renderBlock)}</div>
      </div>
    </div>
  );
}
