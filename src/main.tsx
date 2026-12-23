import './platform/polyfills';
import { render } from 'preact';
import './ui/theme.css';
import './ui/app.css';
import './ui/motion.css';
import { App } from './app/App';
import { loginHolderReady } from './ring/loginHolder';
import { applyStoredTheme } from './ui/theme';
import { applyMotion } from './ui/motion';

import { flavor } from './platform/flavor';

// As early as possible: finds the login holder (the alerts service on the TV) and migrates ring.auth.
loginHolderReady();
applyStoredTheme();
applyMotion();
render(<App />, document.getElementById('app')!);
console.log('ring flavor', flavor());
