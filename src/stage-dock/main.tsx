import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../renderer/styles/tokens.css';
import '../renderer/styles/player.css';
import './styles.css';
import { StageDockApp } from './StageDockApp';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <StageDockApp />
    </StrictMode>
  );
}
