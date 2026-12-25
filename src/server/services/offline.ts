import fs from 'fs';
import type { ImapFlow } from 'imapflow';
import { ParsedMail, simpleParser } from 'mailparser';
import db, { AccountRow, FolderRow, assignThreadIds } from '../db/database';
import { createImapClient, imapService } from './imap';
import {
  TRANSIENT_TYPES,
  applyRemovals,
  checkUidValidity,
  saveCompleteMessage,
  toNewMessage,
  updateFolderCounts,
} from './mailStore';

const CHUNK = 25;
const PAUSE_MS = 100; // between chunks: leaves room for the app and is gentle on the server
const RECHECK_MS = 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MIN_FREE_BYTES = 5e9;
const DATA_DIR = process.env.DATA_DIR || './local_data';

type AccountState = 'waiting' | 'checking' | 'downloading' | 'done' | 'error';
interface Progress {
  state: AccountState;
  error?: string;
}
interface Todo {
  folder: FolderRow;
  uids: number[];
}

class Stopped extends Error {}
/** Trying again cannot help, so the account waits for the next check. */
class Fatal extends Error {}

function explain(err: unknown): string {
  const e = err as { code?: string; message: string; authenticationFailed?: boolean };
  if (e.authenticationFailed) return 'The mail server did not accept the password.';
  if (e.code && !e.code.startsWith('SQLITE')) {
    return `Could not reach the mail server (${e.code}). It will try again later.`;
  }
  return e.message;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inList = TRANSIENT_TYPES.map((t) => `'${t}'`).join(', ');

function foldersOf(accountId: string): FolderRow[] {
  const folders = db
    .prepare(`SELECT * FROM folders WHERE account_id = ? AND type NOT IN (${inList})`)
    .all(accountId) as FolderRow[];
  return folders.filter((f) => !/\\\\No(select|nExistent)"/i.test(f.flags || ''));
}

/** Gmail lists every email in All Mail, so its other folders would only repeat them. */
function keptFolders(folders: FolderRow[]): FolderRow[] {
  const all = folders.filter((f) => f.type === 'all');
  return all.length ? all : folders;
}

/**
 * Keeps a readable copy of every email on this computer. Read-only on the server: folders are
 * opened with EXAMINE, so nothing is marked as read.
 */
class OfflineService {
  private running = false;
  private stopping = false;
  private client: ImapFlow | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private states = new Map<string, Progress>();
  private failed = new Map<string, Set<string>>();
  // Folder id -> UIDs stored here under another folder, such as an email deleted in the app
  // whose move failed on the server. They count as stored and are not fetched every hour.
  private elsewhere = new Map<string, Set<number>>();
  private problem: string | null = null;

  isEnabled(): boolean {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'offlineDownload'").get() as
      { value: string } | undefined;
    return row?.value === 'on';
  }

  setEnabled(on: boolean): void {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('offlineDownload', ?)").run(
      on ? 'on' : 'off',
    );
    if (on) {
      this.stopping = false;
      this.schedule(0);
    } else {
      this.stop();
    }
  }

  start(): void {
    if (this.isEnabled()) this.schedule(10_000);
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.client?.close();
  }

  status() {
    const accounts = db.prepare('SELECT id, email FROM accounts ORDER BY created_at').all() as {
      id: string;
      email: string;
    }[];
    const count = db.prepare(
      `SELECT (SELECT COUNT(*) FROM messages WHERE folder_id = @id) -
              (SELECT COUNT(*) FROM messages WHERE folder_id = @id AND snippet IS NULL) AS n`,
    );
    return {
      enabled: this.isEnabled(),
      running: this.running,
      problem: this.problem,
      accounts: accounts.map(({ id, email }) => {
        const folders = keptFolders(foldersOf(id));
        const stored = folders.reduce(
          (n, f) =>
            n +
            (count.get({ id: f.id }) as { n: number }).n +
            (this.elsewhere.get(f.id)?.size || 0),
          0,
        );
        const checked = folders.some((f) => f.server_total !== null);
        const total = folders.reduce((n, f) => n + (f.server_total || 0), 0);
        const { state, error } = this.states.get(id) || { state: 'waiting' as const };
        return {
          id,
          email,
          stored,
          total: checked ? Math.max(total, stored) : null,
          state,
          error: error || null,
          failed: this.failed.get(id)?.size || 0,
        };
      }),
      held: db
        .prepare(
          `SELECT f.id AS folder_id, f.name AS folder, a.email, COUNT(*) AS count
           FROM held_removals h JOIN folders f ON f.id = h.folder_id
           JOIN accounts a ON a.id = f.account_id GROUP BY f.id`,
        )
        .all(),
    };
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), ms);
  }

  private async run(): Promise<void> {
    this.timer = null;
    if (this.running) {
      this.schedule(1000); // a stopped run is still closing
      return;
    }
    this.running = true;
    let ok = true;
    try {
      ok = await this.pass();
    } catch (err) {
      ok = false;
      if (!(err instanceof Stopped)) console.error('Offline download stopped:', err);
    } finally {
      this.running = false;
      if (!this.stopping && !this.timer && this.isEnabled()) {
        this.schedule(ok ? RECHECK_MS : RETRY_MS);
      }
    }
  }

  private check(): void {
    if (this.stopping) throw new Stopped();
    const { bavail, bsize } = fs.statfsSync(DATA_DIR);
    if (bavail * bsize < MIN_FREE_BYTES) {
      this.problem = 'Paused: less than 5 GB of disk space is free.';
      throw new Error(this.problem);
    }
  }

  private async pass(): Promise<boolean> {
    this.problem = null;
    this.check();
    const accounts = db.prepare('SELECT * FROM accounts').all() as AccountRow[];
    this.states.clear();
    this.failed.clear(); // every check tries these again
    const work: { account: AccountRow; todo: Todo[]; size: number; finished: Progress }[] = [];
    let ok = true;
    const attempt = async (account: AccountRow, step: () => Promise<void>) => {
      try {
        await step();
      } catch (err) {
        if (this.stopping) throw new Stopped();
        if (this.problem) throw err;
        ok = false;
        const error = explain(err);
        console.warn('Offline download failed for one account:', error);
        this.states.set(account.id, { state: 'error', error });
      }
    };

    for (const account of accounts) {
      await attempt(account, async () => {
        this.states.set(account.id, { state: 'checking' });
        const { todo, unread } = await this.findMissing(account);
        const size = todo.reduce((n, t) => n + t.uids.length, 0);
        if (unread.length) ok = false;
        const error = unread.length ? `Could not read: ${unread.join(', ')}` : undefined;
        const finished = { state: error ? ('error' as const) : ('done' as const), error };
        this.states.set(account.id, size ? { state: 'waiting' } : finished);
        if (size) work.push({ account, todo, size, finished });
      });
    }
    work.sort((a, b) => a.size - b.size); // small accounts are safe soonest
    for (const { account, todo, finished } of work) {
      await attempt(account, async () => {
        this.states.set(account.id, { state: 'downloading' });
        await this.download(account, todo);
        this.states.set(account.id, finished);
      });
    }
    return ok;
  }

  private async open(account: AccountRow): Promise<ImapFlow> {
    if (this.stopping) throw new Stopped();
    this.client = createImapClient(account);
    await this.client.connect();
    return this.client;
  }

  private async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client?.usable) await client.logout().catch(() => {});
    else client?.close();
  }

  private async findMissing(account: AccountRow): Promise<{ todo: Todo[]; unread: string[] }> {
    const listed = new Set((await imapService.syncFolders(account)).map((f) => f.id));
    // A folder deleted or renamed on the server keeps the mail already stored here.
    const folders = foldersOf(account.id).filter((f) => listed.has(f.id));
    const kept = new Set(keptFolders(folders).map((f) => f.id));
    const headerOnly = db.prepare(
      'SELECT uid FROM messages WHERE folder_id = ? AND snippet IS NULL AND uid IS NOT NULL',
    );
    const known = db.prepare(
      'SELECT uid FROM messages WHERE account_id = ? AND folder_id = ? AND uid IS NOT NULL',
    );
    const todo: Todo[] = [];
    const unread: string[] = [];
    const client = await this.open(account);
    try {
      for (const folder of folders) {
        this.check();
        const wanted = () =>
          new Set((headerOnly.all(folder.id) as { uid: number }[]).map((m) => m.uid));
        if (!kept.has(folder.id) && !wanted().size) continue;
        const serverUids = await this.listFolder(client, folder);
        if (!serverUids) {
          unread.push(folder.name);
          continue;
        }
        db.prepare('UPDATE folders SET server_total = ? WHERE id = ?').run(
          serverUids.length,
          folder.id,
        );
        updateFolderCounts(folder.id);
        const missing = wanted();
        if (kept.has(folder.id)) {
          const have = new Set(
            (known.all(account.id, folder.id) as { uid: number }[]).map((m) => m.uid),
          );
          for (const uid of serverUids) if (!have.has(uid)) missing.add(uid);
        }
        const present = new Set(serverUids);
        const other = [...(this.elsewhere.get(folder.id) || [])].filter((uid) => present.has(uid));
        this.elsewhere.set(folder.id, new Set(other));
        const uids = [...missing].filter((uid) => !other.includes(uid));
        // Newest first: a normal sync continues from the highest UID it finds.
        if (uids.length) todo.push({ folder, uids: uids.sort((a, b) => b - a) });
      }
    } finally {
      await this.close();
    }
    return { todo, unread };
  }

  /** Every UID in the folder, after removing local copies of deleted mail. Null if refused. */
  private async listFolder(client: ImapFlow, folder: FolderRow): Promise<number[] | null> {
    try {
      const lock = await client.getMailboxLock(folder.path, { readOnly: true });
      try {
        const box = client.mailbox;
        if (!box) return null;
        checkUidValidity(folder, box.uidValidity);
        const uidNext = box.uidNext || 0;
        const uids = box.exists ? await client.search({ all: true }, { uid: true }) : [];
        if (!Array.isArray(uids)) return null; // a failed search, not an empty folder
        applyRemovals(folder, uids, uidNext);
        return uids;
      } finally {
        lock.release();
      }
    } catch (err) {
      if (!client.usable) throw err;
      return null;
    }
  }

  private async download(account: AccountRow, todo: Todo[]): Promise<void> {
    let client: ImapFlow | null = null;
    let sinceThreads = 0;
    let chunk = CHUNK;
    let attempts = 0;
    const fail = (folder: FolderRow, uid: number, reason: string) => {
      console.warn(`Offline download: could not store UID ${uid} in ${folder.name}: ${reason}`); // nosemgrep: unsafe-formatstring
      if (!this.failed.has(account.id)) this.failed.set(account.id, new Set());
      this.failed.get(account.id)!.add(`${folder.id}:${uid}`);
    };
    try {
      for (const { folder, uids } of todo) {
        while (uids.length) {
          this.check();
          const batch = uids.slice(0, chunk);
          const connected: boolean = Boolean(client?.usable);
          try {
            if (!connected) client = await this.open(account);
          } catch (err) {
            // No connection says nothing about the email itself.
            if (this.stopping || ++attempts >= MAX_ATTEMPTS) throw err;
            await sleep(1000 * 2 ** attempts);
            continue;
          }
          const handled = new Set<number>();
          try {
            await this.fetchChunk(client!, account, folder, batch, handled, fail);
            uids.splice(0, batch.length);
            attempts = 0;
            chunk = Math.min(CHUNK, chunk * 2);
          } catch (err) {
            if (this.stopping) throw new Stopped();
            if (err instanceof Fatal || (err as { code?: string }).code?.startsWith('SQLITE')) {
              throw err;
            }
            uids.splice(0, batch.length, ...batch.filter((uid) => !handled.has(uid)));
            if (handled.size) attempts = 0;
            // One email that breaks the connection must not block the rest.
            if (++attempts >= 3 && batch.length === 1 && uids.length) {
              fail(folder, uids.shift()!, (err as Error).message);
              attempts = 0;
            }
            chunk = 1;
            await this.close();
            await sleep(1000 * attempts);
          }
          sinceThreads += batch.length;
          if (sinceThreads >= 500) {
            sinceThreads = 0;
            assignThreadIds(account.id);
          }
          updateFolderCounts(folder.id);
          await sleep(PAUSE_MS);
        }
      }
    } finally {
      await this.close();
      assignThreadIds(account.id);
    }
  }

  private async fetchChunk(
    client: ImapFlow,
    account: AccountRow,
    folder: FolderRow,
    uids: number[],
    handled: Set<number>,
    fail: (folder: FolderRow, uid: number, reason: string) => void,
  ): Promise<void> {
    const lock = await client.getMailboxLock(folder.path, { readOnly: true });
    try {
      const stored = db.prepare('SELECT uidvalidity FROM folders WHERE id = ?').get(folder.id) as
        { uidvalidity: string | null } | undefined;
      if (!stored) throw new Fatal('This account was removed.');
      if (client.mailbox && String(client.mailbox.uidValidity) !== stored.uidvalidity) {
        throw new Fatal('The server renumbered this folder.');
      }
      for await (const msg of client.fetch(
        uids.join(','),
        { uid: true, envelope: true, flags: true, size: true, source: true },
        { uid: true },
      )) {
        if (this.stopping) throw new Stopped();
        handled.add(msg.uid);
        const message = toNewMessage(account, folder, msg);
        const length = msg.source?.length || 0;
        // Sizes can be inexact, but a reply this short is a fault, not an email.
        if (!message || !msg.source || !length || length < (msg.size || 0) / 2) {
          fail(folder, msg.uid, 'the server sent it incomplete');
          continue;
        }
        let parsed: ParsedMail;
        try {
          parsed = await simpleParser(msg.source);
        } catch (err) {
          fail(folder, msg.uid, (err as Error).message);
          continue;
        }
        const result = saveCompleteMessage(message, folder, parsed);
        if (result === 'mismatch') {
          fail(folder, msg.uid, 'it does not match the email stored under that number');
        } else if (result === 'skipped') {
          this.elsewhere.get(folder.id)?.add(msg.uid);
        }
      }
      // Not returned: either deleted since the check, or the server left it out.
      const omitted = uids.filter((uid) => !handled.has(uid));
      if (omitted.length) {
        const still = await client.search({ uid: omitted.join(',') }, { uid: true });
        const present = new Set(Array.isArray(still) ? still : omitted);
        for (const uid of omitted) {
          if (present.has(uid)) fail(folder, uid, 'the server did not send it');
        }
      }
    } finally {
      lock.release();
    }
  }
}

export const offlineService = new OfflineService();
