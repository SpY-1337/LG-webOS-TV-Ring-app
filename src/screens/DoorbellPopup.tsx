import { useApp } from '../app/AppContext';
import type { CreateSession } from '../live/liveSession';
import { LiveView } from './LiveView';

/** The banner stays up this long after the pop-up opens before it fades like the live controls. */
export const DOORBELL_BANNER_HOLD_MS = 8000;

/** A doorbell press: that camera's live view, full screen with sound, under a banner. */
export function DoorbellPopup(props: { active: boolean; cameraId: number; cameraName?: string; createSession?: CreateSession }) {
  const { cameras } = useApp();
  const camera = cameras.filter((c) => c.id === props.cameraId)[0];
  const name = (camera && camera.name) || props.cameraName;
  return (
    <div class="doorbell">
      <LiveView
        active={props.active}
        cameraId={props.cameraId}
        createSession={props.createSession}
        adopt
        holdMs={DOORBELL_BANNER_HOLD_MS}
        banner={(visible) => (
          <div class={'doorbell-banner' + (visible ? '' : ' is-hidden')}>
            <div class="doorbell-title">Someone's at the {name || 'door'}</div>
            <div class="doorbell-hint">Press BACK to close</div>
          </div>
        )}
      />
    </div>
  );
}
