import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BlockList, isIP, SocketAddress } from 'node:net';
import { parse } from 'smol-toml';

export const digest = text => createHash('sha256').update(text).digest('hex');
export const keyIdentity = hash => 'key:' + digest('my-cc/owner/v1\0' + hash);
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
export const DEFAULT_MAX_SESSIONS_PER_IP = 20;
export const online = record => record && record.lease > Date.now();
export const display = (text, limit = 128) => typeof text === 'string'
  ? Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, '')).slice(0, limit).join('').trim() : '';

export function processId(namespace, instance) {
  const hash = createHash('sha256');
  for (const text of [namespace, instance]) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(Buffer.byteLength(text));
    hash.update(size).update(text);
  }
  return hash.digest('hex');
}

function jsonSetting(env, name) {
  try { return JSON.parse(env[name]); }
  catch { throw new Error(name + ' 必须是有效的 JSON'); }
}

function registrationNetworks(value) {
  if (value === undefined) return;
  const entries = typeof value === 'string' ? (value.trim() ? value.split(',') : []) : value;
  if (!Array.isArray(entries)) throw Error('registration_ip_allowlist 必须是 IP 或 CIDR 列表');
  const networks = { 4: new BlockList(), 6: new BlockList() };
  for (const entry of entries) {
    const parts = typeof entry === 'string' && /^([^/%\s]+)(?:\/(\d{1,3}))?$/.exec(entry.trim());
    let address = parts?.[1], family = isIP(address);
    const width = family === 4 ? 32 : 128;
    let prefix = parts?.[2] === undefined ? width : Number(parts[2]);
    if (!family || prefix > width) throw Error('registration_ip_allowlist 包含无效的 IP 或 CIDR');
    if (family === 6 && prefix >= 96) {
      const normalized = new SocketAddress({ address, family: 'ipv6' }).address;
      if (normalized.startsWith('::ffff:') && isIP(normalized.slice(7)) === 4) {
        address = normalized.slice(7); family = 4; prefix -= 96;
      }
    }
    networks[family].addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return networks;
}

export function allowsRegistrationIp(cfg, ip) {
  const family = isIP(ip);
  return !!family && (!cfg.registrationNetworks || cfg.registrationNetworks[family].check(ip, family === 4 ? 'ipv4' : 'ipv6'));
}

function environmentConfig(env) {
  return {
    public_origin: env.GATEWAY_PUBLIC_ORIGIN, registration: env.GATEWAY_REGISTRATION,
    credentials: env.GATEWAY_CREDENTIALS === undefined ? undefined : jsonSetting(env, 'GATEWAY_CREDENTIALS'),
    revision: Number(env.GATEWAY_REVISION ?? 1), namespace: env.GATEWAY_NAMESPACE,
    host: env.GATEWAY_HOST,
    cluster: env.GATEWAY_REDIS_URL || env.GATEWAY_CLUSTER_CERT || env.GATEWAY_NODE_ID ? {
      node_id: env.GATEWAY_NODE_ID, advertise_url: env.GATEWAY_ADVERTISE_URL,
      peers: env.GATEWAY_PEERS === undefined ? undefined : jsonSetting(env, 'GATEWAY_PEERS'),
      host: env.GATEWAY_HOST,
      ca: env.GATEWAY_CLUSTER_CA, cert: env.GATEWAY_CLUSTER_CERT, key: env.GATEWAY_CLUSTER_KEY,
    } : undefined,
  };
}

export function loadConfig(file, env = process.env) {
  const doc = file ? parse(readFileSync(file, 'utf8')) : environmentConfig(env);
  const url = doc.public_origin === undefined ? null : URL.parse(doc.public_origin);
  if (doc.public_origin !== undefined && (!url || url.origin !== doc.public_origin || !['http:', 'https:'].includes(url.protocol))) {
    throw new Error('public_origin 必须是 HTTP 或 HTTPS 源');
  }
  // Existing allowlists (including an empty one) keep their previous admission policy.
  const registration = doc.registration ?? (file || doc.credentials !== undefined ? 'listed' : 'open');
  if (!['open', 'listed'].includes(registration)) throw new Error('registration 必须是 open 或 listed');
  const networks = registrationNetworks(env.GATEWAY_REGISTRATION_IP_ALLOWLIST ?? doc.registration_ip_allowlist);
  const limit = env.GATEWAY_MAX_SESSIONS_PER_IP ?? doc.max_sessions_per_ip ?? DEFAULT_MAX_SESSIONS_PER_IP;
  const maxSessionsPerIp = Number(limit);
  if (!['number', 'string'].includes(typeof limit) || !/^\d+$/.test(String(limit)) ||
      !Number.isSafeInteger(maxSessionsPerIp) || maxSessionsPerIp < 1) {
    throw Error('max_sessions_per_ip 必须是正整数');
  }
  if (!Number.isSafeInteger(doc.revision) || doc.revision < 1) throw new Error('缺少正整数 revision');
  const { credentials = [], ...settings } = doc;
  if (!Array.isArray(credentials)) throw new Error('凭据配置必须是包含 sha256 的数组');
  const keys = new Map(), legacyNames = new Map(), legacyEntries = [];
  for (const item of credentials) {
    if (typeof item?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256) || keys.has(item.sha256) ||
      (item.expires_at !== undefined && !Number.isSafeInteger(item.expires_at))) throw new Error('无效或重复的凭据配置');
    const expires = item.expires_at ?? 0;
    keys.set(item.sha256, expires);
    // Import only the information needed to recognize old links and the previous Redis policy.
    if (validId(item.user_id)) {
      legacyNames.set(item.sha256, item.user_id);
      legacyEntries.push([item.sha256, { owner: item.user_id, id: item.key_id ?? item.sha256, expires }]);
    }
  }
  const policyDigest = entries => digest((registration === 'open' ? 'open\0' : '') +
    JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b))));
  const credentialFingerprint = policyDigest([...keys]);
  const rules = networks && [...new Set([...networks[4].rules, ...networks[6].rules])].sort();
  const defaultAdmission = !networks && maxSessionsPerIp === DEFAULT_MAX_SESSIONS_PER_IP;
  const fingerprint = defaultAdmission ? credentialFingerprint : digest(JSON.stringify([credentialFingerprint, rules, maxSessionsPerIp]));
  const legacyFingerprints = [];
  if (defaultAdmission && keys.size && legacyEntries.length === keys.size) {
    const previous = policyDigest(legacyEntries);
    legacyFingerprints.push(previous);
    if (new Set(legacyNames.values()).size < keys.size) legacyFingerprints.push(digest('my-cc/key-isolation/v1\0' + previous));
  }
  return { ...settings, registration, registrationNetworks: networks, maxSessionsPerIp, keys, fingerprint, legacyNames, legacyFingerprints };
}

export function allowsKey(cfg, hash) {
  return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) && (cfg.registration === 'open' || cfg.keys.has(hash));
}

export const matchesProcess = (p, id) => p && typeof id === 'string' && (p.id === id || p.legacyId === id || p.aliases?.some(alias => alias.id === id));
export const matchesRestore = (p, hash) => p && typeof hash === 'string' && (p.restoreHash === hash || p.legacyRestoreHash === hash || p.aliases?.some(alias => alias.restoreHash === hash));

export function publicProcess(p) {
  return { id: p.id, device: p.device, program: p.program, title: p.title, started: p.started, online: !!online(p),
    ...(p.startFolder && { startFolder: p.startFolder }),
    ...(p.customName && { customName: p.customName }),
    ...(p.supportsAttention && { supportsAttention: true }) };
}
