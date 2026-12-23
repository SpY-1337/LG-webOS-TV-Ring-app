import { Cascade } from '../ui/Cascade';
import { useFocusable } from '../ui/focus/FocusProvider';
import { useRouter } from '../ui/router';

/** "How do you want to watch?": the static Multi-view, or Shuffle. */
export function MultiViewChoice(_props: { active: boolean }) {
  const router = useRouter();
  return (
    <div class="choice">
      <h1 class="choice-title">How do you want to watch?</h1>
      <div class="choice-list">
        <Cascade i={0}>
          <Choice
            id="choice-cameras"
            name="Choose cameras"
            hint="The same cameras every time"
            autoFocus
            onOk={() => router.replace({ name: 'multiview' })}
          />
        </Cascade>
        <Cascade i={1}>
          <Choice
            id="choice-shuffle"
            name="Shuffle"
            hint="Goes through all your cameras by itself"
            onOk={() => router.push({ name: 'shuffleSetup' })}
          />
        </Cascade>
      </div>
    </div>
  );
}

function Choice(props: { id: string; name: string; hint: string; autoFocus?: boolean; onOk: () => void }) {
  const { ref, focused } = useFocusable(props.id, { autoFocus: props.autoFocus, onOk: props.onOk });
  return (
    <button
      type="button"
      id={props.id}
      class={'choice-opt' + (focused ? ' focused' : '')}
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      <span class="choice-name">{props.name}</span>
      <span class="choice-hint">{props.hint}</span>
    </button>
  );
}
