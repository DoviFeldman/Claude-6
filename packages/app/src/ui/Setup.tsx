import { useState } from 'react';
import { generateIdentity, lockIdentity, type Identity } from '@enveloped/core';
import { api, type AppState } from './api.js';

interface Props {
  onDone: (state: AppState, identity: Identity) => void;
}

export function Setup({ onDone }: Props) {
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [address, setAddress] = useState('');
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState('993');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('465');
  const [mailUser, setMailUser] = useState('');
  const [mailPass, setMailPass] = useState('');
  const [relayUrl, setRelayUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const finish = () => {
    setBusy(true);
    setError('');
    // Key generation + Argon2id run in the browser; nothing secret leaves it
    // except the passphrase-encrypted blob.
    setTimeout(async () => {
      try {
        const identity = generateIdentity();
        const locked = lockIdentity(identity, pin);
        const payload = {
          profile: { name, defaultRelayUrl: relayUrl.replace(/\/+$/, '') },
          lockedIdentity: locked,
          mailbox: {
            address,
            imap: {
              host: imapHost,
              port: Number(imapPort),
              secure: Number(imapPort) === 993,
              user: mailUser || address,
              pass: mailPass,
            },
            smtp: {
              host: smtpHost,
              port: Number(smtpPort),
              secure: Number(smtpPort) === 465,
              user: mailUser || address,
              pass: mailPass,
            },
          },
        };
        await api.setup(payload);
        onDone(await api.state(), identity);
      } catch (err) {
        setError(String(err));
        setBusy(false);
      }
    }, 30);
  };

  return (
    <div className="center-screen">
      <div className="card">
        <h1>Enveloped</h1>
        <p className="tagline">Encrypted messaging over email you control.</p>

        {step === 0 && (
          <>
            <label>Your display name (shown to contacts you invite)</label>
            <input value={name} autoFocus onChange={(e) => setName(e.target.value)} />
            <label>Passphrase (encrypts your identity key — cannot be recovered)</label>
            <input type="password" value={pin} onChange={(e) => setPin(e.target.value)} />
            <label>Repeat passphrase</label>
            <input type="password" value={pin2} onChange={(e) => setPin2(e.target.value)} />
            {pin && pin2 && pin !== pin2 && <p className="error">Passphrases don't match.</p>}
            <div className="actions">
              <button
                className="primary"
                disabled={!name || !pin || pin !== pin2}
                onClick={() => setStep(1)}
              >
                Next
              </button>
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <p className="hint">
              Your real mailbox. This address stays private — contacts only ever see your
              aliases.
            </p>
            <label>Email address</label>
            <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="you@your-server.net" />
            <label>IMAP server / port</label>
            <div className="row">
              <input value={imapHost} onChange={(e) => setImapHost(e.target.value)} placeholder="mail.your-server.net" />
              <input value={imapPort} onChange={(e) => setImapPort(e.target.value)} style={{ width: 90 }} />
            </div>
            <label>SMTP server / port</label>
            <div className="row">
              <input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="mail.your-server.net" />
              <input value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} style={{ width: 90 }} />
            </div>
            <label>Mail username (blank = email address)</label>
            <input value={mailUser} onChange={(e) => setMailUser(e.target.value)} />
            <label>Mail password</label>
            <input type="password" value={mailPass} onChange={(e) => setMailPass(e.target.value)} />
            <div className="actions">
              <button onClick={() => setStep(0)}>Back</button>
              <button
                className="primary"
                disabled={!address || !imapHost || !smtpHost || !mailPass}
                onClick={() => setStep(2)}
              >
                Next
              </button>
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <p className="hint">
              A relay hosts your disposable aliases on a neutral domain, so your own domain
              never appears in your messages. Use a community relay you trust, or one you host
              for your circle.
            </p>
            <label>Relay URL</label>
            <input
              value={relayUrl}
              onChange={(e) => setRelayUrl(e.target.value)}
              placeholder="https://relay.example.net"
            />
            {error && <p className="error">{error}</p>}
            <div className="actions">
              <button onClick={() => setStep(1)}>Back</button>
              <button className="primary" disabled={!relayUrl || busy} onClick={finish}>
                {busy ? 'Creating identity…' : 'Finish'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
