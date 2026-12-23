import { useState } from 'preact/hooks';
import { Button } from '../ui/Button';
import { Cascade } from '../ui/Cascade';
import { useRouter } from '../ui/router';
import { loadShufflePrefs, saveShufflePrefs } from '../live/shuffle';
import type { ShuffleEvery, ShuffleLayout, ShufflePrefs } from '../live/shuffle';
import { Option } from './Settings';

const LAYOUTS: Array<[ShuffleLayout, string]> = [
  ['one', 'One camera'],
  ['four', 'Four squares'],
  ['bigSmall', 'One big, three small'],
];
const EVERY: Array<[ShuffleEvery, string]> = [
  [30000, '30 seconds'],
  [60000, '1 minute'],
  [120000, '2 minutes'],
  [300000, '5 minutes'],
];

/** Shuffle's two questions, Layout and Change every, then Start. Choices are saved as they are made. */
export function ShuffleSetup(_props: { active: boolean }) {
  const router = useRouter();
  const [prefs, setPrefs] = useState<ShufflePrefs>(loadShufflePrefs);

  const choose = (p: ShufflePrefs) => {
    saveShufflePrefs(p);
    setPrefs(p);
  };
  // Pop the setup, then swap the question under it for Shuffle: Back from Shuffle reaches the Dashboard.
  const start = () => {
    router.pop();
    router.replace({ name: 'shuffle' });
  };

  return (
    <div class="set">
      <h1 class="set-title">Shuffle</h1>
      <Cascade i={0} class="set-sec">
        <h2 class="set-head">Layout</h2>
        <div class="set-opts">
          {LAYOUTS.map(([v, label]) => (
            <Option key={v} id={'shuffle-layout-' + v} label={label} on={prefs.layout === v} autoFocus={false} onOk={() => choose({ layout: v, everyMs: prefs.everyMs })} />
          ))}
        </div>
      </Cascade>
      <Cascade i={1} class="set-sec">
        <h2 class="set-head">Change every</h2>
        <div class="set-opts">
          {EVERY.map(([v, label]) => (
            <Option key={v} id={'shuffle-every-' + v} label={label} on={prefs.everyMs === v} autoFocus={false} onOk={() => choose({ layout: prefs.layout, everyMs: v })} />
          ))}
        </div>
      </Cascade>
      <Cascade i={2}>
        <Button id="shuffle-start" label="Start" primary autoFocus onOk={start} />
      </Cascade>
    </div>
  );
}
