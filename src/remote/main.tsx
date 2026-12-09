import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './remote.css';
import { RemoteApp } from './RemoteApp';

const rootEl = document.getElementById('remote-root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RemoteApp />
    </StrictMode>
  );
}
