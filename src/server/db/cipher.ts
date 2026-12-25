import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import Database, { Database as DatabaseType, Options } from 'better-sqlite3-multiple-ciphers';

const SECURITY = '/usr/bin/security';
const KEYCHAIN_ACCOUNT = 'mailclient';
const KEY_PATTERN = /^[0-9a-f]{64}$/;
const PLAINTEXT_HEADER = 'SQLite format 3\0';

export const keychainService = () => process.env.DB_KEYCHAIN_SERVICE || 'mailclient-db-key';

/** Anything but on, off or unset is an error: a typo must not turn the protection off. */
export function encryptionRequired(): boolean {
  const value = (process.env.DB_ENCRYPTION || 'off').trim().toLowerCase();
  if (value !== 'on' && value !== 'off') {
    throw new Error(`DB_ENCRYPTION must be on or off, not "${value}".`);
  }
  return value === 'on';
}

export const isValidKey = (key: string) => KEY_PATTERN.test(key);
export const generateKey = () => crypto.randomBytes(32).toString('hex');

export function fileState(file: string): 'missing' | 'empty' | 'plaintext' | 'encrypted' {
  if (!fs.existsSync(file)) return 'missing';
  if (fs.statSync(file).size === 0) return 'empty';
  const header = Buffer.alloc(PLAINTEXT_HEADER.length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return header.toString('latin1') === PLAINTEXT_HEADER ? 'plaintext' : 'encrypted';
}

/**
 * The database key: DB_KEY where there is no Keychain (tests, other systems), otherwise the
 * macOS login Keychain. Apple's own tool reads it, so access does not depend on how Node or
 * this app is signed. Returns null only when no key has been stored.
 */
export function readKey(): string | null {
  let key = process.env.DB_KEY;
  if (!key) {
    if (process.platform !== 'darwin') return null;
    try {
      key = execFileSync(
        SECURITY,
        ['find-generic-password', '-s', keychainService(), '-a', KEYCHAIN_ACCOUNT, '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
    } catch (err) {
      if ((err as { status?: number }).status === 44) return null; // no such item
      throw new Error('Could not read the database key: the macOS Keychain may be locked.');
    }
  }
  if (!isValidKey(key)) throw new Error('The stored database key is not 64 hex characters.');
  return key;
}

/** Stores a new key. Refuses to replace one: the old key may still open a database or backup. */
export function storeKey(key: string): void {
  if (!isValidKey(key)) throw new Error('The database key must be 64 hex characters.');
  if (process.platform !== 'darwin') throw new Error('Storing the key needs the macOS Keychain.');
  if (readKey() !== null) throw new Error('A database key is already stored. It was not changed.');
  // Sent on stdin: command-line arguments are visible to other programs.
  execFileSync(SECURITY, ['-i'], {
    input: `add-generic-password -s "${keychainService()}" -a ${KEYCHAIN_ACCOUNT} -w ${key}\n`,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (readKey() !== key) throw new Error('The Keychain did not store the key.');
}

/** SQLCipher 4 format, so other tools can open the file with the same key. */
export function applyKey(db: DatabaseType, key: string, action: 'key' | 'rekey' = 'key'): void {
  if (!isValidKey(key)) throw new Error('The database key must be 64 hex characters.');
  db.pragma("cipher = 'sqlcipher'");
  db.pragma('legacy = 4');
  db.pragma(`${action} = "x'${key}'"`);
}

/** Opens an encrypted file and proves the key is right before returning it. */
export function openEncrypted(file: string, key: string, options: Options = {}): DatabaseType {
  const db = new Database(file, options);
  try {
    applyKey(db, key);
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return db;
  } catch (err) {
    db.close();
    if ((err as { code?: string }).code === 'SQLITE_NOTADB') {
      throw new Error('The key does not open this database.');
    }
    throw err;
  }
}

/** Files SQLite keeps beside a database that can hold mail not yet in the main file. */
export const pendingFiles = (file: string) =>
  [`${file}-wal`, `${file}-journal`].filter((f) => fs.existsSync(f) && fs.statSync(f).size > 0);

/**
 * Opens the mail database. Never falls back: an encrypted file without its key, a readable
 * file where encryption is required, or a database that has gone missing stops the app rather
 * than starting with other data. SQLite would treat an empty file as a new database.
 */
export function openMailDatabase(file: string): DatabaseType {
  const required = encryptionRequired();
  const state = fileState(file);
  if (state === 'empty') throw new Error(`${file} is empty. Restore a backup or move it away.`);
  if (state === 'missing') {
    const pending = pendingFiles(file);
    if (pending.length) throw new Error(`${file} is missing but ${pending[0]} is still there.`);
    if (required) {
      throw new Error(`${file} is missing. Restore a backup with: npm run db -- restore <file>`);
    }
    return new Database(file);
  }
  if (state === 'plaintext') {
    if (required) {
      throw new Error(`DB_ENCRYPTION is on but ${file} is not encrypted.`);
    }
    return new Database(file);
  }
  const key = readKey();
  if (!key) throw new Error(`No database key found for ${file}. Run: npm run db -- key-import`);
  return openEncrypted(file, key);
}
