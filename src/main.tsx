import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { initializeLocale } from './lib/i18n';
import { readPreference } from './lib/preferences';
import './styles.css';
import './team-lab.css';
import './locale.css';
import './login.css';
import './launch.css';
import './workspace.css';

document.documentElement.dataset.theme = readPreference('benx-theme') === 'dark' ? 'dark' : 'light';
void initializeLocale().then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
});
