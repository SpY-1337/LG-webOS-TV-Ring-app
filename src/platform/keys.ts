export type RemoteKey =
  | 'left' | 'right' | 'up' | 'down' | 'ok' | 'back'
  | 'play' | 'pause' | 'playPause' | 'stop' | 'rewind' | 'forward'
  | 'channelUp' | 'channelDown';

const BY_CODE: { [code: number]: RemoteKey } = {
  37: 'left', 38: 'up', 39: 'right', 40: 'down', 13: 'ok', 461: 'back',
  415: 'play', 19: 'pause', 10252: 'playPause', 413: 'stop', 412: 'rewind', 417: 'forward',
  33: 'channelUp', 34: 'channelDown',
};

const BY_KEY: { [key: string]: RemoteKey } = {
  ArrowLeft: 'left', ArrowUp: 'up', ArrowRight: 'right', ArrowDown: 'down',
  Enter: 'ok', Escape: 'back', Backspace: 'back', GoBack: 'back',
  PageUp: 'channelUp', PageDown: 'channelDown',
};

export function toRemoteKey(e: KeyboardEvent): RemoteKey | null {
  const byCode = BY_CODE[e.keyCode];
  if (byCode) return byCode;
  return (e.key && BY_KEY[e.key]) || null;
}
