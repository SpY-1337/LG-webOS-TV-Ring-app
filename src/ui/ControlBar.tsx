import { PAGE_TITLE } from '../screens/cameraTitle';
import { Icon } from './Icon';
import { useFocusable } from './focus/FocusProvider';

function BarButton(props: {
  id: string;
  label: string;
  autoFocus?: boolean;
  className?: string;
  /** Still reachable, but OK does nothing. */
  disabled?: boolean;
  /** The whole bar is inert (the framing box has the keys): neither OK nor a click acts. */
  inert?: boolean;
  onOk: () => void;
  children: preact.ComponentChildren;
}) {
  // Immediate: live controls act on the key press itself (no squash over live video, no added latency).
  const { ref, focused } = useFocusable(props.id, { autoFocus: props.autoFocus, onOk: props.disabled || props.inert ? undefined : props.onOk, immediate: true });
  return (
    <button
      type="button"
      id={props.id}
      class={'cb-btn' + (props.className ? ' ' + props.className : '') + (props.disabled ? ' is-disabled' : '') + (focused ? ' focused' : '')}
      aria-label={props.label}
      aria-disabled={props.disabled ? 'true' : 'false'}
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      {props.children}
    </button>
  );
}

/** The same look, but not a focus target: the Replies panel has the focus. */
function StaticButton(props: { id: string; label: string; className?: string; children: preact.ComponentChildren }) {
  return (
    <button type="button" id={props.id} class={'cb-btn' + (props.className ? ' ' + props.className : '')} aria-label={props.label} tabIndex={-1}>
      {props.children}
    </button>
  );
}

/**
 * The live view's translucent control bar (bottom centre): Pause/Play, Stop, Sound, Zoom, Move, Reply, Camera info (or Camera settings), Light, Siren. It only
 * fades (`visible`); hidden, it takes no pointer input, and keys are held back by useAutoHide.
 * While the siren sounds the Siren button is not here: Stop siren lives under the siren banner (the
 * one Stop siren on screen), and nothing in the bar takes the focus from it.
 */
export function ControlBar(props: {
  visible: boolean;
  paused: boolean;
  muted: boolean;
  onPause: () => void;
  onStop: () => void;
  onMute: () => void;
  /** The camera has a siren: a red button at the right end (not while the siren sounds). */
  hasSiren?: boolean;
  /** The siren sounds: no Siren button, and Pause does not take the focus (Stop siren has it). */
  sirenOn?: boolean;
  /** Focus the Siren button when it (re)appears, e.g. after Stop siren. */
  sirenFocus?: boolean;
  onSiren?: () => void;
  /** Quick replies are available: a Reply button between Sound and Siren. */
  hasReply?: boolean;
  /** Reply does nothing (the siren is sounding: Stop siren must stay one OK away). */
  replyDisabled?: boolean;
  /** Focus the Reply button when it (re)appears, e.g. after the Replies panel closes. */
  replyFocus?: boolean;
  onReply?: () => void;
  /** The Replies panel has the focus: the buttons stay visible but are not focus targets. */
  locked?: boolean;
  /** The picture can zoom: a Zoom button after Sound that opens the framing box. */
  onZoom?: () => void;
  /** Zoom does nothing (the siren is sounding: Stop siren must stay one OK away). */
  zoomDisabled?: boolean;
  /** The camera can move (`Camera.canMove`): a Move button after Zoom that starts Move mode. */
  hasMove?: boolean;
  onMove?: () => void;
  /**
   * Why Move does nothing now: `siren` (Stop siren must stay one OK away), `paused` (the camera
   * never moves under a paused picture) or `unavailable` (no live session to move with: connecting,
   * reconnecting). Null or absent: it works.
   */
  moveDisabled?: 'siren' | 'paused' | 'unavailable' | null;
  /** Opens the camera's page: a button after Reply, labelled `infoLabel`. */
  onInfo?: () => void;
  /** The page's title: Camera info (shared camera; the default) or Camera settings (owned). */
  infoLabel?: string;
  /** The label is Camera settings: the button takes a wider slot (cb-info-long). */
  infoLong?: boolean;
  /** Camera info does nothing (the siren is sounding: Stop siren must stay one OK away). */
  infoDisabled?: boolean;
  /** The camera's own light (spotlight / floodlight) can be switched here: a Light button before Siren. */
  hasLight?: boolean;
  /** Ring says the light is on: the button shows it lit. */
  lightOn?: boolean;
  /** A switch is under way: Light stays put but OK does nothing. */
  lightBusy?: boolean;
  onLight?: () => void;
  /**
   * The framing box is open and has the keys: the buttons stay put, but no focus ring shows and
   * neither OK nor a pointer click acts.
   */
  inert?: boolean;
}) {
  const showSiren = !!props.hasSiren && !props.sirenOn;
  const hasZoom = !!props.onZoom;
  const hasInfo = !!props.onInfo;
  const hasMove = !!props.hasMove;
  const hasLight = !!props.hasLight;
  const lightCls = 'cb-light' + (props.lightOn ? ' is-on' : '');
  const lightLabel = props.lightOn ? 'Light, on' : 'Light, off';
  // The camera page button's label unless the screen gives one.
  const infoLabel = props.infoLabel || PAGE_TITLE;
  /** Its spoken hint: Camera settings changes the camera's settings; Camera info shows its details. */
  const infoHint = props.infoLong ? ". Press OK to change this camera's settings." : ". Press OK to see this camera's details.";
  const cls = 'cb' + (showSiren ? ' cb-wide' : '') + (props.hasReply ? ' cb-reply-wide' : '') + (hasZoom ? ' cb-zoom-wide' : '')
    + (hasInfo ? ' cb-info-wide' : '') + (hasInfo && props.infoLong ? ' cb-info-long' : '') + (hasMove ? ' cb-move-wide' : '')
    + (hasLight ? ' cb-light-wide' : '')
    + (props.inert ? ' cb-inert' : '') + (props.visible ? '' : ' is-hidden');
  const inert = !!props.inert;
  if (props.locked) {
    return (
      <div class={cls}>
        <StaticButton id="live-pause" label="Pause">
          <span class={'cb-glyph' + (props.paused ? '' : ' on')}><Icon name="pause" /></span>
          <span class={'cb-glyph' + (props.paused ? ' on' : '')}><Icon name="play" /></span>
        </StaticButton>
        <StaticButton id="live-stop" label="Stop"><span class="cb-stop" /></StaticButton>
        <StaticButton id="live-mute" label="Sound"><Icon name={props.muted ? 'speakerOff' : 'speaker'} /></StaticButton>
        {hasZoom && <StaticButton id="live-zoom" className="cb-zoom" label="Zoom">Zoom</StaticButton>}
        {hasMove && <StaticButton id="live-move" className="cb-move" label="Move">Move</StaticButton>}
        {props.hasReply && <StaticButton id="live-reply" className="cb-reply" label="Reply">Reply</StaticButton>}
        {hasInfo && <StaticButton id="live-info" className="cb-info" label={infoLabel}>{infoLabel}</StaticButton>}
        {hasLight && <StaticButton id="live-light" className={lightCls} label={lightLabel}>Light</StaticButton>}
        {showSiren && <StaticButton id="live-siren" className="cb-siren" label="Siren">Siren</StaticButton>}
      </div>
    );
  }
  return (
    <div class={cls}>
      <BarButton
        id="live-pause"
        label={props.paused ? 'Play. Press OK to jump back to live.' : 'Pause. Press OK to freeze the picture.'}
        autoFocus={!props.sirenOn}
        inert={inert}
        onOk={props.onPause}
      >
        <span class={'cb-glyph' + (props.paused ? '' : ' on')}><Icon name="pause" /></span>
        <span class={'cb-glyph' + (props.paused ? ' on' : '')}><Icon name="play" /></span>
      </BarButton>
      <BarButton id="live-stop" label="Stop. Press OK to end the live view." inert={inert} onOk={props.onStop}>
        <span class="cb-stop" />
      </BarButton>
      <BarButton
        id="live-mute"
        label={props.muted ? 'Sound off. Press OK to turn sound on.' : 'Sound on. Press OK to mute.'}
        inert={inert}
        onOk={props.onMute}
      >
        <Icon name={props.muted ? 'speakerOff' : 'speaker'} />
      </BarButton>
      {hasZoom && (
        <BarButton
          id="live-zoom"
          className="cb-zoom"
          label={props.zoomDisabled ? 'Zoom. Not available while the siren is sounding.' : 'Zoom. Press OK, move the box with the arrows, then OK to zoom in.'}
          disabled={!!props.zoomDisabled}
          inert={inert}
          onOk={props.onZoom || (() => {})}
        >
          Zoom
        </BarButton>
      )}
      {hasMove && (
        <BarButton
          id="live-move"
          className="cb-move"
          label={props.moveDisabled === 'siren'
            ? 'Move. Not available while the siren is sounding.'
            : props.moveDisabled === 'paused'
              ? 'Move. Not available while the picture is paused.'
              : props.moveDisabled
                ? 'Move. Not available right now.'
                : 'Move. Press OK, then use the arrows to move the camera.'}
          disabled={!!props.moveDisabled}
          inert={inert}
          onOk={props.onMove || (() => {})}
        >
          Move
        </BarButton>
      )}
      {props.hasReply && (
        <BarButton
          key={props.replyFocus ? 'reply-focus' : 'reply'}
          id="live-reply"
          className="cb-reply"
          label={props.replyDisabled ? 'Reply. Not available while the siren is sounding.' : 'Reply. Press OK to choose a message to play on the camera.'}
          autoFocus={!!props.replyFocus}
          disabled={!!props.replyDisabled}
          inert={inert}
          onOk={props.onReply || (() => {})}
        >
          Reply
        </BarButton>
      )}
      {hasInfo && (
        <BarButton
          id="live-info"
          className="cb-info"
          label={infoLabel + (props.infoDisabled ? '. Not available while the siren is sounding.' : infoHint)}
          disabled={!!props.infoDisabled}
          inert={inert}
          onOk={props.onInfo || (() => {})}
        >
          {infoLabel}
        </BarButton>
      )}
      {hasLight && (
        <BarButton
          id="live-light"
          className={lightCls}
          label={lightLabel}
          disabled={!!props.lightBusy}
          inert={inert}
          onOk={props.onLight || (() => {})}
        >
          Light
        </BarButton>
      )}
      {showSiren && (
        <BarButton
          id="live-siren"
          className="cb-siren"
          label="Siren. Press OK to sound the siren."
          autoFocus={!!props.sirenFocus}
          inert={inert}
          onOk={props.onSiren || (() => {})}
        >
          Siren
        </BarButton>
      )}
    </div>
  );
}
