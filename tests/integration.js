/**
 * Tier 2 integration tests — the network exposure guards
 * (project-standards § Network Exposure) hold on the built server.
 *
 * Runs against a throwaway server and empty database (see harness.js).
 */
const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3-multiple-ciphers');

const FAKE_ID = '00000000-0000-0000-0000-000000000000';

// fetch() forbids overriding Host, so the rebinding test uses a raw request.
function rawGet(port, urlPath, host) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, headers: { host } },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

module.exports = async function run(port, dataDir, token) {
  // Shadows fetch: the app always sends the token. Token tests use globalThis.fetch.
  const fetch = (url, opts = {}) =>
    globalThis.fetch(url, {
      ...opts,
      headers: { authorization: `Bearer ${token}`, ...opts.headers },
    });
  const base = `http://127.0.0.1:${port}`;
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failed++;
      console.log(`  ✗ ${name}: ${err.message}`);
    }
  }

  console.log(`\nIntegration tests against ${base}\n`);

  await test('health reports ok', async () => {
    const res = await fetch(`${base}/api/health`);
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.status, 'ok');
  });

  await test('accepts the app hosts', async () => {
    assert.strictEqual((await rawGet(port, '/api/health', `127.0.0.1:${port}`)).status, 200);
    assert.strictEqual((await rawGet(port, '/api/health', `localhost:${port}`)).status, 200);
  });

  await test('rejects requests with a foreign Host header (DNS rebinding)', async () => {
    const res = await rawGet(port, '/api/health', `evil.example:${port}`);
    assert.strictEqual(res.status, 403);
  });

  await test('sets security headers', async () => {
    const res = await fetch(`${base}/api/health`);
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
    assert.ok(res.headers.get('content-security-policy'), 'CSP present');
    assert.strictEqual(res.headers.get('x-powered-by'), null);
  });

  await test('does not grant CORS to other localhost origins', async () => {
    const res = await fetch(`${base}/api/health`, {
      headers: { origin: 'http://localhost:9999' },
    });
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null);
    const own = await fetch(`${base}/api/health`, { headers: { origin: base } });
    assert.strictEqual(own.headers.get('access-control-allow-origin'), base);
  });

  await test('refuses cross-site writes but allows the app origin', async () => {
    const evil = { origin: 'https://evil.example' };
    const noBody = await fetch(`${base}/api/messages/${FAKE_ID}/archive`, {
      method: 'POST',
      headers: evil,
    });
    assert.strictEqual(noBody.status, 403, 'no-body POST');
    const put = await fetch(`${base}/api/messages/settings`, {
      method: 'PUT',
      headers: { ...evil, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(put.status, 403, 'PUT');
    const del = await fetch(`${base}/api/messages/${FAKE_ID}`, { method: 'DELETE', headers: evil });
    assert.strictEqual(del.status, 403, 'DELETE');
    const own = await fetch(`${base}/api/messages/settings`, {
      method: 'PUT',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(own.status, 200, 'own origin');
  });

  await test('downloads attachments with Unicode filenames (e.g. macOS screenshot U+202F)', async () => {
    const db = new Database(path.join(dataDir, 'mail.db'));
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const screenshotName = 'Screenshot 2026-12-10 at 7.40.36\u202fam.png';
    const specialName = 'résumé "final"\r\n/evil.pdf';
    try {
      db.prepare(
        "INSERT INTO accounts (id, name, email) VALUES ('acc-1', 'Test', 'a@b.test')",
      ).run();
      db.prepare(
        "INSERT INTO folders (id, account_id, name, path, type) VALUES ('fld-1', 'acc-1', 'Sent', 'Sent', 'sent')",
      ).run();
      db.prepare(
        "INSERT INTO messages (id, account_id, folder_id, from_address, subject, date, has_attachments) VALUES ('msg-1', 'acc-1', 'fld-1', 'a@b.test', 'Test', 1700000000, 1)",
      ).run();
      db.prepare(
        'INSERT INTO attachments (id, message_id, filename, content_type, size, content) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('att-mac', 'msg-1', screenshotName, 'image/png', payload.length, payload);
      db.prepare(
        'INSERT INTO attachments (id, message_id, filename, content_type, size, content) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('att-special', 'msg-1', specialName, 'application/pdf', payload.length, payload);
    } finally {
      db.close();
    }

    const res = await fetch(`${base}/api/messages/attachment/att-mac`);
    assert.strictEqual(res.status, 200, 'macOS screenshot download returns 200');
    const disp = res.headers.get('content-disposition') || '';
    assert.ok(
      disp.includes('filename="Screenshot 2026-12-10 at 7.40.36 am.png"'),
      `ASCII fallback preserved: ${disp}`,
    );
    assert.ok(
      disp.includes("filename*=UTF-8''Screenshot%202026-12-10%20at%207.40.36%E2%80%AFam.png"),
      `RFC 5987 UTF-8 filename* preserved: ${disp}`,
    );
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.equals(payload), 'downloaded binary matches stored payload');

    const resSpecial = await fetch(`${base}/api/messages/attachment/att-special`);
    assert.strictEqual(resSpecial.status, 200, 'special filename download returns 200');
    const dispSpecial = resSpecial.headers.get('content-disposition') || '';
    assert.ok(
      dispSpecial.includes(`filename="r_sum_ 'final'evil.pdf"`),
      `control chars, slashes, quotes sanitized: ${dispSpecial}`,
    );
  });

  await test('refuses API requests without a valid token', async () => {
    const bare = globalThis.fetch;
    const paths = ['/api/accounts', '/API/accounts', '/api/messages/unified', '/api/nonexistent'];
    for (const p of paths) assert.strictEqual((await bare(base + p)).status, 401, p);
    for (const authorization of ['Bearer ', 'Bearer wrong', token, `Bearer ${token}0`]) {
      const res = await bare(`${base}/api/accounts`, { headers: { authorization } });
      assert.strictEqual(res.status, 401);
    }
    const send = await bare(`${base}/api/messages/send`, { method: 'POST' });
    assert.strictEqual(send.status, 401, 'send');
    assert.strictEqual((await bare(`${base}/api/health`)).status, 200, 'health stays open');
    assert.strictEqual((await fetch(`${base}/api/accounts`)).status, 200, 'token accepted');
  });

  await test('media keys open only the item they were issued for', async () => {
    const bare = globalThis.fetch;
    const { attachments } = await (await fetch(`${base}/api/messages/msg-1/attachments`)).json();
    const [a, b] = attachments;
    const url = (id, key) => `${base}/api/messages/attachment/${id}?key=${key}`;
    assert.strictEqual((await bare(url(a.id, a.key))).status, 200, 'own key');
    assert.strictEqual((await bare(url(b.id, a.key))).status, 401, 'key for another item');
    assert.strictEqual((await bare(url(a.id, ''))).status, 401, 'empty key');
    const { cid_key: key } = await (await fetch(`${base}/api/messages/msg-1`)).json();
    const cid = `${base}/api/messages/msg-1/cid/x%40y?key=${key}`;
    assert.strictEqual((await bare(cid)).status, 404, 'cid key passes auth, no such image');
    const db = new Database(path.join(dataDir, 'mail.db'));
    db.prepare("UPDATE attachments SET content_id = 'x@y' WHERE id = 'att-mac'").run();
    db.close();
    const image = await bare(cid);
    assert.strictEqual(image.status, 200, 'inline image');
    assert.strictEqual(image.headers.get('cross-origin-resource-policy'), 'cross-origin');
    for (const file of [
      image,
      await bare(url(a.id, a.key)),
      await bare(`${url(a.id, a.key)}&inline=1`),
    ]) {
      const csp = file.headers.get('content-security-policy');
      assert.match(csp, /default-src 'none'.*sandbox/, 'email files cannot run scripts');
      assert.doesNotMatch(csp, /script-src/);
    }
    assert.strictEqual((await bare(`${base}/api/messages/msg-1?key=${key}`)).status, 401);
    const del = await bare(url(a.id, a.key), { method: 'DELETE' });
    assert.strictEqual(del.status, 401, 'keys are read-only');
  });

  await test('token and database files are owner-only', async () => {
    for (const f of ['api-token', 'mail.db', 'mail.db-wal', 'mail.db-shm']) {
      assert.strictEqual(fs.statSync(path.join(dataDir, f)).mode & 0o777, 0o600, f);
    }
  });

  await test('updates trash folder counts and clamps pagination after deleting messages', async () => {
    const db = new Database(path.join(dataDir, 'mail.db'));
    try {
      db.prepare(
        "INSERT INTO folders (id, account_id, name, path, type, total_messages, unread_messages) VALUES ('fld-trash', 'acc-1', 'Trash', 'Trash', 'trash', 3, 2)",
      ).run();
      db.prepare(
        "INSERT INTO folders (id, account_id, name, path, type, total_messages, unread_messages) VALUES ('fld-dest', 'acc-1', 'Saved', 'Saved', 'folder', 0, 0)",
      ).run();
      const ins = db.prepare(
        'INSERT INTO messages (id, account_id, folder_id, from_address, subject, date, is_read) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      ins.run('t-1', 'acc-1', 'fld-trash', 'a@b.test', 'Trash 1', 1700000100, 0);
      ins.run('t-2', 'acc-1', 'fld-trash', 'a@b.test', 'Trash 2', 1700000200, 0);
      ins.run('t-3', 'acc-1', 'fld-trash', 'a@b.test', 'Trash 3', 1700000300, 1);
    } finally {
      db.close();
    }

    // With limit=2 and 3 messages, page 2 has 1 message
    const before = await (
      await fetch(`${base}/api/messages/folder/fld-trash?page=2&limit=2`)
    ).json();
    assert.strictEqual(before.total, 3);
    assert.strictEqual(before.page, 2);
    assert.strictEqual(before.pages, 2);
    assert.strictEqual(before.messages.length, 1);

    // Delete the message on page 2 (an unread message)
    const delRes = await fetch(`${base}/api/messages/t-1`, {
      method: 'DELETE',
      headers: { origin: base },
    });
    assert.strictEqual(delRes.status, 200);

    // Requesting page 2 again must clamp back to page 1 with the 2 remaining messages
    const after = await (
      await fetch(`${base}/api/messages/folder/fld-trash?page=2&limit=2`)
    ).json();
    assert.strictEqual(after.total, 2);
    assert.strictEqual(after.page, 1);
    assert.strictEqual(after.pages, 1);
    assert.strictEqual(after.messages.length, 2);

    // Move an unread message out of trash and verify both folder counts recalculate
    const moveRes = await fetch(`${base}/api/messages/t-2/move`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ folder_id: 'fld-dest' }),
    });
    assert.strictEqual(moveRes.status, 200);

    const folders = await (await fetch(`${base}/api/folders/acc-1`)).json();
    const trash = folders.find((f) => f.id === 'fld-trash');
    const dest = folders.find((f) => f.id === 'fld-dest');
    assert.strictEqual(trash.total_messages, 1);
    assert.strictEqual(trash.unread_messages, 0);
    assert.strictEqual(dest.total_messages, 1);
    assert.strictEqual(dest.unread_messages, 1);
  });

  console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);
  return failed > 0 ? 1 : 0;
};
