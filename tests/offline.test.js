/** Offline download against a made-up mail server. Needs a build first. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const Database = require('better-sqlite3-multiple-ciphers');
const { FakeImap } = require('./fake-imap');

const PORT = 13201;
const ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailclient-offline-'));
const imap = new FakeImap();
let child;
let log = '';

const mail = (id, { subject = `Subject ${id}`, body = `Body ${id}`, attach } = {}) => {
  const head = [
    `Message-ID: <${id}@example.test>`,
    `Subject: ${subject}`,
    'From: sender@example.test',
    'To: me@example.test',
    'Date: Mon, 05 Jan 2015 10:00:00 +0000',
    'MIME-Version: 1.0',
  ];
  if (!attach) return [...head, 'Content-Type: text/plain', '', body].join('\r\n');
  return [
    ...head,
    'Content-Type: multipart/mixed; boundary=b1',
    '',
    '--b1',
    'Content-Type: text/plain',
    '',
    body,
    '--b1',
    'Content-Type: application/pdf; name=file.pdf',
    'Content-Disposition: attachment; filename=file.pdf',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(attach).toString('base64'),
    '--b1--',
    '',
  ].join('\r\n');
};

const request = async (url, opts = {}) => {
  const token = fs.readFileSync(path.join(dataDir, 'api-token'), 'utf8');
  const res = await fetch(`http://127.0.0.1:${PORT}/api${url}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  return res.json();
};
const query = (sql, ...params) => {
  const db = new Database(path.join(dataDir, 'mail.db'));
  try {
    const statement = db.prepare(sql);
    return statement.reader ? statement.all(...params) : statement.run(...params);
  } finally {
    db.close();
  }
};
const count = (box) =>
  query(
    'SELECT COUNT(*) n FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.path = ?',
    box,
  )[0].n;

async function until(check, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const result = await check().catch(() => null);
    if (result) return result;
    if (child.exitCode !== null) throw new Error(`The server stopped\n${log}`);
    if (Date.now() > end) throw new Error(`Timed out: ${what}\n${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Starts a check now and waits for it to finish. */
async function pass() {
  const before = imap.count('LOGOUT') + imap.count('LOGIN');
  await request('/offline', { method: 'PUT', body: '{"enabled":true}' });
  return until(async () => {
    const status = await request('/offline');
    const started = imap.count('LOGOUT') + imap.count('LOGIN') > before;
    return started && !status.running && status;
  }, 'offline pass');
}

before(async () => {
  imap.box('INBOX');
  imap.box('Archive', '\\Archive');
  imap.box('Trash', '\\Trash');
  imap.box('Parent', '\\Noselect');
  for (let i = 1; i <= 300; i++) {
    imap.add('Archive', mail(`a${i}`, i === 7 ? { attach: 'pdf bytes' } : {}));
  }
  for (let i = 1; i <= 5; i++) imap.add('INBOX', mail(`i${i}`));
  imap.add('Trash', mail('t1'));

  const imapPort = await imap.listen();
  child = spawn('node', [path.join(__dirname, '..', 'dist', 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      ENCRYPTION_KEY,
      DB_ENCRYPTION: 'off', // set here so this machine's .env cannot change the test
      BACKUP_DIR: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok, 'server start');

  process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
  const { encrypt } = require('../dist/server/utils/crypto');
  query(
    "INSERT INTO accounts (id, name, email, imap_host, imap_port, password) VALUES ('acc', 'Test', 'me@example.test', '127.0.0.1', ?, ?)",
    imapPort,
    encrypt('made-up'),
  );
});

after(async () => {
  child?.kill('SIGTERM');
  await imap.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('nothing downloads until it is started', async () => {
  const status = await request('/offline');
  assert.strictEqual(status.enabled, false);
  assert.strictEqual(status.accounts[0].total, null);
  assert.strictEqual(imap.log.length, 0);
});

test('stores every email with its attachment, and changes nothing on the server', async () => {
  const status = await pass();
  const { stored, total, state } = status.accounts[0];
  assert.deepStrictEqual({ stored, total, state }, { stored: 305, total: 305, state: 'done' });
  assert.strictEqual(count('Trash'), 0, 'trash is left out');
  const [row] = query(
    `SELECT m.id, m.body_text, m.has_attachments, m.raw_source, a.content FROM messages m
     JOIN attachments a ON a.message_id = m.id WHERE m.message_id = '<a7@example.test>'`,
  );
  assert.strictEqual(row.body_text.trim(), 'Body a7');
  assert.strictEqual(row.has_attachments, 1);
  assert.strictEqual(row.content.toString(), 'pdf bytes');
  assert.strictEqual(row.raw_source, null, 'no second copy');
  const writes = imap.log.filter((l) =>
    /^(SELECT|(UID )?(STORE|COPY|MOVE|EXPUNGE)|APPEND)/.test(l),
  );
  assert.deepStrictEqual(writes, []);
  const search = await request('/messages/search/acc?q=a123');
  assert.strictEqual(search.messages.length, 1, 'old mail is searchable');
});

test('a second check downloads nothing again', async () => {
  const fetched = imap.count('UID FETCH');
  await pass();
  assert.strictEqual(imap.count('UID FETCH'), fetched);
});

test('a failed server search deletes nothing', async () => {
  imap.failSearch = true;
  const status = await pass();
  const [{ id }] = query("SELECT id FROM folders WHERE path = 'Archive'");
  await request(`/folders/${id}/sync`, { method: 'POST' });
  imap.failSearch = false;
  assert.strictEqual(status.accounts[0].state, 'error');
  assert.strictEqual(count('Archive'), 300);
});

test('a few deletions on the server are followed', async () => {
  const box = imap.boxes.get('Archive');
  [1, 2, 3].forEach((uid) => box.messages.delete(uid));
  await pass();
  assert.strictEqual(count('Archive'), 297);
});

test('an emptied folder is held until the user decides', async () => {
  const box = imap.boxes.get('Archive');
  const saved = new Map(box.messages);
  box.messages.clear();
  const { held } = await pass();
  assert.deepStrictEqual([held[0].folder, held[0].count], ['Archive', 297]);
  await request(`/folders/${held[0].folder_id}/sync`, { method: 'POST' });
  assert.strictEqual(count('Archive'), 297, 'opening the folder does not delete them either');

  const kept = await request(`/offline/held/${held[0].folder_id}`, {
    method: 'POST',
    body: '{"action":"keep"}',
  });
  assert.strictEqual(kept.count, 297);
  assert.strictEqual((await pass()).held.length, 0);
  assert.strictEqual(count('Archive'), 297, 'kept for good');

  saved.forEach((message, uid) => box.messages.set(uid, message));
  await pass();
  assert.strictEqual(count('Archive'), 297, 'matched again, not duplicated');

  box.messages.clear();
  const again = (await pass()).held[0];
  await request(`/offline/held/${again.folder_id}`, {
    method: 'POST',
    body: '{"action":"remove"}',
  });
  assert.strictEqual(count('Archive'), 0);
  saved.forEach((message, uid) => box.messages.set(uid, message));
  await pass();
  assert.strictEqual(count('Archive'), 297);
});

test('mail moved to another folder is not held', async () => {
  imap.box('Projects');
  const box = imap.boxes.get('Archive');
  const moving = [...box.messages].slice(0, 100);
  moving.forEach(([, m]) => imap.add('Projects', m.source));
  await pass();
  moving.forEach(([uid]) => box.messages.delete(uid));
  assert.strictEqual((await pass()).held.length, 0);
  assert.strictEqual(count('Archive'), 197);
  assert.strictEqual(count('Projects'), 100);
});

test('a second archive folder is listed once it holds mail', async () => {
  const archives = async () =>
    (await request('/folders/acc')).filter((f) => f.type === 'archive').map((f) => f.name);
  imap.box('Archives');
  await pass();
  assert.deepStrictEqual(await archives(), ['Archive']);
  imap.add('Archives', mail('second'));
  await pass();
  assert.deepStrictEqual(await archives(), ['Archive', 'Archives']);
  imap.boxes.delete('Archives');
  assert.strictEqual((await pass()).accounts[0].state, 'done', 'a deleted folder is no error');
  assert.strictEqual(count('Archives'), 1, 'and its mail stays');
});

test('a renumbered folder is matched again without duplicates', async () => {
  const box = imap.boxes.get('INBOX');
  const messages = [...box.messages.values()];
  box.messages.clear();
  box.uidValidity = 2;
  box.uidNext = 1000;
  messages.reverse().forEach((m) => imap.add('INBOX', m.source));
  await pass();
  assert.strictEqual(count('INBOX'), 5);
  const rows = query(
    "SELECT m.uid, m.message_id FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.path = 'INBOX'",
  );
  for (const { uid, message_id: id } of rows) {
    assert.ok(box.messages.get(uid).source.includes(id), `${id} has the right UID`);
  }
});

test('one email that breaks the connection does not stop the others', async () => {
  const uids = Array.from({ length: 10 }, (_, i) => imap.add('INBOX', mail(`n${i}`)));
  imap.dropOn = uids[4];
  const status = await pass();
  assert.strictEqual(status.accounts[0].failed, 1);
  assert.strictEqual(count('INBOX'), 14);
  imap.dropOn = null;
  assert.strictEqual((await pass()).accounts[0].failed, 0, 'pressing Start tries it again');
  assert.strictEqual(count('INBOX'), 15);
});

const body = (id) => query('SELECT body_text FROM messages WHERE message_id = ?', id)[0].body_text;
const idOf = (messageId) => query('SELECT id FROM messages WHERE message_id = ?', messageId)[0].id;
const sync = async (name) => {
  const [{ id }] = query('SELECT id FROM folders WHERE path = ?', name);
  return request(`/folders/${id}/sync`, { method: 'POST' });
};
const pause = () => request('/offline', { method: 'PUT', body: '{"enabled":false}' });

for (const fault of ['omit', 'blank']) {
  test(`an email the server sends badly (${fault}) is reported, then fetched`, async () => {
    imap[fault] = imap.add('INBOX', mail(fault));
    const bad = (await pass()).accounts[0];
    assert.strictEqual(bad.failed, 1);
    assert.strictEqual(
      query(
        'SELECT 1 FROM messages WHERE message_id = ? AND snippet IS NOT NULL',
        `<${fault}@example.test>`,
      ).length,
      0,
    );
    imap[fault] = null;
    assert.strictEqual((await pass()).accounts[0].failed, 0);
    assert.strictEqual(body(`<${fault}@example.test>`).trim(), `Body ${fault}`);
  });
}

test('a folder is only treated as Drafts or Trash by its whole name', async () => {
  imap.box('Draft contracts');
  imap.add('Draft contracts', mail('contract'));
  await pass();
  assert.strictEqual(count('Draft contracts'), 1);
});

test('opening an email after the server renumbers a folder never stores the wrong one', async () => {
  await pause();
  const box = imap.box('Renumbered');
  for (const id of ['r1', 'r2']) imap.add('Renumbered', mail(id));
  await request('/accounts/acc/sync', { method: 'POST' });
  await sync('Renumbered');
  const [first, second] = [...box.messages.values()];
  box.uidValidity = 9;
  box.messages = new Map([
    [1, second],
    [2, first],
  ]);
  await sync('INBOX'); // leaves the folder, so opening it again shows the new numbering
  await request(`/messages/${idOf('<r1@example.test>')}`);
  await pass();
  for (const id of ['r1', 'r2'])
    assert.strictEqual(body(`<${id}@example.test>`).trim(), `Body ${id}`);
});

test('an email whose move failed on the server is still stored', async () => {
  await pause();
  imap.add('INBOX', mail('moved'));
  await sync('INBOX');
  imap.refuseMove = true;
  await request(`/messages/${idOf('<moved@example.test>')}/archive`, { method: 'POST' });
  const [status] = (await pass()).accounts;
  assert.strictEqual(status.stored, status.total, 'and counted as stored');
  imap.refuseMove = false;
  assert.strictEqual(body('<moved@example.test>').trim(), 'Body moved');
});

test('two emails with one Message-ID do not break sync after renumbering', async () => {
  const box = imap.box('Twins');
  imap.add('Twins', mail('twin'));
  imap.add('Twins', mail('twin'));
  await pass();
  assert.strictEqual(count('Twins'), 2);
  box.uidValidity = 5;
  await pause();
  const result = await sync('Twins');
  assert.strictEqual(result.error, undefined);
  assert.deepStrictEqual(
    query(
      "SELECT uid FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.path = 'Twins' ORDER BY uid",
    ).map((m) => m.uid),
    [1, 2],
  );
});

test('reading works with no mail server, and an outage loses nothing', async () => {
  const total = count('Archive') + count('INBOX');
  const port = imap.server.address().port;
  await imap.close();
  await request('/offline', { method: 'PUT', body: '{"enabled":true}' });
  const status = await until(async () => {
    const s = await request('/offline');
    return s.accounts[0].state === 'error' && !s.running && s;
  }, 'outage');
  assert.ok(status.accounts[0].stored >= total);
  const [{ id }] = query("SELECT id FROM messages WHERE message_id = '<a50@example.test>'");
  assert.strictEqual((await request(`/messages/${id}`)).body_text.trim(), 'Body a50');
  assert.strictEqual(count('Archive') + count('INBOX'), total);
  await new Promise((r) => imap.server.listen(port, '127.0.0.1', r));
});
