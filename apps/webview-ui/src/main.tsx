import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@vscode/codicons/dist/codicon.css';
import { App } from './App';
import { SettingsApp } from './SettingsApp';
import './styles/theme.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root was not found.');
}

const view = rootElement.dataset.view === 'settings' ? 'settings' : 'builder';

createRoot(rootElement).render(
  <StrictMode>{view === 'settings' ? <SettingsApp /> : <App />}</StrictMode>,
);
