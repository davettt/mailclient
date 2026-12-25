import { FetchMessageObject } from 'imapflow';
import { ParsedMail } from 'mailparser';
import { v4 as uuid } from 'uuid';
import db, { AccountRow, FolderRow } from '../db/database';

/** Folders whose mail is not kept for offline reading, and where removals are routine. */
export const TRANSIENT_TYPES = ['trash', 'spam', 'drafts', 'starred'];

// A sync that would remove more than this from one folder waits for the user: a hacked or
// broken mail server must not be able to empty the local copy.
const HOLD_MIN = 50;
const HOLD_SHARE = 0.05;

function makeSnippet(text: string | undefined, maxLen = 150): string {
  if (!text) return '';
  return text.replace(/\s+/g, ' ').trim().substring(0, maxLen);
}

function extractRawHeaders(parsed: ParsedMail): string {
  if (parsed.headerLines) {
    return parsed.headerLines.map((h: any) => `${h.key}: ${h.line}`).join('\r\n');
  }
  if (parsed.headers) {
    const lines: string[] = [];
    parsed.headers.forEach((value: any, key: string) => {
      const vals = Array.isArray(value) ? value : [value];
      for (const v of vals) {
        lines.push(`${key}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
      }
    });
    return lines.join('\r\n');
  }
  return '';
}

function extractEnvelopeAddresses(addrs: any[] | undefined): string {
  if (!addrs || !Array.isArray(addrs)) return '[]';
  return JSON.stringify(
    addrs.map((a: any) => ({
      name: a.name || '',
      address: a.address || '',
    })),
  );
}

/** Reply-To addresses from a parsed message as a JSON array ('[]' when absent). */
export function extractReplyTo(parsed: ParsedMail): string {
  const field = parsed.replyTo;
  const values = field ? (Array.isArray(field) ? field : [field]).flatMap((f) => f.value) : [];
  return extractEnvelopeAddresses(values.filter((v) => v.address));
}

function hasAttachmentParts(structure: any): boolean {
  if (!structure) return false;
  if (structure.disposition === 'attachment') return true;
  if (structure.childNodes) {
    return structure.childNodes.some((child: any) => hasAttachmentParts(child));
  }
  return false;
}

export interface NewMessage {
  id: string;
  uid: number;
  messageId: string | null;
  values: unknown[];
}

/** Column values for a new message row from an IMAP envelope. Null when there is no envelope. */
export function toNewMessage(
  account: AccountRow,
  folder: FolderRow,
  msg: FetchMessageObject,
): NewMessage | null {
  const env = msg.envelope;
  if (!env) return null;
  const flags = Array.from(msg.flags || []);
  const id = uuid();
  const time = env.date ? new Date(env.date).getTime() : NaN;
  return {
    id,
    uid: msg.uid,
    messageId: env.messageId || null,
    values: [
      id,
      account.id,
      folder.id,
      msg.uid,
      env.messageId || null,
      env.inReplyTo || null,
      env.from?.[0]?.address || '',
      env.from?.[0]?.name || '',
      extractEnvelopeAddresses(env.to),
      extractEnvelopeAddresses(env.cc),
      extractEnvelopeAddresses(env.bcc),
      extractEnvelopeAddresses(env.replyTo),
      env.subject || '(no subject)',
      Math.floor((Number.isNaN(time) ? Date.now() : time) / 1000),
      flags.includes('\\Seen') ? 1 : 0,
      flags.includes('\\Flagged') ? 1 : 0,
      flags.includes('\\Draft') ? 1 : 0,
      hasAttachmentParts(msg.bodyStructure) ? 1 : 0,
      JSON.stringify(flags),
      msg.size || 0,
    ],
  };
}

const insertStmt = db.prepare(`
  INSERT OR IGNORE INTO messages (
    id, account_id, folder_id, uid, message_id, in_reply_to,
    from_address, from_name, to_addresses, cc_addresses, bcc_addresses, reply_to,
    subject, date,
    is_read, is_starred, is_draft, has_attachments, flags, size
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

export function insertMessage(message: NewMessage): boolean {
  return insertStmt.run(...message.values).changes > 0;
}

const saveBodyStmt = db.prepare(
  `UPDATE messages
   SET body_text = ?, body_html = ?, snippet = ?, raw_headers = ?, "references" = ?,
       has_attachments = ?, reply_to = ?
   WHERE id = ?`,
);
const clearAttachments = db.prepare('DELETE FROM attachments WHERE message_id = ?');
const insertAttachment = db.prepare(
  'INSERT INTO attachments (id, message_id, filename, content_type, size, content_id, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
);

/**
 * Stores a downloaded message. One transaction: a body saved without its attachments would
 * look complete and never be fetched again. The raw source is not kept, as it repeats
 * everything here at about twice the space; the source view asks the server for it.
 */
type SaveBody = (dbId: string, parsed: ParsedMail) => void;
export const saveBody: SaveBody = db.transaction((dbId: string, parsed: ParsedMail) => {
  const refs = parsed.references
    ? JSON.stringify(Array.isArray(parsed.references) ? parsed.references : [parsed.references])
    : null;
  const attachments = parsed.attachments || [];
  saveBodyStmt.run(
    parsed.text || null,
    parsed.html || null,
    makeSnippet(parsed.text),
    extractRawHeaders(parsed) || null,
    refs,
    attachments.length > 0 ? 1 : 0,
    extractReplyTo(parsed),
    dbId,
  );
  clearAttachments.run(dbId);
  for (const att of attachments) {
    insertAttachment.run(
      uuid(),
      dbId,
      att.filename || 'unnamed',
      att.contentType || 'application/octet-stream',
      att.size || (att.content ? att.content.length : 0),
      att.cid || null,
      att.content || null,
    );
  }
});

/** Stores a complete message from the offline download, reusing a header-only row if there is one. */
type SaveComplete = (
  message: NewMessage,
  folder: FolderRow,
  parsed: ParsedMail,
) => 'saved' | 'skipped' | 'mismatch';
export const saveCompleteMessage: SaveComplete = db.transaction(
  (message: NewMessage, folder: FolderRow, parsed: ParsedMail) => {
    const byUid = db
      .prepare(
        'SELECT id, message_id, snippet IS NOT NULL AS done FROM messages WHERE account_id = ? AND folder_id = ? AND uid = ?',
      )
      .get(folder.account_id, folder.id, message.uid) as
      { id: string; message_id: string | null; done: number } | undefined;
    if (byUid) {
      if ((byUid.message_id || null) !== message.messageId) return 'mismatch';
      if (!byUid.done) saveBody(byUid.id, parsed);
      return 'saved';
    }
    if (message.messageId) {
      // Moved or sent by this app: the row exists but its new UID was not known yet.
      const waiting = db
        .prepare(
          `SELECT id, folder_id, snippet IS NOT NULL AS done FROM messages
           WHERE message_id = ? AND account_id = ? AND uid IS NULL
           ORDER BY folder_id = ? DESC LIMIT 1`,
        )
        .get(message.messageId, folder.account_id, folder.id) as
        { id: string; folder_id: string; done: number } | undefined;
      if (waiting && waiting.folder_id !== folder.id) {
        if (!waiting.done) saveBody(waiting.id, parsed);
        return 'skipped';
      }
      if (waiting) {
        db.prepare('UPDATE messages SET uid = ? WHERE id = ?').run(message.uid, waiting.id);
        if (!waiting.done) saveBody(waiting.id, parsed);
        return 'saved';
      }
    }
    if (insertMessage(message)) saveBody(message.id, parsed);
    return 'saved';
  },
);

export function updateFolderCounts(folderId: string): void {
  db.prepare(
    `UPDATE folders SET
       total_messages = (SELECT COUNT(*) FROM messages WHERE folder_id = @id),
       unread_messages = (SELECT COUNT(*) FROM messages WHERE folder_id = @id AND is_read = 0)
     WHERE id = @id`,
  ).run({ id: folderId });
}

/**
 * UIDs only mean something while the folder's UIDVALIDITY stays the same. When the server
 * renumbers a folder, drop the old UIDs; messages are matched again by Message-ID.
 */
export function checkUidValidity(folder: FolderRow, uidValidity: bigint | undefined): void {
  if (!uidValidity) return;
  const current = String(uidValidity);
  const row = db.prepare('SELECT uidvalidity FROM folders WHERE id = ?').get(folder.id) as
    { uidvalidity: string | null } | undefined;
  if (!row || row.uidvalidity === current) return;
  db.transaction(() => {
    if (row.uidvalidity !== null) {
      db.prepare('UPDATE messages SET uid = NULL WHERE folder_id = ?').run(folder.id);
    }
    db.prepare('UPDATE folders SET uidvalidity = ?, highest_modseq = NULL WHERE id = ?').run(
      current,
      folder.id,
    );
  })();
}

/**
 * Removes local messages that are gone from the server. `serverUids` must be the complete list;
 * `uidNext` is from before it was read, so mail that arrived since is not taken for deleted.
 * Returns how many were held back for the user to decide.
 */
export function applyRemovals(folder: FolderRow, serverUids: number[], uidNext: number): number {
  const local = db
    .prepare(
      'SELECT id, uid, message_id FROM messages WHERE account_id = ? AND folder_id = ? AND uid IS NOT NULL',
    )
    .all(folder.account_id, folder.id) as { id: string; uid: number; message_id: string | null }[];
  const onServer = new Set(serverUids);
  const newest = serverUids.reduce((max, uid) => Math.max(max, uid), 0);
  const gone = local.filter((m) => (m.uid < uidNext || m.uid <= newest) && !onServer.has(m.uid));

  let removable = gone;
  let held = 0;
  if (gone.length > HOLD_MIN && !TRANSIENT_TYPES.includes(folder.type)) {
    // Mail that was only moved still has a copy in another folder that is kept.
    const copy = db.prepare(
      `SELECT 1 FROM messages m JOIN folders f ON f.id = m.folder_id
       WHERE m.message_id = ? AND m.account_id = ? AND m.folder_id != ? AND m.snippet IS NOT NULL
         AND f.type NOT IN ('trash', 'spam', 'drafts', 'starred') LIMIT 1`,
    );
    const moved = gone.filter(
      (m) => m.message_id && copy.get(m.message_id, folder.account_id, folder.id),
    );
    const lost = gone.length - moved.length;
    if (lost > HOLD_MIN && lost > local.length * HOLD_SHARE) {
      removable = moved;
      held = lost;
    }
  }

  db.transaction(() => {
    const remove = db.prepare('DELETE FROM messages WHERE id = ?');
    for (const m of removable) remove.run(m.id);
    const removed = new Set(removable.map((m) => m.id));
    db.prepare('DELETE FROM held_removals WHERE folder_id = ?').run(folder.id);
    if (held) {
      const hold = db.prepare('INSERT INTO held_removals (message_id, folder_id) VALUES (?, ?)');
      for (const m of gone) if (!removed.has(m.id)) hold.run(m.id, folder.id);
    }
  })();
  return held;
}

/** The user's answer to held removals: follow the server, or keep the messages here for good. */
type ResolveHeld = (folderId: string, action: 'keep' | 'remove') => number;
export const resolveHeld: ResolveHeld = db.transaction((folderId, action) => {
  const ids = 'SELECT message_id FROM held_removals WHERE folder_id = ?';
  const changed =
    action === 'remove'
      ? db.prepare(`DELETE FROM messages WHERE folder_id = ? AND id IN (${ids})`)
      : db.prepare(`UPDATE messages SET uid = NULL WHERE folder_id = ? AND id IN (${ids})`);
  const count = changed.run(folderId, folderId).changes;
  db.prepare('DELETE FROM held_removals WHERE folder_id = ?').run(folderId);
  updateFolderCounts(folderId);
  return count;
});
