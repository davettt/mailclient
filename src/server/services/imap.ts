import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { v4 as uuid } from 'uuid';
import db, { AccountRow, FolderRow, assignThreadIds } from '../db/database';
import { decrypt } from '../utils/crypto';
import { scoreSpam } from '../utils/spamCheck';
import {
  NewMessage,
  applyRemovals,
  checkUidValidity,
  insertMessage,
  saveBody,
  toNewMessage,
  updateFolderCounts,
} from './mailStore';

const FOLDER_TYPE_MAP: Record<string, string> = {
  '\\Inbox': 'inbox',
  '\\Sent': 'sent',
  '\\Drafts': 'drafts',
  '\\Trash': 'trash',
  '\\Junk': 'spam',
  '\\Flagged': 'starred',
  '\\Archive': 'archive',
  '\\All': 'all',
};

// Whole names only: "Draft contracts" is an ordinary folder, and treating it as Drafts would
// leave its mail out of the offline copy.
const FOLDER_NAMES: Record<string, string> = Object.fromEntries(
  Object.entries({
    inbox: ['inbox'],
    sent: ['sent', 'sent items', 'sent messages', 'sent mail'],
    drafts: ['draft', 'drafts'],
    trash: ['trash', 'bin', 'deleted', 'deleted items', 'deleted messages'],
    spam: ['spam', 'junk', 'junk e-mail', 'junk email', 'junk mail', 'bulk mail'],
    archive: ['archive', 'archives'],
  }).flatMap(([type, names]) => names.map((name) => [name, type])),
);

function detectFolderType(flags: string[], name: string): string {
  for (const flag of flags) {
    if (FOLDER_TYPE_MAP[flag]) return FOLDER_TYPE_MAP[flag];
  }
  const known = FOLDER_NAMES[name.toLowerCase()];
  if (known) return known;
  return 'folder';
}

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export function createImapClient(account: AccountRow): ImapFlow {
  const client = new ImapFlow({
    host: account.imap_host!,
    port: account.imap_port || 993,
    secure: (account.imap_port || 993) === 993,
    auth: {
      user: account.username || account.email,
      pass: decrypt(account.password!),
    },
    logger: false,
    connectionTimeout: 30000,
    greetingTimeout: 15000,
    socketTimeout: 60000,
  });
  // A dropped connection is emitted as 'error', which ends the process if nothing listens.
  // The command in progress still rejects, so callers see the failure.
  client.on('error', (err: Error) => console.warn('IMAP connection error:', err.message));
  return client;
}

export class ImapService {
  private connections: Map<string, ImapFlow> = new Map();
  private idleTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  private touchIdle(accountId: string) {
    const existing = this.idleTimers.get(accountId);
    if (existing) clearTimeout(existing);
    this.idleTimers.set(
      accountId,
      setTimeout(() => {
        const client = this.connections.get(accountId);
        if (client) {
          client.logout().catch(() => {});
          this.connections.delete(accountId);
          this.idleTimers.delete(accountId);
        }
      }, IDLE_TIMEOUT_MS),
    );
  }

  async connect(account: AccountRow): Promise<ImapFlow> {
    if (this.connections.has(account.id)) {
      const existing = this.connections.get(account.id)!;
      if (existing.usable) {
        this.touchIdle(account.id);
        return existing;
      }
      this.connections.delete(account.id);
    }

    const client = createImapClient(account);
    await client.connect();
    this.connections.set(account.id, client);
    this.touchIdle(account.id);
    return client;
  }

  async disconnect(accountId: string): Promise<void> {
    const timer = this.idleTimers.get(accountId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(accountId);
    const client = this.connections.get(accountId);
    if (client) {
      await client.logout().catch(() => {});
      this.connections.delete(accountId);
    }
  }

  async syncFolders(account: AccountRow): Promise<FolderRow[]> {
    const client = await this.connect(account);
    const mailboxes = await client.list();

    const upsertFolder = db.prepare(`
      INSERT INTO folders (id, account_id, name, path, type, delimiter, flags, last_sync)
      VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(account_id, path) DO UPDATE SET
        name = excluded.name,
        type = excluded.type,
        flags = excluded.flags,
        last_sync = unixepoch()
      RETURNING *
    `);

    const folders: FolderRow[] = [];
    const syncFolders = db.transaction(() => {
      for (const mb of mailboxes) {
        const flags = Array.from(mb.flags || []);
        const type = detectFolderType(flags, mb.name);
        const existingFolder = db
          .prepare('SELECT id FROM folders WHERE account_id = ? AND path = ?')
          .get(account.id, mb.path) as FolderRow | undefined;
        const folderId = existingFolder?.id || uuid();

        const row = upsertFolder.get(
          folderId,
          account.id,
          mb.name,
          mb.path,
          type,
          mb.delimiter || '/',
          JSON.stringify(flags),
        ) as FolderRow;
        folders.push(row);
      }
    });

    syncFolders();
    return folders;
  }

  async syncMessages(
    account: AccountRow,
    folder: FolderRow,
    opts: { limit?: number; since?: Date } = {},
  ): Promise<number> {
    const client = await this.connect(account);
    const lock = await client.getMailboxLock(folder.path);
    let synced = 0;

    try {
      const status = client.mailbox;
      if (status) checkUidValidity(folder, status.uidValidity);
      const lastMsg = db
        .prepare('SELECT MAX(uid) as max_uid FROM messages WHERE account_id = ? AND folder_id = ?')
        .get(account.id, folder.id) as { max_uid: number | null } | undefined;
      const lastUid = lastMsg?.max_uid || 0;

      if (!status) return synced;
      if (status.exists === 0) {
        applyRemovals(folder, [], status.uidNext || Infinity);
        updateFolderCounts(folder.id);
        db.prepare('UPDATE folders SET last_sync = unixepoch() WHERE id = ?').run(folder.id);
        return synced;
      }

      let fetchRange: string | { uid: string } = '1:*';

      if (lastUid > 0) {
        fetchRange = { uid: `${lastUid + 1}:*` };
      } else {
        const limit = opts.limit || 100;
        if (status.exists > 0) {
          const start = Math.max(1, status.exists - limit + 1);
          fetchRange = `${start}:*`;
        }
      }

      const updateUid = db.prepare(
        `UPDATE OR IGNORE messages SET uid = ? WHERE id = (
           SELECT id FROM messages WHERE folder_id = ? AND message_id = ? AND uid IS NULL LIMIT 1)`,
      );

      const checkExistingInFolder = db.prepare(
        'SELECT id FROM messages WHERE folder_id = ? AND message_id = ?',
      );

      const checkExistingInAccount = db.prepare(
        'SELECT id, folder_id, uid FROM messages WHERE account_id = ? AND message_id = ?',
      );

      const added: string[] = [];
      const batchInsert = db.transaction((msgs: NewMessage[]) => {
        for (const m of msgs) {
          if (m.messageId) {
            const inFolder = checkExistingInFolder.get(folder.id, m.messageId) as
              { id: string } | undefined;
            if (inFolder) {
              updateUid.run(m.uid, folder.id, m.messageId);
              continue;
            }
            const elsewhere = checkExistingInAccount.get(account.id, m.messageId) as
              { id: string; folder_id: string; uid: number | null } | undefined;
            if (elsewhere && elsewhere.uid === null) {
              continue;
            }
          }
          if (insertMessage(m)) added.push(m.id);
        }
      });

      const batch: NewMessage[] = [];

      try {
        for await (const msg of client.fetch(fetchRange, {
          envelope: true,
          flags: true,
          uid: true,
          size: true,
          bodyStructure: true,
        })) {
          try {
            const message = toNewMessage(account, folder, msg);
            if (!message) continue;
            batch.push(message);
            synced++;

            if (batch.length >= 50) {
              batchInsert(batch.splice(0));
            }
          } catch (err) {
            console.error(`Failed to process message UID ${msg.uid}:`, err); // nosemgrep: unsafe-formatstring
          }
        }
      } catch (err: any) {
        if (err?.responseText === 'FETCH failed') {
          console.warn(`FETCH rejected for folder ${folder.path} — treating as empty`);
        } else {
          throw err;
        }
      }

      if (batch.length > 0) {
        batchInsert(batch);
      }

      // Score the new messages for spam
      const forScoring = db.prepare(
        'SELECT id, from_address, from_name, to_addresses, subject FROM messages WHERE id = ?',
      );
      const unscored = added.map((id) => forScoring.get(id)) as {
        id: string;
        from_address: string;
        from_name: string | null;
        to_addresses: string;
        subject: string;
      }[];

      if (unscored.length > 0) {
        const wlRow = db.prepare("SELECT value FROM settings WHERE key = 'spamWhitelist'").get() as
          { value: string } | undefined;
        let whitelist: string[] = [];
        if (wlRow) {
          try {
            whitelist = JSON.parse(wlRow.value);
          } catch {
            /* empty */
          }
        }
        const updateScore = db.prepare(
          'UPDATE messages SET spam_score = ?, spam_signals = ? WHERE id = ?',
        );
        db.transaction(() => {
          for (const msg of unscored) {
            const result = scoreSpam(msg, whitelist);
            if (result.score > 0) {
              updateScore.run(result.score, JSON.stringify(result.signals), msg.id);
            }
          }
        })();
      }

      // Reconcile: remove local messages whose UIDs no longer exist on the server. A failed
      // search gives false, not an empty list, and must not count as "everything was deleted".
      try {
        const uidNext = status.uidNext || lastUid + 1;
        const serverUids = await client.search({ all: true }, { uid: true });
        if (Array.isArray(serverUids)) applyRemovals(folder, serverUids, uidNext);
      } catch (err) {
        console.warn('Could not check for deleted messages:', (err as Error).message);
      }

      await this.syncFlags(client, folder, lastUid);

      updateFolderCounts(folder.id);
      db.prepare('UPDATE folders SET last_sync = unixepoch() WHERE id = ?').run(folder.id);
    } finally {
      lock.release();
    }

    if (synced > 0) {
      assignThreadIds(account.id);
    }

    db.prepare('UPDATE accounts SET last_sync = unixepoch() WHERE id = ?').run(account.id);

    return synced;
  }

  /** Read and starred changes made elsewhere. Asks only for changes when the server can. */
  private async syncFlags(client: ImapFlow, folder: FolderRow, lastUid: number): Promise<void> {
    if (!lastUid || !client.mailbox) return;
    const latest = client.mailbox.highestModseq;
    const { highest_modseq: seen } = db
      .prepare('SELECT highest_modseq FROM folders WHERE id = ?')
      .get(folder.id) as { highest_modseq: string | null };
    try {
      const changes: (string | number)[][] = [];
      for await (const msg of client.fetch(
        `1:${lastUid}`,
        { flags: true, uid: true },
        { uid: true, ...(latest && seen ? { changedSince: BigInt(seen) } : {}) },
      )) {
        const flags = Array.from(msg.flags || []);
        const values = [
          flags.includes('\\Seen') ? 1 : 0,
          flags.includes('\\Flagged') ? 1 : 0,
          JSON.stringify(flags),
        ];
        changes.push([...values, folder.account_id, folder.id, msg.uid, ...values]);
      }
      const update = db.prepare(
        `UPDATE messages SET is_read = ?, is_starred = ?, flags = ?
         WHERE account_id = ? AND folder_id = ? AND uid = ?
           AND (is_read IS NOT ? OR is_starred IS NOT ? OR flags IS NOT ?)`,
      );
      db.transaction(() => {
        for (const change of changes) update.run(...change);
        db.prepare('UPDATE folders SET highest_modseq = ? WHERE id = ?').run(
          latest ? String(latest) : null,
          folder.id,
        );
      })();
    } catch {
      // flag sync is best-effort
    }
  }

  async fetchMessageBody(
    account: AccountRow,
    folder: FolderRow,
    uid: number,
    dbId: string,
  ): Promise<void> {
    const msg = await this.fetchFull(account, folder, uid);
    if (!msg) return;
    const row = db.prepare('SELECT message_id FROM messages WHERE id = ?').get(dbId) as
      { message_id: string | null } | undefined;
    if (!row) return;
    if ((row.message_id || null) !== (msg.envelope?.messageId || null)) {
      throw new Error('The server returned a different email. Sync the folder and try again.');
    }
    saveBody(dbId, await simpleParser(msg.source));
  }

  async fetchSource(account: AccountRow, folder: FolderRow, uid: number): Promise<Buffer | null> {
    return (await this.fetchFull(account, folder, uid))?.source || null;
  }

  private async fetchFull(account: AccountRow, folder: FolderRow, uid: number) {
    const client = await this.connect(account);
    const lock = await this.openFolder(client, folder);
    try {
      const query = { source: true, envelope: true };
      const msg = await client.fetchOne(String(uid), query, { uid: true });
      return msg && msg.source?.length ? { ...msg, source: msg.source } : null;
    } finally {
      lock.release();
    }
  }

  /** Opens a folder to act on stored UIDs. Refuses if the server has renumbered it since. */
  private async openFolder(client: ImapFlow, folder: FolderRow) {
    const lock = await client.getMailboxLock(folder.path);
    const { uidvalidity } = (db
      .prepare('SELECT uidvalidity FROM folders WHERE id = ?')
      .get(folder.id) || { uidvalidity: null }) as { uidvalidity: string | null };
    if (uidvalidity && client.mailbox && String(client.mailbox.uidValidity) !== uidvalidity) {
      lock.release();
      throw new Error('The server renumbered this folder. Sync it and try again.');
    }
    return lock;
  }

  async setFlags(
    account: AccountRow,
    folder: FolderRow,
    uid: number,
    flags: { read?: boolean; starred?: boolean },
  ): Promise<void> {
    const client = await this.connect(account);
    const lock = await this.openFolder(client, folder);
    try {
      if (flags.read !== undefined) {
        if (flags.read) {
          await client.messageFlagsAdd({ uid: uid.toString() }, ['\\Seen'], { uid: true });
        } else {
          await client.messageFlagsRemove({ uid: uid.toString() }, ['\\Seen'], { uid: true });
        }
      }
      if (flags.starred !== undefined) {
        if (flags.starred) {
          await client.messageFlagsAdd({ uid: uid.toString() }, ['\\Flagged'], { uid: true });
        } else {
          await client.messageFlagsRemove({ uid: uid.toString() }, ['\\Flagged'], { uid: true });
        }
      }
    } finally {
      lock.release();
    }
  }

  async moveMessage(
    account: AccountRow,
    fromFolder: FolderRow,
    uid: number,
    toFolderPath: string,
  ): Promise<void> {
    const client = await this.connect(account);
    const lock = await this.openFolder(client, fromFolder);
    try {
      await client.messageMove({ uid: uid.toString() }, toFolderPath, { uid: true });
    } finally {
      lock.release();
    }
  }

  async deleteMessage(account: AccountRow, folder: FolderRow, uid: number): Promise<void> {
    const client = await this.connect(account);
    const lock = await this.openFolder(client, folder);
    try {
      await client.messageFlagsAdd({ uid: uid.toString() }, ['\\Deleted'], { uid: true });
      await client.messageDelete({ uid: uid.toString() }, { uid: true });
    } finally {
      lock.release();
    }
  }

  async appendToSent(account: AccountRow, rawMessage: Buffer | string): Promise<void> {
    const sentFolder = db
      .prepare("SELECT * FROM folders WHERE account_id = ? AND type = 'sent'")
      .get(account.id) as FolderRow | undefined;
    if (!sentFolder) return;

    const client = await this.connect(account);
    await client.append(sentFolder.path, rawMessage, ['\\Seen']);
  }

  private async searchFolder(
    client: ImapFlow,
    account: AccountRow,
    folder: FolderRow,
    query: string,
    maxResults: number,
  ): Promise<number> {
    const lock = await client.getMailboxLock(folder.path);
    try {
      let uids: number[] = [];
      try {
        const result = await client.search(
          { or: [{ subject: query }, { from: query }, { to: query }] },
          { uid: true },
        );
        if (Array.isArray(result)) uids = result;
      } catch {
        const sets = await Promise.all([
          client
            .search({ subject: query }, { uid: true })
            .then((r) => (Array.isArray(r) ? r : []))
            .catch(() => [] as number[]),
          client
            .search({ from: query }, { uid: true })
            .then((r) => (Array.isArray(r) ? r : []))
            .catch(() => [] as number[]),
          client
            .search({ to: query }, { uid: true })
            .then((r) => (Array.isArray(r) ? r : []))
            .catch(() => [] as number[]),
        ]);
        uids = [...new Set(sets.flat())];
      }

      if (!uids.length) return 0;

      const checkExisting = db.prepare('SELECT id FROM messages WHERE folder_id = ? AND uid = ?');
      const needed: number[] = [];
      for (const uid of uids) {
        if (needed.length >= maxResults) break;
        if (!checkExisting.get(folder.id, uid)) needed.push(uid);
      }
      if (!needed.length) return 0;

      const batch: NewMessage[] = [];
      for await (const msg of client.fetch(
        { uid: needed.join(',') },
        { envelope: true, flags: true, uid: true, size: true, bodyStructure: true },
      )) {
        const message = toNewMessage(account, folder, msg);
        if (message) batch.push(message);
      }

      db.transaction(() => {
        for (const m of batch) insertMessage(m);
      })();
      return batch.length;
    } finally {
      lock.release();
    }
  }

  async searchServer(account: AccountRow, query: string, maxResults = 200): Promise<number> {
    // Force a fresh connection to avoid stale sockets
    await this.disconnect(account.id);
    const client = await this.connect(account);

    const allFolder = db
      .prepare("SELECT * FROM folders WHERE account_id = ? AND type = 'all' LIMIT 1")
      .get(account.id) as FolderRow | undefined;

    const folders: FolderRow[] = allFolder
      ? [allFolder]
      : (db
          .prepare(
            "SELECT * FROM folders WHERE account_id = ? AND type NOT IN ('trash','spam','drafts','starred') ORDER BY CASE type WHEN 'inbox' THEN 1 WHEN 'sent' THEN 2 WHEN 'archive' THEN 3 ELSE 4 END",
          )
          .all(account.id) as FolderRow[]);

    console.log(
      `Server search "${query}" for ${account.email}: searching ${folders.length} folders`,
    );
    let totalInserted = 0;

    for (const folder of folders) {
      if (totalInserted >= maxResults) break;
      try {
        const timeout = new Promise<number>((_, reject) =>
          setTimeout(() => reject(new Error('Folder search timeout')), 30000),
        );
        const inserted = await Promise.race([
          this.searchFolder(client, account, folder, query, maxResults - totalInserted),
          timeout,
        ]);
        totalInserted += inserted;
        console.log(`  ${folder.name}: found ${inserted} new messages`);
      } catch (err) {
        console.error(`  ${folder.name}: search failed -`, (err as Error).message); // nosemgrep: unsafe-formatstring
      }
    }

    if (totalInserted > 0) {
      assignThreadIds(account.id);
    }

    console.log(`Server search complete: ${totalInserted} new messages fetched`);
    return totalInserted;
  }

  async disconnectAll(): Promise<void> {
    for (const [, timer] of this.idleTimers) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();
    for (const [, client] of this.connections) {
      await client.logout().catch(() => {});
    }
    this.connections.clear();
  }
}

export const imapService = new ImapService();
