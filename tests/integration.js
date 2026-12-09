/**
 * Tier 2 integration tests — the network exposure guards
 * (project-standards § Network Exposure) hold on the built server.
 *
 * Runs against a throwaway server and empty database (see harness.js).
 */
const http = require('http');
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');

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

module.exports = async function run(port, dataDir) {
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

  console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);
  return failed > 0 ? 1 : 0;
};
