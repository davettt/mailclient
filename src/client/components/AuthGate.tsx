import React, { useEffect, useState } from 'react';
import { AUTH_REQUIRED_EVENT, hasBeenServed, hasToken, unlock } from '../hooks/auth';

export default function AuthGate({ children }: { children: React.ReactNode }) {
  const [locked, setLocked] = useState(!hasToken());
  // Once shown, the app stays mounted behind the lock so an open draft is not lost.
  const [opened, setOpened] = useState(hasToken());
  const [generation, setGeneration] = useState(0);
  const [token, setToken] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const lock = () => setLocked(true);
    window.addEventListener(AUTH_REQUIRED_EVENT, lock);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, lock);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      if (!(await unlock(token))) {
        setError('That token was not accepted.');
        return;
      }
      setToken('');
      // A stored token refused before anything loaded leaves an empty app: remount it.
      if (!hasBeenServed()) setGeneration((g) => g + 1);
      setOpened(true);
      setLocked(false);
    } catch {
      setError('Could not reach the mail server.');
    }
  };

  return (
    <>
      {opened && (
        // inert keeps focus and clicks out of the app behind the lock (React 18 has no typed prop).
        <div key={generation} style={{ display: 'contents' }} {...(locked ? { inert: '' } : {})}>
          {children}
        </div>
      )}
      {locked && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unlock-title"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 10000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--bg-primary)',
            color: 'var(--text-primary)',
          }}
        >
          <form onSubmit={submit} style={{ width: 380, padding: 24 }}>
            <h1 id="unlock-title" style={{ fontSize: 18, marginBottom: 12 }}>
              Unlock Mail
            </h1>
            <label
              htmlFor="api-token"
              style={{ display: 'block', fontSize: 13, lineHeight: 1.6, marginBottom: 12 }}
            >
              Run <code>npm run token:copy</code> in the mailclient folder, then paste the access
              token here. This browser remembers it.
            </label>
            <input
              id="api-token"
              type="password"
              autoComplete="off"
              autoFocus
              value={token}
              onChange={(e) => setToken(e.target.value)}
              style={{
                width: '100%',
                padding: '8px 12px',
                background: 'var(--bg-elevated)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-sm)',
              }}
            />
            {error && (
              <p role="alert" style={{ fontSize: 12, marginTop: 8, color: 'var(--red)' }}>
                {error}
              </p>
            )}
            <button
              type="submit"
              style={{
                marginTop: 12,
                padding: '8px 16px',
                background: 'var(--accent)',
                color: 'var(--accent-text)',
                border: 'none',
                borderRadius: 'var(--radius-sm)',
                cursor: 'pointer',
              }}
            >
              Unlock
            </button>
          </form>
        </div>
      )}
    </>
  );
}
