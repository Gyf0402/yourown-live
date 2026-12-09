import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../renderer/styles/global.css';
import './tv.css';
import { TvApp } from './TvApp';

const rootEl = document.getElementById('tv-root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <TvApp />
    </StrictMode>
  );
}
