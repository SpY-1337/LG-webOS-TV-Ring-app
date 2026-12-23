/**
 * Stand-ins for screens later tasks build (Dashboard, Live view, Multi-view, History, Player,
 * Doorbell pop-up, Settings), so the app shell can be exercised. Each task replaces its route.
 */
import type { Route } from '../ui/router';

const TITLES: { [name: string]: string } = {
  dashboard: 'Dashboard',
  live: 'Live view',
  multiview: 'Multi-view',
  multiviewPicker: 'Choose cameras',
  shuffle: 'Shuffle',
  history: 'History',
  player: 'Recording',
  doorbell: 'Doorbell',
  settings: 'Settings',
};

export function Placeholder(props: { route: Route; active: boolean }) {
  return (
    <div class="placeholder">
      <h1 class="placeholder-title">{(TITLES[props.route.name] || props.route.name) + ' — coming soon'}</h1>
      <p class="placeholder-subtitle">Press BACK to go back.</p>
    </div>
  );
}
