import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';

export const digest = text => createHash('sha256').update(text).digest('hex');
export const scanTicket = (personalKey, id) => createHmac('sha256', personalKey)
  .update('my-cc/scan/v1\0' + id).digest().subarray(0, 24).toString('base64url');
export const scanRestoreToken = ticket => createHmac('sha256', ticket).update('my-cc/scan-restore/v1').digest('base64url');
export const tabResumeProof = (restoreToken, nonce) => nonce + '.' + createHmac('sha256', restoreToken)
  .update('my-cc/tab-resume/v1\0' + nonce).digest('base64url');
export function tabSessionValue(id, proof) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof proof !== 'string' || !/^[\w-]{22}\.[\w-]{43}$/.test(proof)) return null;
  return id + '.' + proof.slice(0, 22) + '.' + createHash('sha256').update('my-cc/tab-cookie/v1\0' + proof).digest('base64url');
}
export const secret = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const now = () => Math.floor(Date.now() / 1000);
export const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(id);
export const online = record => record && record.lease > Date.now();
export const display = text => typeof text === 'string'
  ? Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, '')).slice(0, 128).join('').trim() : '';

export function processId(owner, instance) {
  const hash = createHash('sha256');
  for (const text of [owner, instance]) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(Buffer.byteLength(text));
    hash.update(size).update(text);
  }
  return hash.digest('hex');
}

export function loadConfig(file) {
  const doc = parse(readFileSync(file, 'utf8'));
  const url = new URL(doc.public_origin);
  if (url.origin !== doc.public_origin || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('public_origin 必须是 HTTP 或 HTTPS 源');
  }
  if (!Number.isSafeInteger(doc.revision) || doc.revision < 1) throw new Error('缺少正整数 revision');
  const keys = new Map(), ids = new Set();
  for (const item of doc.credentials ?? []) {
    if (!validId(item.user_id) || !validId(item.key_id) || !/^[0-9a-f]{64}$/.test(item.sha256)
      || keys.has(item.sha256) || ids.has(item.key_id)
      || (item.expires_at !== undefined && !Number.isSafeInteger(item.expires_at))) throw new Error('无效或重复的凭据配置');
    keys.set(item.sha256, { owner: item.user_id, id: item.key_id, expires: item.expires_at ?? 0 });
    ids.add(item.key_id);
  }
  const fingerprint = digest(JSON.stringify([...keys.entries()].sort(([a], [b]) => a.localeCompare(b))));
  return { ...doc, keys, fingerprint, secure: url.protocol === 'https:' };
}

export function publicProcess(p) {
  return { id: p.id, device: p.device, program: p.program, title: p.title, started: p.started, online: !!online(p) };
}
