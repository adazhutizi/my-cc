import Redis from 'ioredis';
import { DEFAULT_MAX_SESSIONS_PER_IP, keyIdentity, matchesProcess, processId, validId } from './config.mjs';

export const LEASE = 45, HISTORY = 86400;
const encode = JSON.stringify;
const decode = value => value == null ? null : JSON.parse(value);

export class Store {
  constructor(url, namespace = 'my-cc') {
    this.prefix = namespace + ':';
    if (url) {
      this.redis = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 3500 });
      this.redis.on('error', () => {}); // Operations reject. Never fall back to local state.
      this.redis.on('close', () => { this.legacyUntil = undefined; });
    } else {
      this.entries = new Map();
      this.timer = setInterval(() => {
        for (const [k, v] of this.entries) if (v.until <= Date.now()) this.entries.delete(k);
      }, 30000).unref();
    }
  }
  local(k) {
    const entry = this.entries.get(k);
    if (entry && entry.until > Date.now()) return entry.value;
    this.entries.delete(k);
    return null;
  }
  async get(k) {
    return this.redis ? decode(await this.redis.get(this.prefix + k)) : this.local(k);
  }
  async set(k, value, ttl) {
    if (this.redis) await this.redis.set(this.prefix + k, encode(value), 'EX', ttl);
    else this.entries.set(k, { value, until: Date.now() + ttl * 1000 });
  }
  async take(k) {
    if (this.redis) return decode(await this.redis.call('GETDEL', this.prefix + k));
    const value = this.local(k);
    this.entries.delete(k);
    return value;
  }
  // Scan sessions share their PTY's lifetime, including its offline history window.
  async addScanSession(grant, hash) {
    const k = 'scan-sessions:' + grant.scope;
    if (this.redis) {
      return !!await this.redis.eval(`
        local record = redis.call('GET',KEYS[1])
        if not record then return 0 end
        local p = cjson.decode(record)
        if p.key ~= ARGV[1] then return 0 end
        redis.call('HSET',KEYS[2],ARGV[2],ARGV[3])
        redis.call('EXPIRE',KEYS[2],ARGV[4])
        return 1`, 2, this.prefix + 'process:' + grant.scope, this.prefix + k, grant.key, hash, encode({ ...grant, owner: keyIdentity(grant.key) }), HISTORY);
    }
    const p = this.local('process:' + grant.scope);
    if (!p || p.key !== grant.key) return false;
    const sessions = this.local(k) || new Map();
    sessions.set(hash, grant);
    await this.set(k, sessions, HISTORY);
    return true;
  }
  async session({ scope, hash }) {
    if (!scope) return this.get('session:' + hash);
    const k = 'scan-sessions:' + scope;
    return this.redis ? decode(await this.redis.hget(this.prefix + k, hash)) : this.local(k)?.get(hash);
  }
  async endSession({ scope, hash }) {
    if (!scope) return this.take('session:' + hash);
    const k = 'scan-sessions:' + scope;
    if (this.redis) return this.redis.hdel(this.prefix + k, hash);
    this.local(k)?.delete(hash);
  }
  async hits(k, ttl) {
    if (this.redis) return this.redis.eval(`
      local n = redis.call('INCR', KEYS[1])
      if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
      return n`, 1, this.prefix + k, ttl);
    const n = (this.local(k) ?? 0) + 1;
    if (n === 1) this.entries.set(k, { value: n, until: Date.now() + ttl * 1000 });
    else this.entries.get(k).value = n;
    return n;
  }
  async revision(number, digest, legacyDigests = []) {
    if (!this.redis) return true;
    return !!await this.redis.eval(`
      local rev = tonumber(redis.call('HGET',KEYS[1],'revision') or '-1')
      if tonumber(ARGV[1]) > rev then
        redis.call('HSET',KEYS[1],'revision',ARGV[1],'digest',ARGV[2])
        return 1
      end
      if tonumber(ARGV[1]) ~= rev then return 0 end
      local current = redis.call('HGET',KEYS[1],'digest')
      if current == ARGV[2] then return 1 end
      for i = 3, #ARGV do
        if current == ARGV[i] then
          redis.call('HSET',KEYS[1],'digest',ARGV[2])
          return 1
        end
      end
      return 0`, 1, this.prefix + 'credentials', number, digest, ...legacyDigests);
  }
  // Older named directories used a different Redis index. Reindex live and offline history by its recorded key.
  async importDirectories() {
    if (!this.redis || this.legacyUntil !== undefined) return;
    const marker = this.prefix + 'key-directories:v1';
    const imported = await this.redis.get(marker);
    if (imported !== null) { this.legacyUntil = Number(imported); return; }
    let found = false;
    const start = this.prefix + 'process:';
    const pattern = start.replace(/[\\*?\[\]]/g, '\\$&') + '*';
    for await (const batch of this.redis.scanStream({ match: pattern, count: 128 })) {
      if (!batch.length) continue;
      const records = await this.redis.mget(batch);
      await Promise.all(records.map(async (raw, index) => {
        const p = decode(raw);
        if (!p || !validId(p.owner) || !/^[a-f0-9]{64}$/.test(p.key) || batch[index] !== start + p.id) return;
        found = true;
        const directory = this.prefix + 'owner:' + keyIdentity(p.key);
        await this.redis.eval(`
          if redis.call('EXISTS',KEYS[1]) == 1 then
            redis.call('ZADD',KEYS[2],'NX',ARGV[1],ARGV[2])
            redis.call('EXPIRE',KEYS[2],ARGV[3])
          end`, 2, batch[index], directory, Date.now() + HISTORY * 1000, p.id, HISTORY);
      }));
    }
    const until = found ? Date.now() + HISTORY * 1000 : 0;
    await this.redis.set(marker, String(until));
    this.legacyUntil = until;
  }
  async previousProcessIds(key, instance, id, oldName) {
    const current = await this.get('process:' + id);
    const ids = new Set(current?.key === key ? current.aliases?.map(a => a.id) : []);
    const addName = name => {
      const original = processId(name, instance);
      ids.add(original);
      ids.add(processId(key, original));
    };
    if (oldName) addName(oldName);
    if (this.legacyUntil > Date.now()) {
      for (const p of await this.list({ key })) {
        if (!validId(p.owner)) continue;
        const original = processId(p.owner, instance);
        if (p.id === original || p.id === processId(key, original)) addName(p.owner);
      }
    }
    ids.delete(id);
    return [...ids];
  }
  // A superseded connection must never update or remove its replacement.
  // Update the process and its lookup indexes under the same generation check.
  async process(record, { expect = '', remove = false, maxPerIp = DEFAULT_MAX_SESSIONS_PER_IP } = {}) {
    const k = 'process:' + record.id;
    const sessionsKey = 'scan-sessions:' + record.id;
    const scanKey = record.scanHash && 'scan:' + record.scanHash;
    const aliases = record.aliases ?? [];
    const scanGrant = { key: record.key, scope: record.id };
    const now = Date.now();
    const scanTtl = remove ? 0 : Math.max(0, record.lease - now);
    const ip = record.registrationIp;
    if (!this.redis) {
      const old = this.local(k);
      if (old && old.key !== record.key) return false;
      if (expect && old?.generation !== expect) return false;
      if (old?.aliases?.some(prior => !aliases.some(a => a.id === prior.id))) return false;
      if (ip && scanTtl) {
        const index = 'registration-ip:' + ip;
        const leases = this.local(index) ?? new Map();
        for (const [id, until] of leases) if (until <= now) leases.delete(id);
        if (!leases.has(record.id) && leases.size >= maxPerIp) return false;
        leases.set(record.id, record.lease);
        this.entries.set(index, { value: leases, until: now + LEASE * 1000 });
      }
      if (old?.registrationIp && (!scanTtl || old.registrationIp !== ip)) {
        this.local('registration-ip:' + old.registrationIp)?.delete(record.id);
      }
      if (remove) this.entries.delete(k);
      else this.entries.set(k, { value: { ...record }, until: Date.now() + HISTORY * 1000 });
      if (remove) this.entries.delete(sessionsKey);
      else if (this.local(sessionsKey)) this.entries.get(sessionsKey).until = Date.now() + HISTORY * 1000;
      if (scanKey) {
        if (scanTtl) this.entries.set(scanKey, { value: scanGrant, until: record.lease });
        else this.entries.delete(scanKey);
      }
      for (const alias of aliases) {
        const previous = 'process:' + alias.id;
        const oldSessions = 'scan-sessions:' + alias.id, sessions = this.local(oldSessions);
        if (this.local(previous)?.key === record.key) {
          this.entries.delete(previous);
          sessions?.set('legacy-key', record.key);
        }
        if (sessions?.get('legacy-key') === record.key) {
          if (remove) this.entries.delete(oldSessions);
          else this.entries.get(oldSessions).until = Date.now() + HISTORY * 1000;
        }
        for (const [index, value] of [['legacy-id:' + record.key + ':' + alias.id, record.id], ['legacy-scan:' + alias.restoreHash, scanGrant]]) {
          if (remove) this.entries.delete(index);
          else this.entries.set(index, { value, until: Date.now() + HISTORY * 1000 });
        }
      }
      return true;
    }
    // Keep the self-registration wire format readable by older nodes during a rolling upgrade.
    const owner = keyIdentity(record.key);
    const keys = [this.prefix + k, this.prefix + 'owner:' + owner, this.prefix + sessionsKey, this.prefix + (scanKey || k)];
    for (const alias of aliases) keys.push(this.prefix + 'process:' + alias.id,
      this.prefix + 'legacy-id:' + record.key + ':' + alias.id, this.prefix + 'legacy-scan:' + alias.restoreHash,
      this.prefix + 'scan-sessions:' + alias.id);
    return !!await this.redis.eval(`
      local raw = redis.call('GET',KEYS[1])
      local old = raw and cjson.decode(raw)
      if old and old.key ~= ARGV[10] then return 0 end
      if ARGV[1] ~= '' and (not old or old.generation ~= ARGV[1]) then return 0 end
      local incoming = cjson.decode(ARGV[4])
      if old and old.aliases and ARGV[1] == '' then
        local included = {}
        for _,a in ipairs(incoming.aliases or {}) do included[a.id] = true end
        for _,a in ipairs(old.aliases) do if not included[a.id] then return 0 end end
      end
      local ip = incoming.registrationIp
      local ttl = tonumber(ARGV[8])
      if ip and ttl > 0 then
        local index = ARGV[12] .. ip
        local clock = redis.call('TIME')
        local ms = tonumber(clock[1])*1000 + math.floor(tonumber(clock[2])/1000)
        redis.call('ZREMRANGEBYSCORE',index,'-inf',ms)
        if not redis.call('ZSCORE',index,ARGV[3]) and redis.call('ZCARD',index) >= tonumber(ARGV[13]) then return 0 end
        redis.call('ZADD',index,ms+ttl,ARGV[3])
        redis.call('EXPIRE',index,ARGV[14])
      end
      if old and old.registrationIp and (ttl == 0 or old.registrationIp ~= ip) then
        redis.call('ZREM',ARGV[12] .. old.registrationIp,ARGV[3])
      end
      if ARGV[2] == '1' then
        redis.call('DEL',KEYS[1],KEYS[3])
        redis.call('ZREM',KEYS[2],ARGV[3])
      else
        redis.call('SET',KEYS[1],ARGV[4],'EX',ARGV[5])
        redis.call('ZADD',KEYS[2],ARGV[6],ARGV[3])
        redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',ARGV[7])
        redis.call('EXPIRE',KEYS[2],ARGV[5])
        redis.call('EXPIRE',KEYS[3],ARGV[5])
      end
      if ARGV[11] == '1' then
        if ARGV[8] == '0' then redis.call('DEL',KEYS[4])
        else redis.call('SET',KEYS[4],ARGV[9],'PX',ARGV[8]) end
      end
      for i = 5, #KEYS, 4 do
        local previous = redis.call('GET',KEYS[i])
        if previous then
          local prior = cjson.decode(previous)
          if prior.key == ARGV[10] then
            redis.call('DEL',KEYS[i])
            redis.call('ZREM',KEYS[2],prior.id)
            if redis.call('EXISTS',KEYS[i+3]) == 1 then redis.call('HSET',KEYS[i+3],'legacy-key',ARGV[10]) end
          end
        end
        if redis.call('HGET',KEYS[i+3],'legacy-key') == ARGV[10] then
          if ARGV[2] == '1' then redis.call('DEL',KEYS[i+3])
          else redis.call('EXPIRE',KEYS[i+3],ARGV[5]) end
        end
        if ARGV[2] == '1' then redis.call('DEL',KEYS[i+1],KEYS[i+2])
        else
          redis.call('SET',KEYS[i+1],cjson.encode(ARGV[3]),'EX',ARGV[5])
          redis.call('SET',KEYS[i+2],ARGV[9],'EX',ARGV[5])
        end
      end
      return 1`, keys.length, ...keys, expect, remove ? 1 : 0, record.id, encode({ ...record, owner }),
    HISTORY, now + HISTORY * 1000, now, scanTtl, encode({ ...scanGrant, owner }), record.key, scanKey ? 1 : 0,
    this.prefix + 'registration-ip:', maxPerIp, LEASE);
  }
  async findProcess({ key }, id) {
    const p = await this.get('process:' + id);
    if (p?.key === key) return p;
    const target = await this.get('legacy-id:' + key + ':' + id);
    if (!target && !(this.legacyUntil > Date.now())) return null;
    const alias = await this.get('process:' + (target || processId(key, id)));
    return alias?.key === key && matchesProcess(alias, id) ? alias : null;
  }
  async list({ key }) {
    const belongs = p => p && p.key === key;
    if (!this.redis) {
      return Array.from(this.entries.keys()).filter(k => k.startsWith('process:'))
        .map(k => this.local(k)).filter(belongs);
    }
    const ids = await this.redis.zrangebyscore(this.prefix + 'owner:' + keyIdentity(key), Date.now(), '+inf');
    if (!ids.length) return [];
    return (await this.redis.mget(ids.map(id => this.prefix + 'process:' + id))).map(decode).filter(belongs);
  }
  close() {
    clearInterval(this.timer);
    this.redis?.disconnect();
  }
}
