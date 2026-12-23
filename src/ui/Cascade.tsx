import type { ComponentChildren } from 'preact';
import { cascade } from './motion';

/**
 * The `i`th item of a list that cascades in. A wrapper: the entrance animation's transform would
 * otherwise override the item's own focus scale.
 */
export function Cascade(props: { i: number; class?: string; children: ComponentChildren }) {
  const fx = cascade(props.i);
  const cls = (props.class ? props.class + ' ' : '') + fx.class;
  return <div class={cls.trim() || undefined} style={fx.style}>{props.children}</div>;
}
