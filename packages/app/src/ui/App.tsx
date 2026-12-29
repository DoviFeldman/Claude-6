import { useEffect, useState } from 'react';
import {
  deriveKeys,
  makeRelayAuthHeader,
  openLockedIdentity,
  type Identity,
} from '@enveloped/core';
import { ApiError, api, onSessionLost, type AppState } from './api.js';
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
    // Back to the unlock screen, e.g. after the backend restarted.
    onSessionLost(() => {
      setIdentity(null);
      void api.state().then(setState);
    });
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
        setupCodeRequired={state.setupCodeRequired}
        defaultRelayUrl={state.defaultRelayUrl ?? ''}
        onDone={(newState, id) => {
          setState(newState);
          setIdentity(id);
        }}
      />
    );
  }
  if (!identity) {
    return (
      <Unlock
        state={state}
        onUnlocked={(newState, id) => {
          setState(newState);
          setIdentity(id);
        }}
      />
    );
  }
  return <Chat state={state} identity={identity} />;
}

function Unlock({
  state,
  onUnlocked,
}: {
  state: AppState;
  onUnlocked: (state: AppState, id: Identity) => void;
}) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const unlock = () => {
    if (busy) return;
    setBusy(true);
    setError('');
    // Argon2id takes a moment by design; let the UI paint the busy state first.
    setTimeout(async () => {
      try {
        // Already logged in on this browser (a reload) means the full blob is here.
        const kdf = state.kdf ?? state.lockedIdentity;
        if (!kdf) throw new Error('No identity on this server.');
        const { unlockKey, loginKey } = deriveKeys(pin, kdf);
        let proof: string | undefined;
        if (state.loginUpgrade && state.lockedIdentity) {
          const identity = openLockedIdentity(state.lockedIdentity, unlockKey.slice());
          proof = makeRelayAuthHeader(identity, 'POST', '/api/login', loginKey);
        }
        await api.login(loginKey, proof);
        const fresh = await api.state();
        if (!fresh.lockedIdentity) throw new Error('Login did not stick. Are cookies blocked?');
        onUnlocked(fresh, openLockedIdentity(fresh.lockedIdentity, unlockKey));
      } catch (err) {
        if (err instanceof ApiError && err.status === 429) {
          setError('Too many attempts. Wait a few minutes and try again.');
        } else if (err instanceof ApiError && err.status !== 401) {
          setError(`Cannot reach the backend: ${err.message}`);
        } else if (err instanceof TypeError) {
          setError('Cannot reach the backend. Is it running?');
        } else if (err instanceof ApiError || state.loginUpgrade) {
          setError('Wrong passphrase.');
        } else {
          setError(String(err));
        }
        setBusy(false);
      }
    }, 30);
  };

  return (
    <div className="center-screen">
      <div className="card">
        <h1>Enveloped</h1>
        <p className="tagline">Welcome back.</p>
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
