import { useState } from 'preact/hooks';
import { Icon } from './Icon';

/** Set by the build to the shipped logo's path (assets/hue/philips-hue-logo.*), or '' without one. */
declare const __HUE_LOGO__: string | undefined;

function builtLogo(): string | null {
  return typeof __HUE_LOGO__ === 'string' && __HUE_LOGO__ ? __HUE_LOGO__ : null;
}

/**
 * The "Works with Philips Hue" mark, in one place so the artwork is a one-file swap: the
 * owner-supplied Philips Hue logo on a light plate (its blue wordmark is too dark on the dark
 * theme), or, when the build has no logo or it fails to load, a bulb and the words "Philips Hue".
 */
export function HueMark(props: { logo?: string | null }) {
  const logo = props.logo === undefined ? builtLogo() : props.logo;
  const [failed, setFailed] = useState(false);
  if (logo && !failed) {
    return (
      <span class="hue-mark">
        <span class="hue-plate">
          <img class="hue-logo" src={logo} alt="Philips Hue" onError={() => setFailed(true)} />
        </span>
      </span>
    );
  }
  return (
    <span class="hue-mark">
      <Icon name="light" class="hue-bulb" />
      <span class="hue-words">Philips Hue</span>
    </span>
  );
}
