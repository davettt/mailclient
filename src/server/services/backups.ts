import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { encryptionRequired } from '../db/cipher';

const DATA_DIR = process.env.DATA_DIR || './local_data';
const SCRIPT = path.join(__dirname, '../../../scripts/db.js');
const HOUR_MS = 60 * 60 * 1000;
const BACKUP_NAME = /^mail-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\d{3}\.db$/;

let running = false;
let lastError: string | null = null;

/** Runs in its own process: checking a large backup takes a while and would block the app. */
function runBackup(): void {
  if (running) return;
  running = true;
  const child = spawn(process.execPath, [SCRIPT, 'auto'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.on('error', (err) => (stderr += err.message));
  child.on('close', (code) => {
    running = false;
    lastError = code === 0 ? null : stderr.trim().slice(0, 300) || 'The backup did not finish.';
    if (lastError) console.error('Backup failed:', lastError);
  });
}

function newestIn(dir: string): number | null {
  try {
    // From the name (UTC): a cloned file can carry the original's dates.
    const times = fs.readdirSync(dir).flatMap((f) => {
      const [y, mo, d, h, mi, s] = (BACKUP_NAME.exec(f) || []).slice(1).map(Number);
      return y ? [Date.UTC(y, mo - 1, d, h, mi, s)] : [];
    });
    return times.length ? Math.max(...times) : null;
  } catch {
    return null; // not created yet, or the drive is not connected
  }
}

/** Backups are always encrypted, so they start once the mail database is. */
export function startBackups(): void {
  if (!encryptionRequired()) return;
  setTimeout(runBackup, 60_000).unref();
  setInterval(runBackup, HOUR_MS).unref();
}

export function backupStatus() {
  const external = process.env.BACKUP_DIR;
  const local = ['daily', 'manual']
    .map((tier) => newestIn(path.join(DATA_DIR, 'backups', tier)))
    .filter((t): t is number => t !== null);
  return {
    encrypted: encryptionRequired(),
    error: lastError,
    local: local.length ? Math.max(...local) : null,
    external: external ? newestIn(external) : null,
    externalConfigured: Boolean(external),
    externalConnected: Boolean(external && fs.existsSync(external)),
  };
}
