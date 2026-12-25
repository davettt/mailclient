/**
 * Encryption, backup and restore of the mail database, on made-up mail in throwaway folders.
 * The key comes from DB_KEY, so the Keychain is never touched.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3-multiple-ciphers');
const cipher = require('../dist/server/db/cipher');

const ROOT = path.join(__dirname, '..');
const KEY = crypto.randomBytes(32).toString('hex');
const OTHER_KEY = crypto.randomBytes(32).toString('hex');
const PORT = 13210;
let root;

const env = (dir, extra = {}) => ({
  ...process.env,
  DATA_DIR: dir,
  PORT: String(PORT),
  DB_KEY: KEY,
  DB_ENCRYPTION: 'off',
  BACKUP_DIR: '', // set here so this machine's .env cannot send test backups to a real drive
  ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  ...extra,
});

const run = (dir, args, { input = '', ...extra } = {}) => {
  const r = spawnSync('node', ['scripts/db.js', ...args], {
    cwd: ROOT,
    env: env(dir, extra),
    input,
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout + r.stderr };
};

async function withServer(dir, extra, fn) {
  const child = spawn('node', ['dist/server/index.js'], { cwd: ROOT, env: env(dir, extra) });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    for (let i = 0; i < 100 && child.exitCode === null && !log.includes('running on'); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    return await fn({ log: () => log, exitCode: child.exitCode });
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}

const get = async (dir, url) => {
  const token = fs.readFileSync(path.join(dir, 'api-token'), 'utf8');
  const res = await fetch(`http://127.0.0.1:${PORT}${url}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return res.json();
};

/** A database made by the real server, with gaps in its rowids like a mailbox in use. */
async function makeMailbox(name) {
  const dir = fs.mkdtempSync(path.join(root, `${name}-`));
  await withServer(dir, {}, ({ exitCode, log }) => assert.strictEqual(exitCode, null, log()));
  const db = new Database(path.join(dir, 'mail.db'));
  db.exec("INSERT INTO accounts (id, name, email) VALUES ('a1', 'Test', 'a@b.test')");
  db.exec(
    "INSERT INTO folders (id, account_id, name, path, type) VALUES ('f1', 'a1', 'Inbox', 'INBOX', 'inbox')",
  );
  const add = db.prepare(
    "INSERT INTO messages (id, account_id, folder_id, from_address, subject, date, body_text, snippet) VALUES (?, 'a1', 'f1', 'x@y.test', ?, ?, ?, 'x')",
  );
  for (let i = 1; i <= 60; i++)
    add.run(`m${i}`, `Subject ${i}`, 1700000000 + i, `body word${i}word`);
  db.exec('DELETE FROM messages WHERE CAST(substr(id, 2) AS INTEGER) % 3 = 0');
  db.prepare(
    "INSERT INTO attachments (id, message_id, filename, size, content) VALUES ('at1', 'm1', 'f.bin', 5000, ?)",
  ).run(crypto.randomBytes(5000));
  db.close();
  return dir;
}

const copyOf = (dir) => {
  const to = fs.mkdtempSync(path.join(root, 'copy-'));
  fs.cpSync(dir, to, { recursive: true });
  return to;
};
const dbFile = (dir) => path.join(dir, 'mail.db');
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const leftovers = (dir) =>
  fs.readdirSync(dir).filter((f) => /encrypting|restoring|partial/.test(f));

let plain;
let encrypted;
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mailclient-db-'));
  plain = await makeMailbox('plain');
  encrypted = copyOf(plain);
  const r = run(encrypted, ['encrypt'], { input: `${KEY}\n` });
  assert.strictEqual(r.code, 0, r.out);
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('encrypts mail.db and keeps the original under another name', () => {
  assert.strictEqual(cipher.fileState(dbFile(encrypted)), 'encrypted');
  const kept = fs.readdirSync(encrypted).filter((f) => f.startsWith('mail.db.unencrypted-'));
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(cipher.fileState(path.join(encrypted, kept[0])), 'plaintext');
  const bytes = fs.readFileSync(dbFile(encrypted));
  for (const text of ['Subject 1', 'word1word', 'a@b.test']) assert.ok(!bytes.includes(text), text);
  assert.strictEqual(fs.statSync(dbFile(encrypted)).mode & 0o777, 0o600);
  assert.deepStrictEqual(leftovers(encrypted), []);
});

test('the server reads the encrypted database and search finds the right emails', async () => {
  const dir = copyOf(encrypted);
  await withServer(dir, { DB_ENCRYPTION: 'on' }, async ({ exitCode, log }) => {
    assert.strictEqual(exitCode, null, log());
    assert.strictEqual((await get(dir, '/api/messages/unified?limit=100')).total, 40);
    for (const i of [1, 31, 59]) {
      const { messages } = await get(dir, `/api/messages/search/a1?q=word${i}word`);
      assert.deepStrictEqual(
        messages.map((m) => m.id),
        [`m${i}`],
      );
    }
  });
  assert.strictEqual(cipher.fileState(dbFile(dir)), 'encrypted');
});

test('the server refuses to start on a missing key, a wrong key or a readable file', async () => {
  const cases = [
    [encrypted, { DB_KEY: OTHER_KEY }, /key does not open/],
    [encrypted, { DB_KEY: OTHER_KEY, DB_ENCRYPTION: 'on' }, /key does not open/],
    [encrypted, { DB_KEY: '', DB_KEYCHAIN_SERVICE: 'mailclient-test-absent' }, /No database key/],
    [plain, { DB_ENCRYPTION: 'on' }, /is not encrypted/],
    [plain, { DB_ENCRYPTION: ' ON ' }, /is not encrypted/],
    [plain, { DB_ENCRYPTION: 'true' }, /must be on or off/],
  ];
  for (const [from, extra, message] of cases) {
    const dir = copyOf(from);
    const was = hash(dbFile(dir));
    await withServer(dir, extra, ({ exitCode, log }) => {
      assert.strictEqual(exitCode, 1, log());
      assert.match(log(), message);
    });
    assert.strictEqual(hash(dbFile(dir)), was, 'database untouched');
  }
});

test('a missing or empty database is never replaced by a new one', async () => {
  const refuses = (dir, extra, message) =>
    withServer(dir, extra, ({ exitCode, log }) => {
      assert.strictEqual(exitCode, 1, log());
      assert.match(log(), message);
    });
  const missing = fs.mkdtempSync(path.join(root, 'missing-'));
  await refuses(missing, { DB_ENCRYPTION: 'on' }, /is missing/);
  assert.strictEqual(fs.existsSync(dbFile(missing)), false);

  const empty = fs.mkdtempSync(path.join(root, 'empty-'));
  fs.writeFileSync(dbFile(empty), '');
  await refuses(empty, {}, /is empty/);

  const orphan = fs.mkdtempSync(path.join(root, 'orphan-'));
  fs.writeFileSync(`${dbFile(orphan)}-wal`, 'unmerged mail');
  await refuses(orphan, {}, /still there/);
  assert.strictEqual(fs.readFileSync(`${dbFile(orphan)}-wal`, 'utf8'), 'unmerged mail');
});

test('encrypt reports readable copies left by an interrupted attempt', () => {
  const dir = copyOf(plain);
  const partial = path.join(dir, 'mail.db.encrypting-20260101-000000000');
  fs.copyFileSync(dbFile(dir), partial);
  const refused = run(dir, ['encrypt'], { input: `${KEY}\n` });
  assert.strictEqual(refused.code, 1);
  assert.ok(refused.out.includes(partial), refused.out);
  fs.rmSync(partial);

  const old = path.join(dir, 'mail.db.unencrypted-20260101-000000000');
  fs.linkSync(dbFile(dir), old);
  const done = run(dir, ['encrypt'], { input: `${KEY}\n` });
  assert.strictEqual(done.code, 0, done.out);
  assert.strictEqual(done.out.match(/mail\.db\.unencrypted-/g).length, 2, done.out);
  assert.ok(done.out.includes(old));
});

test('Ctrl-C during encrypt leaves no half-finished readable copy', async () => {
  const dir = copyOf(plain);
  const child = spawn('node', ['scripts/db.js', 'encrypt'], { cwd: ROOT, env: env(dir) });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const watcher = setInterval(() => {
    if (leftovers(dir).length) child.kill('SIGINT');
  }, 1);
  child.stdin.end(`${KEY}\n`);
  await exited;
  clearInterval(watcher);
  assert.deepStrictEqual(leftovers(dir), []);
  assert.notStrictEqual(cipher.fileState(dbFile(dir)), 'missing');
});

test('encrypt changes nothing without the right recovery key', () => {
  const dir = copyOf(plain);
  const was = hash(dbFile(dir));
  assert.match(run(dir, ['encrypt'], { input: `${OTHER_KEY}\n` }).out, /does not match/);
  assert.match(run(dir, ['encrypt'], { input: '\n' }).out, /not a recovery key/);
  assert.strictEqual(run(dir, ['encrypt'], { input: '' }).code, 1);
  assert.strictEqual(hash(dbFile(dir)), was);
});

test('encrypt and restore refuse while another program has the database open', () => {
  const dir = copyOf(plain);
  const other = new Database(dbFile(dir), { readonly: true });
  other.prepare('SELECT count(*) FROM messages').get();
  const r = run(dir, ['encrypt'], { input: `${KEY}\n` });
  other.close();
  assert.match(r.out, /Another program has the mail database open/);
  assert.strictEqual(cipher.fileState(dbFile(dir)), 'plaintext');
  assert.deepStrictEqual(leftovers(dir), []);

  const enc = copyOf(encrypted);
  assert.strictEqual(run(enc, ['backup']).code, 0);
  const [name] = fs.readdirSync(path.join(enc, 'backups', 'manual'));
  const holder = cipher.openEncrypted(dbFile(enc), KEY);
  holder.pragma('journal_mode = WAL');
  holder.prepare('SELECT count(*) FROM messages').get();
  const was = hash(dbFile(enc));
  const refused = run(enc, ['restore', path.join(enc, 'backups', 'manual', name)]);
  assert.match(refused.out, /Another program has the mail database open/);
  assert.strictEqual(hash(dbFile(enc)), was);
  holder.close();
});

test('a backup taken while the database is in use includes the latest mail and restores', () => {
  const dir = copyOf(encrypted);
  const live = cipher.openEncrypted(dbFile(dir), KEY);
  live.pragma('journal_mode = WAL');
  live.exec("UPDATE messages SET subject = 'Only in the WAL' WHERE id = 'm1'");
  const r = run(dir, ['backup']);
  live.close();
  assert.strictEqual(r.code, 0, r.out);
  const folder = path.join(dir, 'backups', 'manual');
  const file = path.join(folder, fs.readdirSync(folder)[0]);
  assert.strictEqual(fs.readdirSync(folder).length, 1, 'no temporary files left');

  assert.match(run(dir, ['check', file], { input: `${KEY}\n`, DB_KEY: '' }).out, /40 emails/);
  assert.match(run(dir, ['check', file], { input: `${OTHER_KEY}\n` }).out, /does not open/);

  const change = cipher.openEncrypted(dbFile(dir), KEY);
  change.exec('DELETE FROM messages');
  change.close();
  const restored = run(dir, ['restore', file]);
  assert.strictEqual(restored.code, 0, restored.out);
  const db = cipher.openEncrypted(dbFile(dir), KEY);
  assert.strictEqual(db.prepare('SELECT count(*) AS n FROM messages').get().n, 40);
  assert.strictEqual(
    db.prepare("SELECT subject FROM messages WHERE id = 'm1'").get().subject,
    'Only in the WAL',
  );
  db.close();
  assert.strictEqual(fs.readdirSync(path.join(dir, 'backups', 'pre-restore')).length, 1);
});

test('restore refuses a raw copy whose latest mail is still in its -wal file', () => {
  const dir = copyOf(encrypted);
  const raw = path.join(dir, 'raw.db');
  fs.copyFileSync(dbFile(dir), raw);
  fs.writeFileSync(`${raw}-wal`, 'x');
  const was = hash(dbFile(dir));
  assert.match(run(dir, ['restore', raw]).out, /not in the backup file yet/);
  assert.strictEqual(hash(dbFile(dir)), was);
});

test('restore refuses a damaged backup and leaves the current database alone', () => {
  const dir = copyOf(encrypted);
  const bad = path.join(dir, 'bad.db');
  const bytes = fs.readFileSync(dbFile(dir));
  bytes.fill(0, bytes.length - 6000);
  fs.writeFileSync(bad, bytes);
  const was = hash(dbFile(dir));
  assert.strictEqual(run(dir, ['restore', bad]).code, 1);
  assert.strictEqual(hash(dbFile(dir)), was);
});

test('automatic backups: one a day, seven kept, weekly to another folder, never deleted there', async () => {
  const dir = await makeMailbox('auto');
  assert.strictEqual(run(dir, ['encrypt'], { input: `${KEY}\n` }).code, 0);
  const daily = path.join(dir, 'backups', 'daily');
  const external = fs.mkdtempSync(path.join(root, 'external-'));
  fs.mkdirSync(daily, { recursive: true });
  const name = (day) => `mail-202601${String(day).padStart(2, '0')}-000000000.db`;
  for (let day = 1; day <= 9; day++) fs.writeFileSync(path.join(external, name(day)), 'old');
  for (let day = 1; day <= 9; day++) fs.writeFileSync(path.join(daily, name(day)), 'old');
  fs.writeFileSync(path.join(daily, 'notes.txt'), 'not a backup');

  const first = run(dir, ['auto'], { BACKUP_DIR: external });
  assert.strictEqual(first.code, 0, first.out);
  const kept = fs.readdirSync(daily).filter((f) => f.endsWith('.db'));
  assert.strictEqual(kept.length, 7);
  assert.ok(!kept.includes(name(1)) && kept.includes(name(9)), 'the oldest went first');
  assert.ok(fs.existsSync(path.join(daily, 'notes.txt')), 'other files are left alone');
  assert.strictEqual(fs.readdirSync(external).length, 10, 'nothing is deleted outside');
  const newest = path.join(external, fs.readdirSync(external).sort().at(-1));
  assert.match(run(dir, ['check', newest], { input: `${KEY}\n` }).out, /1 accounts, 40 emails/);

  assert.strictEqual(run(dir, ['auto'], { BACKUP_DIR: external }).code, 0);
  assert.strictEqual(fs.readdirSync(daily).length, 8, 'no second copy on the same day');
  assert.strictEqual(fs.readdirSync(external).length, 10, 'nor in the same week');
  const missing = path.join(root, 'not-connected');
  assert.strictEqual(run(dir, ['auto'], { BACKUP_DIR: missing }).code, 0);
  assert.ok(!fs.existsSync(missing), 'a drive that is not connected is not created');
  assert.deepStrictEqual(
    fs.readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('.partial')),
    [],
  );
});
