# Mail Client

A lightweight local email client built with Express, React, and SQLite. Connects to any standard IMAP/SMTP mail server.

> **Disclaimer:** This software is provided as-is with no warranty or guarantee. Use at your own risk. See [LICENSE](LICENSE) for details.

## Features

- **IMAP/SMTP support** — Connect any standard mail server (Gmail, Fastmail, Outlook, Yahoo, ProtonMail Bridge, self-hosted, etc.)
- **Multi-account** — Manage multiple email accounts with unified inbox
- **Mailbox sync** — Downloads and caches messages locally in SQLite with incremental sync
- **Offline mail** — Optional full local copy of every email and attachment, read-only on the server. See [Reading mail offline](#reading-mail-offline-optional)
- **Encrypted backups** — With `DB_ENCRYPTION=on`, automatic daily backups, plus weekly copies to an external drive if `BACKUP_DIR` is set
- **Three-pane layout** — Sidebar folders, message list, and reading pane
- **Rich text compose** — TipTap editor with formatting toolbar and plain text toggle
- **Reply, Reply All, Forward** — Full email composition with SMTP sending
- **Archive** — One-click or press "A" to archive, auto-detects IMAP archive folder
- **Star, Read/Unread, Delete** — Flag management synced back to the server
- **Threaded conversations** — Messages grouped by thread across folders
- **Full-text search** — Powered by SQLite FTS5 across subject, sender, and body
- **Dark / Light / Auto theme** — Persisted theme with system preference detection
- **Default account** — Pin a default account that auto-selects on launch
- **Attachments** — View, download, and inline images; compose with file attachments; forward with attachments
- **Multi-select** — Checkbox selection with shift-click range, Select All, bulk archive/delete/mark read
- **Move, Spam, Empty Trash, Empty Spam** — Folder management with IMAP flag sync
- **Smart folder dedup** — Duplicate IMAP folders (e.g. Trash/Deleted Messages) resolved using special-use flags
- **Keyboard shortcuts** — A to archive, Delete/Backspace to trash, Escape to clear selection
- **Sandboxed HTML rendering** — Emails rendered in iframe without `allow-same-origin` for XSS protection
- **PM2 ready** — Production process management out of the box

## Architecture

```
src/
├── server/
│   ├── index.ts              # Express server entry point
│   ├── db/
│   │   ├── cipher.ts         # Database key, SQLCipher open, encryption checks
│   │   └── database.ts       # SQLite schema + typed helpers
│   ├── services/
│   │   ├── backups.ts        # Automatic encrypted backups (daily, and weekly to BACKUP_DIR)
│   │   ├── imap.ts           # IMAP connection pool, sync, flag management
│   │   ├── mailStore.ts      # Saving messages, removals from the server, folder counts
│   │   ├── offline.ts        # Offline mail download, pause and resume
│   │   └── smtp.ts           # SMTP sending + Sent folder IMAP APPEND
│   ├── routes/
│   │   ├── accounts.ts       # Account CRUD + sync triggers
│   │   ├── folders.ts        # Folder listing + per-folder sync
│   │   ├── messages.ts       # Message list, read, update, delete, search, send, settings
│   │   └── offline.ts        # Offline mail status and controls
│   └── utils/
│       ├── apiAuth.ts        # Access token and per-item link signatures
│       └── buildCheck.ts     # Stale build detection
├── client/
│   ├── main.tsx              # React entry point
│   ├── App.tsx               # Main app shell + state management
│   ├── hooks/
│   │   ├── api.ts            # Typed API client
│   │   ├── auth.ts           # Token storage and unlock
│   │   └── utils.ts          # Date formatting, avatar colors, folder sorting
│   ├── components/
│   │   ├── AuthGate.tsx      # Unlock screen
│   │   ├── Sidebar.tsx       # Folder nav, unified inbox, account switcher, theme toggle
│   │   ├── MessageList.tsx   # Scrollable message list with search and pagination
│   │   ├── MessageView.tsx   # Email reader with HTML/text/headers/source views
│   │   ├── OfflineMail.tsx   # Offline mail download status and controls
│   │   ├── Compose.tsx       # Rich text compose modal with expand/collapse
│   │   └── AddAccount.tsx    # IMAP account setup form
│   └── styles/
│       └── global.css        # CSS variables, dark/light themes, animations
scripts/
└── db.js                     # Key, encrypt, backup, check and restore (npm run db)
```

## Setup

### 1. Install dependencies

The project pins Node 24.24.0 in `.nvmrc`. Run `nvm use` first if you use nvm.

```bash
npm install
```

### 2. Configure environment (optional)

```bash
cp .env.example .env
```

```env
PORT=3200
HOST=127.0.0.1   # Optional. Bind address (defaults to 127.0.0.1, local only)
DATA_DIR=/Users/yourname/.mailclient-data   # Absolute path OUTSIDE cloud-synced folders
ENCRYPTION_KEY=   # Required. Generate: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
DB_ENCRYPTION=off # Optional. "on" requires an encrypted mail.db (default: off). See below
DB_KEY=           # Optional. 64 hex characters; only where there is no macOS Keychain
BACKUP_DIR=       # Optional. Existing folder (e.g. on an external drive) for weekly backups. Needs DB_ENCRYPTION=on
```

> **Important:** Do not store the SQLite database inside a cloud-synced directory (Tresorit, Dropbox, iCloud Drive, etc.). Cloud sync can corrupt SQLite WAL files mid-transaction. Use an absolute path to a local-only directory like `~/.mailclient-data/`.

### 3. Development

```bash
npm run dev
```

This starts both the Express API server (port 3200) and Vite dev server with hot reload.

### 4. Production build

```bash
npm run build
```

Compiles the TypeScript server to `dist/server/` and bundles the React client to `dist/client/`.

### 5. Run with PM2

```bash
npm run build
npm run pm2:start

# Other PM2 commands
npm run pm2:logs
npm run pm2:restart
npm run pm2:stop
```

The production server serves both the API and the static React build on port 3200.

> **Local-only server:** The server binds to `127.0.0.1` by default, so it is reachable only from this machine at `http://127.0.0.1:3200`. Use that address rather than `localhost`, which can resolve to an IPv6 address this server does not listen on. Requests with any other `Host` header are refused with 403, and state-changing requests from other websites are refused. Change `HOST` only if you understand the exposure.

### 6. Unlock the app

Every API request except `/api/health` needs a per-install access token. The server creates it on first start as `api-token` in `DATA_DIR`, readable only by your user account.

1. Run `npm run token:copy` to copy the token to the clipboard (macOS; on other systems it prints the file's path).
2. Open the app and paste the token into the unlock screen.

Each browser remembers the token, and `localhost` and `127.0.0.1` count as separate sites. Other local tools send it as `Authorization: Bearer <token>`. To replace it, delete the file and restart the server.

> **Limit:** The token stops websites, other user accounts, and programs that can reach the port but not your files. It does not stop malware running as your own user.

## Encrypting the mail database (optional)

Encryption is off by default. `npm run db -- encrypt` encrypts the whole `mail.db` file, including the search index, in the SQLCipher 4 format, so copies and backups of the file cannot be read without the key. It does not stop software running as your own user, which can ask the Keychain for the key.

The key lives in the macOS login Keychain. On other systems, supply it as `DB_KEY` in the environment (64 hex characters).

Set-up:

1. `npm run build`
2. `npm run db -- key-create` creates the key and copies it to the clipboard. Save it as a recovery key somewhere other than this computer. Without it, a lost computer means backups cannot be read.
3. `npm run db -- key-check` confirms the saved copy matches the Keychain.
4. `npm run pm2:stop`, and quit any other programs using the database.
5. `npm run db -- encrypt`
6. Set `DB_ENCRYPTION=on` in `.env`, then start the app.

`encrypt` keeps the readable original as `mail.db.unencrypted-<date>` in `DATA_DIR`. Delete it yourself once you are sure everything works. Older backups made before this stay readable.

With `DB_ENCRYPTION=on`, the app refuses to start if the database is readable, missing or empty, or if the key is missing or wrong. It never creates a new database in its place. Any value other than `on` or `off` is an error. Restart other programs that read the database after encrypting or restoring it.

**Automatic backups.** With `DB_ENCRYPTION=on`, the app makes an encrypted backup each day in `DATA_DIR/backups/daily` and keeps the newest 7. If `BACKUP_DIR` names an existing folder, such as one on an external drive, it also makes a weekly backup there while the drive is connected. The app never deletes anything in that folder.

Run these commands in a terminal, because the key prompt is hidden:

| Command           | Purpose                                                                        |
| ----------------- | ------------------------------------------------------------------------------ |
| `key-create`      | Create the key, store it in the Keychain and copy it to the clipboard          |
| `key-check`       | Check a saved recovery key against the Keychain                                |
| `key-import`      | Store a recovery key in this Mac's Keychain                                    |
| `encrypt`         | Encrypt `mail.db`. The original is renamed, never deleted                      |
| `backup [folder]` | Write an encrypted backup (default: `DATA_DIR/backups/manual`)                 |
| `check <file>`    | Open a backup using a recovery key you type in                                 |
| `restore <file>`  | Replace `mail.db` with a backup. A copy of the current database is saved first |

Each command is run as `npm run db -- <command>`.

**New computer:** install the app, run `npm run db -- key-import` and paste the recovery key, run `npm run db -- restore <file>` with a backup, then set `DB_ENCRYPTION=on` in `.env`.

## Reading mail offline (optional)

Open **Offline Mail** in the sidebar and press **Start download**. The app keeps a copy of every email with its attachments, except Trash, Spam, Drafts and Starred.

- Nothing is marked as read or changed on the server, since folders are opened read-only.
- Press **Pause** to stop; downloading resumes after a restart.
- The app checks for new mail hourly. It pauses when less than 5 GB is free on the drive holding `DATA_DIR`.
- Allow roughly the size of your mailbox on the server in disk space.
- Emails deleted on the server are deleted here too. If one check would remove more than 50 emails and over 5% of a folder, the app keeps them and asks you in Offline Mail.
- View source needs a connection, because sources are not stored locally.

## Adding an account

Click **Add Account** in the sidebar and fill in your IMAP/SMTP details:

| Field       | Example                          |
| ----------- | -------------------------------- |
| Email       | `you@fastmail.com`               |
| Password    | Use an **app-specific password** |
| IMAP Server | `imap.fastmail.com`              |
| IMAP Port   | `993` (SSL)                      |
| SMTP Server | `smtp.fastmail.com`              |
| SMTP Port   | `587` (STARTTLS)                 |

### Common IMAP servers

| Provider   | IMAP Host                 | SMTP Host                 |
| ---------- | ------------------------- | ------------------------- |
| Gmail      | `imap.gmail.com`          | `smtp.gmail.com`          |
| Fastmail   | `imap.fastmail.com`       | `smtp.fastmail.com`       |
| Yahoo      | `imap.mail.yahoo.com`     | `smtp.mail.yahoo.com`     |
| Outlook    | `outlook.office365.com`   | `smtp.office365.com`      |
| ProtonMail | `127.0.0.1:1143` (Bridge) | `127.0.0.1:1025` (Bridge) |
| iCloud     | `imap.mail.me.com`        | `smtp.mail.me.com`        |

For Gmail, use an [App Password](https://myaccount.google.com/apppasswords) rather than your regular password.

## Data

All data is stored in the directory specified by `DATA_DIR` (default: `~/.mailclient-data/mail.db`). To reset, delete the database file and restart. The directory is created automatically on first run if it doesn't exist.

## Notes

- Passwords are encrypted at rest in the local SQLite database.
- Initial sync fetches the most recent ~100 messages per folder. Subsequent syncs are incremental.
- Sent emails are saved to the server's Sent folder via IMAP APPEND.
- HTML emails are rendered in a sandboxed iframe with links opening in the browser.
- Duplicate IMAP folders are resolved using special-use flags (`\Trash`, `\Archive`, `\Sent`, etc.).
