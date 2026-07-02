import { useEffect, useState } from 'react';
import { unlockIdentity, type Identity } from '@enveloped/core';
import { api, type AppState } from './api.js';
import { Setup } from './Setup.js';
import { Chat } from './Chat.js';

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    api
      .state()
      .then(setState)
      .catch((err) => setLoadError(String(err)));
  }, []);

  if (loadError) {
    return (
      <div className="center-screen">
        <div className="card">
          <h1>Enveloped</h1>
          <p className="error">Cannot reach the backend: {loadError}</p>
        </div>
      </div>
    );
  }
  if (!state) {
    return <div className="center-screen">Loading…</div>;
  }
  if (!state.setup) {
    return (
      <Setup
        onDone={(newState, id) => {
          setState(newState);
          setIdentity(id);
        }}
      />
    );
  }
  if (!identity) {
    return <Unlock state={state} onUnlocked={setIdentity} />;
  }
  return <Chat state={state} identity={identity} />;
}

function Unlock({ state, onUnlocked }: { state: AppState; onUnlocked: (id: Identity) => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const unlock = () => {
    if (!state.lockedIdentity || busy) return;
    setBusy(true);
    setError('');
    // Argon2id takes a moment by design; let the UI paint the busy state first.
    setTimeout(() => {
      try {
        onUnlocked(unlockIdentity(state.lockedIdentity!, pin));
      } catch {
        setError('Wrong passphrase.');
        setBusy(false);
      }
    }, 30);
  };

  return (
    <div className="center-screen">
      <div className="card">
        <h1>Enveloped</h1>
        <p className="tagline">Welcome back, {state.profile?.name ?? 'you'}.</p>
        <label>Passphrase</label>
        <input
          type="password"
          value={pin}
          autoFocus
          onChange={(e) => setPin(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && unlock()}
        />
        {error && <p className="error">{error}</p>}
        <div className="actions">
          <button className="primary" onClick={unlock} disabled={busy || !pin}>
            {busy ? 'Unlocking…' : 'Unlock'}
          </button>
        </div>
      </div>
    </div>
  );
}
