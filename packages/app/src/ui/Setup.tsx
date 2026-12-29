import { useState } from 'react';
import { generateIdentity, lockIdentityWithLogin, type Identity } from '@enveloped/core';
import {
  ApiError,
  api,
  checkRelay,
  type AppState,
  type Mailbox,
  type MailboxTestResult,
} from './api.js';

interface Props {
  setupCodeRequired: boolean;
  defaultRelayUrl: string;
  onDone: (state: AppState, identity: Identity) => void;
}

export function Setup({ setupCodeRequired, defaultRelayUrl: suggestedRelay, onDone }: Props) {
  const [step, setStep] = useState(0);
  const [setupCode, setSetupCode] = useState('');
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
  const [allowInsecure, setAllowInsecure] = useState(false);
  const [hint, setHint] = useState('');
  const [testing, setTesting] = useState(false);
  /** Result for exactly the settings in `tested`; stale once a field changes. */
  const [result, setResult] = useState<{ tested: string; outcome: MailboxTestResult } | null>(null);
  const [relayUrl, setRelayUrl] = useState(suggestedRelay);
  /** Let the relay hold messages, instead of using an email account. */
  const [builtIn, setBuiltIn] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const mailbox: Mailbox = {
    address: address.trim(),
    imap: {
      host: imapHost.trim(),
      port: Number(imapPort),
      secure: Number(imapPort) === 993,
      user: mailUser.trim() || address.trim(),
      pass: mailPass,
    },
    smtp: {
      host: smtpHost.trim(),
      port: Number(smtpPort),
      secure: Number(smtpPort) === 465,
      user: mailUser.trim() || address.trim(),
      pass: mailPass,
    },
    allowInsecure,
  };
  const settingsKey = JSON.stringify(mailbox);
  const outcome = result?.tested === settingsKey ? result.outcome : null;
  const testPassed = Boolean(outcome?.imap.ok && outcome.smtp.ok);
  const mailboxComplete = Boolean(address && imapHost && smtpHost && mailPass);

  const describe = (err: unknown) => {
    if (err instanceof ApiError && err.status === 403) {
      return 'Wrong setup code. Go back and check the one in the server log.';
    }
    if (err instanceof ApiError && err.status === 429) {
      return 'Too many attempts. Wait a few minutes and try again.';
    }
    return err instanceof Error ? err.message : String(err);
  };

  /** Fill in server names from the address, never overwriting what was typed. */
  const discover = async () => {
    if (!address.includes('@') || imapHost || smtpHost) return;
    try {
      const { settings } = await api.discoverMailbox(address.trim(), setupCode);
      if (!settings) return;
      setImapHost((v) => v || settings.imap.host);
      setSmtpHost((v) => v || settings.smtp.host);
      setImapPort(String(settings.imap.port));
      setSmtpPort(String(settings.smtp.port));
      setHint(settings.hint ?? 'Server settings filled in from your address. Please check them.');
    } catch {
      /* a convenience only; the fields can be filled in by hand */
    }
  };

  const testConnection = async (): Promise<boolean> => {
    setTesting(true);
    setError('');
    try {
      const res = await api.testMailbox(mailbox, setupCode);
      setResult({ tested: settingsKey, outcome: res });
      return res.imap.ok && res.smtp.ok;
    } catch (err) {
      setError(describe(err));
      return false;
    } finally {
      setTesting(false);
    }
  };

  const nextFromMailbox = async () => {
    // A failed test for these exact settings has been seen: let them go on.
    if (outcome || (await testConnection())) {
      setError('');
      setStep(2);
    }
  };

  const finish = () => {
    setBusy(true);
    setError('');
    // Key generation + Argon2id run in the browser; nothing secret leaves it
    // except the passphrase-encrypted blob.
    setTimeout(async () => {
      try {
        const defaultRelayUrl = relayUrl.trim().replace(/\/+$/, '');
        if (!/^https?:\/\//.test(defaultRelayUrl)) {
          throw new Error('The relay address should start with https://');
        }
        await checkRelay(defaultRelayUrl, builtIn);
        const identity = generateIdentity();
        const { locked, loginKey } = lockIdentityWithLogin(identity, pin);
        await api.setup(
          { profile: { name, defaultRelayUrl }, lockedIdentity: locked, loginKey, mailbox: builtIn ? null : mailbox },
          setupCode,
        );
        onDone(await api.state(), identity);
      } catch (err) {
        setError(describe(err));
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
            {setupCodeRequired && (
              <>
                <label>Setup code (printed in the server log when it started)</label>
                <input value={setupCode} onChange={(e) => setSetupCode(e.target.value)} />
              </>
            )}
            <label>Your display name (shown to contacts you invite)</label>
            <input value={name} autoFocus onChange={(e) => setName(e.target.value)} />
            <label>Passphrase (logs you in and encrypts your identity key — cannot be recovered)</label>
            <input type="password" value={pin} onChange={(e) => setPin(e.target.value)} />
            <label>Repeat passphrase</label>
            <input type="password" value={pin2} onChange={(e) => setPin2(e.target.value)} />
            {pin && pin2 && pin !== pin2 && <p className="error">Passphrases don't match.</p>}
            <div className="actions">
              <button
                className="primary"
                disabled={!name || !pin || pin !== pin2 || (setupCodeRequired && !setupCode)}
                onClick={() => setStep(1)}
              >
                Next
              </button>
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <label className="check">
              <input type="radio" name="delivery" checked={builtIn} onChange={() => setBuiltIn(true)} />
              <span>
                <strong>Built-in mail server</strong> — nothing to set up. Your relay sends and
                receives the email itself, so you don't need an account anywhere else.
              </span>
            </label>
            <label className="check">
              <input type="radio" name="delivery" checked={!builtIn} onChange={() => setBuiltIn(false)} />
              <span>
                <strong>My own email account</strong> — messages are delivered to a mailbox you
                already have.
              </span>
            </label>
            {builtIn && (
              <div className="actions">
                <button onClick={() => setStep(0)}>Back</button>
                <button className="primary" onClick={() => setStep(2)}>
                  Next
                </button>
              </div>
            )}
          </>
        )}

        {step === 1 && !builtIn && (
          <>
            <p className="hint">
              Your real mailbox. This address stays private — contacts only ever see your
              aliases.
            </p>
            <label>Email address</label>
            <input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              onBlur={() => void discover()}
              placeholder="you@your-server.net"
            />
            {hint && <p className="hint">{hint}</p>}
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
            <label className="check">
              <input
                type="checkbox"
                checked={allowInsecure}
                onChange={(e) => setAllowInsecure(e.target.checked)}
              />
              Allow self-signed or missing encryption (only for a mail server on your own network)
            </label>
            {outcome && (
              <div className="test-result">
                <p className={outcome.imap.ok ? 'ok' : 'error'}>
                  {outcome.imap.ok ? '✓ Receiving (IMAP) works' : `✗ Receiving: ${outcome.imap.error}`}
                </p>
                <p className={outcome.smtp.ok ? 'ok' : 'error'}>
                  {outcome.smtp.ok ? '✓ Sending (SMTP) works' : `✗ Sending: ${outcome.smtp.error}`}
                </p>
              </div>
            )}
            {error && <p className="error">{error}</p>}
            <div className="actions">
              <button onClick={() => setStep(0)}>Back</button>
              <button disabled={!mailboxComplete || testing} onClick={() => void testConnection()}>
                {testing ? 'Testing…' : 'Test connection'}
              </button>
              <button
                className="primary"
                disabled={!mailboxComplete || testing}
                onClick={() => void nextFromMailbox()}
              >
                {outcome && !testPassed ? 'Continue anyway' : 'Next'}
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
