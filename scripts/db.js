/**
 * Mail database encryption, backup and restore. Usage: npm run db -- <command>
 *
 *   key-create       Create the database key, store it in the Keychain and copy it to the
 *                    clipboard, to save as the recovery key
 *   key-check        Check a saved recovery key against the Keychain
 *   key-import       Store a recovery key in this Mac's Keychain (new or repaired Mac)
 *   encrypt          Encrypt mail.db. The original is renamed, never deleted
 *   backup [dir]     Write an encrypted backup (default: DATA_DIR/backups/manual)
 *   auto             The app runs this hourly: a daily local backup, and a weekly one in BACKUP_DIR
 *   check <file>     Open a backup using only a recovery key you type in
 *   restore <file>   Replace mail.db with a backup, after saving a copy of the current one
 *
 * Needs a build first: the encryption code is shared with the server.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const readline = require('readline');
const Database = require('better-sqlite3-multiple-ciphers');
const cipher = require('../dist/server/db/cipher');

const dataDir = path.resolve(__dirname, '..', process.env.DATA_DIR || './local_data');
const dbPath = path.join(dataDir, 'mail.db');
const stamp = () =>
  new Date()
    .toISOString()
    .replace(/[-:.Z]/g, '')
    .replace('T', '-');
const siblings = (prefix) =>
  fs
    .readdirSync(dataDir)
    .filter((f) => f.startsWith(prefix))
    .map((f) => path.join(dataDir, f));
const removeTemp = (file) =>
  ['', '-wal', '-shm', '-journal'].forEach((s) => fs.rmSync(file + s, { force: true }));

/** Reads one line without showing it. */
function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
    process.stdout.write(question);
    rl.once('line', (line) => {
      resolve(line.trim().toLowerCase()); // before close(), whose event resolves to ''
      rl.close();
      process.stdout.write('\n');
    });
    rl.once('close', () => resolve(''));
  });
}

async function askForKey() {
  const key = await ask('Paste the recovery key (it will not be shown): ');
  if (!cipher.isValidKey(key))
    throw new Error('That is not a recovery key (64 characters, 0-9 a-f).');
  return key;
}

async function confirmRecoveryKey() {
  const stored = cipher.readKey();
  if (!stored) throw new Error('No database key yet. Run: npm run db -- key-create');
  if ((await askForKey()) !== stored) throw new Error('That key does not match the stored key.');
  return stored;
}

/**
 * Ctrl-C or a closed terminal would otherwise end the program before it can remove a readable
 * half-finished copy. The work is synchronous, so a signal now waits for it to finish.
 */
function finishBeforeStopping() {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {});
}

function needSpace(bytes, dir = dataDir) {
  const { bavail, bsize } = fs.statfsSync(dir);
  if (bavail * bsize < bytes)
    throw new Error(`Not enough disk space: needs ${Math.ceil(bytes / 1e6)} MB.`);
}

// Copied by another process: closing a file SQLite has open would drop this process's locks.
// An exact copy, not VACUUM INTO, which can renumber the rowids the search index points at.
function copyExact(from, to) {
  execFileSync('/bin/cp', [from, to]);
  fs.chmodSync(to, 0o600);
  const fd = fs.openSync(to, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Leaving WAL mode fails while any other program has the database open, so this proves the
 * mail app and mail tools are stopped. It also folds the WAL into the main file.
 */
function takeExclusive(db) {
  let mode;
  try {
    db.pragma('busy_timeout = 1000');
    mode = db.pragma('journal_mode = DELETE', { simple: true });
    if (mode === 'delete') db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    if (!String(err.code).startsWith('SQLITE_BUSY')) throw err;
    mode = 'busy';
  }
  if (mode !== 'delete') {
    throw new Error(
      'Another program has the mail database open. Stop the mail app (npm run pm2:stop) and quit apps that use the mail tools, then try again. Nothing was changed.',
    );
  }
}

/** Fingerprint of every table, including rowids where a table has them. */
function fingerprint(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND rootpage > 0 ORDER BY name")
    .all();
  const result = {};
  for (const { name } of tables) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    let rows;
    try {
      rows = db.prepare(`SELECT rowid AS _rowid, * FROM ${quoted}`);
    } catch {
      rows = db.prepare(`SELECT * FROM ${quoted}`); // WITHOUT ROWID
    }
    const hash = crypto.createHash('sha256');
    let count = 0;
    // Exact integers, so a large number or a 1 that became 1.0 counts as a difference.
    for (const row of rows.raw().safeIntegers().iterate()) {
      count++;
      for (const value of row) {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
        const type = Buffer.isBuffer(value) ? 'blob' : value === null ? 'null' : typeof value;
        hash.update(`${type}:${bytes.length}:`).update(bytes);
      }
    }
    result[name] = `${count} rows ${hash.digest('hex')}`;
  }
  result['(schema)'] = JSON.stringify(
    db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
  );
  return result;
}

function searchIndexOk(db) {
  try {
    db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)");
    return true;
  } catch {
    return false;
  }
}

function assertHealthy(db) {
  const result = db.pragma('integrity_check', { simple: true });
  if (result !== 'ok') throw new Error(`Database integrity check failed: ${result}`);
}

function countMail(db) {
  const n = (table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  return `${n('accounts')} accounts, ${n('messages')} emails, ${n('attachments')} attachments`;
}

function createKey() {
  if (process.platform !== 'darwin') throw new Error('key-create needs the macOS Keychain.');
  const key = cipher.generateKey();
  cipher.storeKey(key);
  execFileSync('/usr/bin/pbcopy', { input: key });
  console.log('Database key created, stored in the Keychain and copied to the clipboard.');
  console.log('Save it now as your recovery key. Without it, backups cannot be opened if this Mac');
  console.log('is lost. Then run: npm run db -- key-check');
  console.log('Afterwards copy something else, so the key does not stay on the clipboard.');
}

async function encrypt() {
  if (cipher.fileState(dbPath) !== 'plaintext')
    throw new Error('mail.db is missing or already encrypted.');
  const unfinished = siblings('mail.db.encrypting-');
  if (unfinished.length) {
    throw new Error(
      `An earlier attempt was interrupted and left a copy that may be readable. Delete it, then try again:\n  ${unfinished.join('\n  ')}`,
    );
  }
  const key = await confirmRecoveryKey();
  finishBeforeStopping();
  needSpace(fs.statSync(dbPath).size * 3.2);
  const temp = path.join(dataDir, `mail.db.encrypting-${stamp()}`);
  const original = path.join(dataDir, `mail.db.unencrypted-${stamp()}`);
  const source = new Database(dbPath);
  try {
    takeExclusive(source);
    assertHealthy(source);
    const before = fingerprint(source);
    copyExact(dbPath, temp);

    const converting = new Database(temp);
    try {
      cipher.applyKey(converting, key, 'rekey');
    } finally {
      converting.close();
    }
    if (cipher.fileState(temp) !== 'encrypted') throw new Error('The copy was not encrypted.');

    const encrypted = cipher.openEncrypted(temp, key);
    try {
      assertHealthy(encrypted);
      const after = fingerprint(encrypted);
      const names = new Set([...Object.keys(before), ...Object.keys(after)]);
      const changed = [...names].filter((name) => before[name] !== after[name]);
      if (changed.length)
        throw new Error(`Content differs after encrypting: ${changed.join(', ')}`);
      if (!searchIndexOk(encrypted)) {
        console.log(
          'Note: the search index was already out of step with the mail. It is unchanged.',
        );
      }
      console.log(`Checked: ${countMail(encrypted)}, identical to the original.`);
    } finally {
      encrypted.close();
    }
    // The original keeps a second name before the encrypted file takes over mail.db, so
    // there is no moment without a database.
    fs.linkSync(dbPath, original);
    fs.renameSync(temp, dbPath);
  } catch (err) {
    removeTemp(temp);
    throw err;
  } finally {
    source.close();
  }
  console.log('mail.db is now encrypted. Set DB_ENCRYPTION=on in .env, start the mail app, and');
  console.log('restart any other program that reads the mail database.');
  console.log('Readable copies still in the data folder, to delete once you are sure all is well:');
  siblings('mail.db.unencrypted-').forEach((f) => console.log(`  ${f}`));
  console.log('Time Machine and other backups made before now also hold readable copies.');
}

// On APFS a clone is instant and shares its space with the original until either changes.
function cloneFile(from, to) {
  execFileSync('/bin/cp', [process.platform === 'darwin' ? '-c' : '--reflink=auto', from, to]);
  fs.chmodSync(to, 0o600);
}

const sameDisk = (a, b) => fs.statSync(a).dev === fs.statSync(b).dev;

/** Copies a database that may be in use. The write lock keeps the file and its WAL in step. */
function snapshot(target) {
  const key = cipher.readKey();
  if (!key) throw new Error('No database key found.');
  if (cipher.fileState(dbPath) !== 'encrypted') throw new Error('mail.db is not encrypted.');
  finishBeforeStopping();
  const dir = path.dirname(target);
  const staging = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const size = fs.statSync(dbPath).size;
  needSpace(size * 1.2, staging);
  const elsewhere = !sameDisk(staging, dir);
  if (elsewhere) needSpace(size * 1.1, dir);
  if (fs.existsSync(target)) throw new Error(`${target} already exists.`);
  // Copied beside mail.db first, so the app is locked only for a moment even when the
  // backup goes to a slow external drive.
  const temp = path.join(staging, `.partial-${stamp()}`);
  const outside = `${target}.partial`;
  const db = cipher.openEncrypted(dbPath, key);
  try {
    db.pragma('busy_timeout = 10000');
    db.exec('BEGIN IMMEDIATE');
    try {
      cloneFile(dbPath, temp);
      if (fs.existsSync(`${dbPath}-wal`)) cloneFile(`${dbPath}-wal`, `${temp}-wal`);
    } finally {
      db.exec('COMMIT');
    }
    db.close();
    const copy = cipher.openEncrypted(temp, key);
    let summary;
    try {
      copy.pragma('journal_mode = DELETE');
      assertHealthy(copy);
      summary = countMail(copy);
    } finally {
      copy.close();
    }
    if (elsewhere) {
      copyExact(temp, outside);
      summary = inspect(outside, key); // the copy on the other drive, read back
      fs.renameSync(outside, target);
      removeTemp(temp);
    } else {
      fs.renameSync(temp, target);
    }
    console.log(`Checked: ${summary}.`);
  } catch (err) {
    removeTemp(temp);
    if (elsewhere) removeTemp(outside);
    throw err;
  } finally {
    if (db.open) db.close();
  }
}

function backup(dir) {
  const target = path.join(
    path.resolve(dir || path.join(dataDir, 'backups', 'manual')),
    `mail-${stamp()}.db`,
  );
  snapshot(target);
  console.log(`Encrypted backup saved: ${target}`);
}

const KEEP_DAILY = 7;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const BACKUP_NAME = /^mail-\d{8}-\d{9}\.db$/;

const backupsIn = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => BACKUP_NAME.test(f))
        .sort()
        .map((f) => path.join(dir, f))
    : [];

// From the name (UTC): a cloned file can carry the original's dates.
const takenAt = (file) =>
  new Date(
    path
      .basename(file)
      .replace(/^mail-(....)(..)(..)-(..)(..)(..)(...)\.db$/, '$1-$2-$3T$4:$5:$6.$7Z'),
  );

/** Daily local backup, and a weekly one in BACKUP_DIR while that drive is connected. */
function auto() {
  // Left by a power cut. Another run may own a recent one.
  const staging = path.join(dataDir, 'backups');
  if (fs.existsSync(staging)) {
    for (const f of fs.readdirSync(staging).filter((name) => name.startsWith('.partial-'))) {
      const file = path.join(staging, f);
      if (Date.now() - fs.statSync(file).mtimeMs > WEEK_MS / 7) removeTemp(file);
    }
  }
  const daily = path.join(staging, 'daily');
  const last = backupsIn(daily).at(-1);
  const today = new Date().toDateString();
  if (!last || takenAt(last).toDateString() !== today) {
    backup(daily);
    // Only the app's own daily copies, and only once a newer one has been checked.
    backupsIn(daily)
      .slice(0, -KEEP_DAILY)
      .forEach((f) => fs.rmSync(f));
  }
  const external = process.env.BACKUP_DIR;
  if (!external || !fs.existsSync(external)) return; // drive not connected
  const newest = backupsIn(external).at(-1);
  if (!newest || Date.now() - takenAt(newest) > WEEK_MS) backup(external);
}

function inspect(file, key) {
  if (cipher.fileState(file) !== 'encrypted')
    throw new Error(`${file} is missing or not encrypted.`);
  const db = cipher.openEncrypted(file, key, { readonly: true });
  try {
    assertHealthy(db);
    return countMail(db);
  } finally {
    db.close();
  }
}

async function check(file) {
  if (!file) throw new Error('Give the backup file to check.');
  console.log(`Backup is good: ${inspect(path.resolve(file), await askForKey())}.`);
}

function restore(file) {
  if (!file) throw new Error('Give the backup file to restore.');
  const source = path.resolve(file);
  if (source === dbPath) throw new Error('That is the current database, not a backup.');
  const key = cipher.readKey();
  if (!key) throw new Error('No database key found. Run: npm run db -- key-import');
  const pending = [...cipher.pendingFiles(source)];
  if (pending.length) {
    throw new Error(
      `${pending[0]} may hold mail that is not in the backup file yet. Use a backup made with: npm run db -- backup`,
    );
  }
  const state = cipher.fileState(dbPath);
  if (state === 'plaintext') throw new Error('mail.db is not encrypted, so it was left alone.');
  if (state !== 'encrypted' && cipher.pendingFiles(dbPath).length) {
    throw new Error(
      `mail.db is ${state} but ${cipher.pendingFiles(dbPath)[0]} is there. Move that file away first.`,
    );
  }
  finishBeforeStopping();
  needSpace(fs.statSync(source).size * 2.5);
  const temp = path.join(dataDir, `mail.db.restoring-${stamp()}`);
  let current;
  let summary;
  try {
    copyExact(source, temp);
    summary = inspect(temp, key);
    if (state === 'encrypted') {
      try {
        current = cipher.openEncrypted(dbPath, key);
      } catch (err) {
        throw new Error(
          `The current mail.db cannot be opened (${err.message}) Move it aside, then restore again.`,
        );
      }
      takeExclusive(current);
      const saved = path.join(dataDir, 'backups', 'pre-restore', `mail-${stamp()}.db`);
      fs.mkdirSync(path.dirname(saved), { recursive: true, mode: 0o700 });
      fs.linkSync(dbPath, saved); // keeps the current file itself, not a copy of it
      console.log(`Current database saved first: ${saved}`);
    }
    fs.renameSync(temp, dbPath);
  } catch (err) {
    removeTemp(temp);
    throw err;
  } finally {
    if (current) current.close();
  }
  console.log(`Restored: ${summary}. Start the mail app.`);
}

const commands = {
  'key-create': createKey,
  'key-check': async () => {
    await confirmRecoveryKey();
    console.log('The recovery key is correct.');
  },
  'key-import': async () => {
    cipher.storeKey(await askForKey());
    console.log('Key stored in the Keychain.');
  },
  encrypt,
  backup,
  auto,
  check,
  restore,
};

const [name, argument] = process.argv.slice(2);
if (!Object.hasOwn(commands, name || '')) {
  console.error(`Usage: npm run db -- <${Object.keys(commands).join('|')}>`);
  process.exit(1);
}
Promise.resolve()
  .then(() => commands[name](argument))
  .catch((err) => {
    console.error(`Stopped: ${err.message}`);
    process.exit(1);
  });
