/**
 * The bar app's line to the alerts service: plain GETs to the service's loopback port (barRoute.js),
 * because the TV refuses this app's Luna calls to the service. Only the launch's nonce, a state and
 * a reason are sent; never a token.
 */
import type { BarChannel, BarEvent, BarLink } from './barApp';

/** A report not answered by then is given up. */
const REPORT_TIMEOUT_MS = 1500;

const base = (l: BarLink) => 'http://127.0.0.1:' + l.port + '/bar/' + l.nonce + '/';

export function createXhrChannel(Xhr: { new (): XMLHttpRequest } = XMLHttpRequest): BarChannel {
  return {
    report(link: BarLink, e: BarEvent) {
      return new Promise<void>((resolve) => {
        try {
          const x = new Xhr();
          x.open('GET', base(link) + e.state + '/' + e.reason);
          x.timeout = REPORT_TIMEOUT_MS;
          x.onloadend = () => resolve();
          x.send();
        } catch (err) {
          resolve();
        }
      });
    },
    live(link: BarLink, onCommand: (cmd: string) => void) {
      let x: XMLHttpRequest | null = null;
      let seen = 0;
      try {
        x = new Xhr();
        x.open('GET', base(link) + 'live');
        const read = () => {
          if (!x) return;
          const text = String(x.responseText || '');
          const lines = text.slice(seen).split('\n');
          // The last piece may be a line still arriving.
          for (let i = 0; i < lines.length - 1; i++) {
            seen += lines[i].length + 1;
            const cmd = lines[i].trim();
            if (cmd && cmd !== 'ok') onCommand(cmd);
          }
        };
        x.onprogress = read;
        x.onload = read;
        x.send();
      } catch (err) {
        x = null;
      }
      return () => {
        const mine = x;
        x = null;
        if (mine) {
          try {
            mine.abort();
          } catch (err) {
            // already ended
          }
        }
      };
    },
  };
}
