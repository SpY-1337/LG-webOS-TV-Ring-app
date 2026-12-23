import { useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { setJSON } from '../platform/storage';
import type { Camera } from '../ring/types';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { useFocusable } from '../ui/focus/FocusProvider';
import { useRouter } from '../ui/router';
import { Cascade } from '../ui/Cascade';
import { MAX_TILES, MULTIVIEW_IDS_KEY, multiviewCameras, smoothFollowsHighlight } from './MultiView';

/** Where the smooth tile follows the highlight (several videos on modern TVs; the live tile on legacy). */
export const MULTIVIEW_HIGHLIGHT_SMOOTH = 'The highlighted camera plays most smoothly.';
/** Where it does not (one video at a time, or not yet probed): the shared video stays on the first tile. */
export const MULTIVIEW_FIRST_SMOOTH = 'The first camera you choose plays most smoothly.';

/** Every camera with a tick box; up to four can be ticked. Done saves them, in the order chosen, and goes back. */
export function MultiViewPicker(props: { active: boolean }) {
  const { cameras, locations } = useApp();
  const router = useRouter();
  const [selected, setSelected] = useState<number[]>(() => multiviewCameras(cameras).tiles.map((c) => c.id));
  const full = selected.length >= MAX_TILES;
  const locName = (c: Camera) => {
    const l = locations.filter((x) => x.id === c.locationId)[0];
    return locations.length >= 2 && l ? l.name : '';
  };

  const toggle = (id: number) =>
    setSelected((sel) =>
      sel.indexOf(id) >= 0 ? sel.filter((x) => x !== id) : sel.length >= MAX_TILES ? sel : sel.concat([id]),
    );
  const done = () => {
    if (!selected.length) return;
    // In the order chosen (the tile order): the first tile is the smooth one where it does not follow the highlight.
    setJSON(MULTIVIEW_IDS_KEY, selected.filter((id) => cameras.some((c) => c.id === id)));
    router.pop();
  };

  return (
    <div class="mvp">
      <h1 class="mvp-title">Choose cameras</h1>
      <p class="mvp-hint mvp-hint-top">
        {full ? 'You can choose up to 4 cameras. Untick one to choose another.' : 'Choose up to 4 cameras for multi-view.'}
      </p>
      <p class="mvp-hint">{smoothFollowsHighlight() ? MULTIVIEW_HIGHLIGHT_SMOOTH : MULTIVIEW_FIRST_SMOOTH}</p>
      <div class="mvp-list">
        {cameras.map((c, i) => (
          <Cascade key={c.id} i={i} class="mvp-cell">
          <PickRow
            camera={c}
            place={locName(c)}
            checked={selected.indexOf(c.id) >= 0}
            autoFocus={i === 0}
            onOk={() => toggle(c.id)}
          />
          </Cascade>
        ))}
      </div>
      <div class="mvp-bar">
        <Button id="mvp-done" label="Done" primary disabled={!selected.length} onOk={done} />
      </div>
    </div>
  );
}

function PickRow(props: { camera: Camera; place: string; checked: boolean; autoFocus: boolean; onOk: () => void }) {
  const { ref, focused } = useFocusable('mvp-' + props.camera.id, { autoFocus: props.autoFocus, onOk: props.onOk });
  return (
    <div
      role="checkbox"
      aria-checked={props.checked ? 'true' : 'false'}
      class={'mvp-row' + (focused ? ' focused' : '')}
      ref={(el: HTMLDivElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      <span class={'mvp-box' + (props.checked ? ' mvp-box-on' : '')}>{props.checked && <Icon name="check" />}</span>
      <span class="mvp-name">{props.camera.name}</span>
      {props.place && <span class="mvp-place">{props.place}</span>}
    </div>
  );
}
