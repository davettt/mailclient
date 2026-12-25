import { useCallback, useEffect, useState } from 'react';
import { api, OfflineStatus } from '../hooks/api';

interface Props {
  onClose: () => void;
}

type AccountStatus = OfflineStatus['accounts'][number];

const POLL_MS = 3000;
const number = (n: number) => n.toLocaleString();
const date = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function describe(account: AccountStatus, status: OfflineStatus): string {
  if (account.state === 'error') return account.error || 'Could not download';
  if (!status.enabled) return account.total === null ? 'Not checked yet' : 'Paused';
  if (account.state === 'checking') return 'Checking what is missing';
  if (account.state === 'downloading') return 'Downloading';
  if (account.state === 'done') {
    const all = !account.failed && account.stored >= (account.total ?? 0);
    return all ? 'All stored on this computer' : 'Finished, some missing. Will try again';
  }
  return 'Waiting';
}

const buttonStyle = {
  padding: '8px 16px',
  background: 'var(--bg-elevated)',
  border: '1px solid var(--border)',
  borderRadius: 'var(--radius-md)',
  color: 'var(--text-secondary)',
  fontSize: 13,
  cursor: 'pointer',
};
const small = { fontSize: 12, color: 'var(--text-tertiary)', lineHeight: 1.5 };

export default function OfflineMail({ onClose }: Props) {
  const [status, setStatus] = useState<OfflineStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    try {
      await action();
      setStatus(await api.offline.status());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    const refresh = () => run(async () => {});
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [run]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const backups = status?.backups;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 150,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <div
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          background: 'var(--backdrop)',
          backdropFilter: 'blur(4px)',
        }}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="offline-mail-title"
        className="animate-fade-in"
        style={{
          position: 'relative',
          width: '90%',
          maxWidth: 520,
          maxHeight: '80vh',
          background: 'var(--bg-surface)',
          borderRadius: 'var(--radius-lg)',
          border: '1px solid var(--border)',
          boxShadow: 'var(--shadow-lg)',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div
          style={{
            padding: '20px 24px 16px',
            borderBottom: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
          }}
        >
          <h3 id="offline-mail-title" style={{ fontSize: 16, fontWeight: 500, flex: 1 }}>
            Offline Mail
          </h3>
          <button
            onClick={onClose}
            aria-label="Close"
            autoFocus
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--text-tertiary)',
              fontSize: 18,
              cursor: 'pointer',
              padding: '4px 8px',
            }}
          >
            ✕
          </button>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '16px 24px' }}>
          <p style={{ ...small, marginBottom: 12 }}>
            Downloads every email and attachment so you can read them without the internet. Trash,
            Spam and Drafts are left out. Nothing is marked as read.
          </p>
          {(error || status?.problem) && (
            <p role="alert" style={{ ...small, color: 'var(--red)', marginBottom: 12 }}>
              {error || status?.problem}
            </p>
          )}

          {status?.accounts.map((account) => (
            <div key={account.id} style={{ padding: '10px 0' }}>
              <div style={{ display: 'flex', gap: 12, fontSize: 13, marginBottom: 6 }}>
                <span
                  style={{
                    flex: 1,
                    color: 'var(--text-primary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {account.email}
                </span>
                <span style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                  {number(account.stored)}
                  {account.total !== null && ` of ${number(account.total)}`}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={`${account.email} stored`}
                aria-valuemin={0}
                aria-valuemax={account.total || 1}
                aria-valuenow={account.total === null ? 0 : account.stored}
                style={{
                  height: 6,
                  marginBottom: 4,
                  borderRadius: 3,
                  background: 'var(--border)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${account.total ? (account.stored / account.total) * 100 : 0}%`,
                    height: '100%',
                    background: 'var(--accent)',
                  }}
                />
              </div>
              <div
                style={{
                  ...small,
                  color: account.state === 'error' ? 'var(--red)' : 'var(--text-tertiary)',
                }}
              >
                {describe(account, status)}
                {account.failed > 0 && `. ${number(account.failed)} could not be downloaded`}
              </div>
            </div>
          ))}

          {status?.held.map((held) => (
            <div
              key={held.folder_id}
              style={{
                margin: '12px 0',
                padding: 12,
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
              }}
            >
              <p style={{ fontSize: 13, color: 'var(--text-primary)', marginBottom: 10 }}>
                {number(held.count)} emails are gone from {held.folder} on the server ({held.email}
                ). They are still here. If you did not delete them, keep them.
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  style={buttonStyle}
                  onClick={() => run(() => api.offline.resolveHeld(held.folder_id, 'keep'))}
                >
                  Keep them here
                </button>
                <button
                  style={{ ...buttonStyle, color: 'var(--red)' }}
                  onClick={() => {
                    if (confirming !== held.folder_id) {
                      setConfirming(held.folder_id);
                      return;
                    }
                    setConfirming(null);
                    run(() => api.offline.resolveHeld(held.folder_id, 'remove'));
                  }}
                >
                  {confirming === held.folder_id
                    ? `Delete ${number(held.count)} emails for good`
                    : 'Remove them here too'}
                </button>
              </div>
            </div>
          ))}

          {backups && (
            <div style={{ ...small, marginTop: 16 }}>
              <div style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>Backups</div>
              {!backups.encrypted ? (
                <div>Automatic backups start once the mail database is encrypted.</div>
              ) : (
                <>
                  <div>On this computer: {backups.local ? date(backups.local) : 'none yet'}</div>
                  <div>
                    On another drive:{' '}
                    {!backups.externalConfigured
                      ? 'not set up'
                      : backups.external
                        ? date(backups.external)
                        : backups.externalConnected
                          ? 'none yet'
                          : 'drive not connected'}
                  </div>
                  {backups.error && (
                    <div style={{ color: 'var(--red)' }}>Last backup failed: {backups.error}</div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {status && (
          <div
            style={{
              padding: '12px 24px 16px',
              borderTop: '1px solid var(--border)',
              display: 'flex',
              justifyContent: 'flex-end',
            }}
          >
            <button
              style={buttonStyle}
              onClick={() => run(() => api.offline.setEnabled(!status.enabled))}
            >
              {status.enabled ? 'Pause' : 'Start download'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
