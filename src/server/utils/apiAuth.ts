import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';

const TOKEN_FILE = 'api-token';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** Reads the per-install API token, creating it (owner-only) on first start. */
export function loadApiToken(dataDir: string): string {
  const file = path.join(dataDir, TOKEN_FILE);
  try {
    // 'wx' never replaces an existing token.
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  fs.chmodSync(file, 0o600);
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error(`${file} is not a valid token. Delete it and restart to create a new one.`);
  }
  return token;
}

function safeEqual(a: string, b: string): boolean {
  const digest = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

const apiToken = loadApiToken(process.env.DATA_DIR || './local_data');

/**
 * <img> and download links cannot send an Authorization header, so they carry a
 * signature that is valid for that one attachment or message only.
 */
export function mediaKey(kind: 'attachment' | 'cid', id: string): string {
  return crypto.createHmac('sha256', apiToken).update(`${kind}:${id}`).digest('hex');
}

function hasValidMediaKey(req: Request): boolean {
  if (req.method !== 'GET' || typeof req.query.key !== 'string') return false;
  const attachment = /^\/messages\/attachment\/([\w-]+)$/.exec(req.path);
  if (attachment) return safeEqual(req.query.key, mediaKey('attachment', attachment[1]));
  const cid = /^\/messages\/([\w-]+)\/cid\/[^/]+$/.exec(req.path);
  return cid !== null && safeEqual(req.query.key, mediaKey('cid', cid[1]));
}

/** Mounted on /api: refuses every request without the token or a media key. */
export function requireApiToken(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ') && safeEqual(header.slice(7), apiToken)) return next();
  if (hasValidMediaKey(req)) return next();
  res.status(401).json({ error: 'Access token required' });
}
