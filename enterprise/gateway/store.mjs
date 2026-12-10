import Redis from 'ioredis';
import { DEFAULT_MAX_SESSIONS_PER_IP, keyIdentity, matchesProcess, online, processId, validId } from './config.mjs';

export const LEASE = 45, HISTORY = 86400;
const encode = JSON.stringify;
const decode = value => value == null ? null : JSON.parse(value);
const nameKey = (key, id) => 'process-name:' + key + ':' + id;
const withName = (p, customName) => customName ? { ...p, customName } : p;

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
  // Removing a directory entry leaves existing scan logins valid for their remaining TTL.
  async clearedScanSource({ scope, key }) {
    const k = 'scan-sessions:' + scope;
    return (this.redis ? await this.redis.hget(this.prefix + k, 'cleared-key') : this.local(k)?.get('cleared-key')) === key;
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
  async process(record, { expect = '', remove = false, removeOffline = false, maxPerIp = DEFAULT_MAX_SESSIONS_PER_IP } = {}) {
    const k = 'process:' + record.id;
    const name = nameKey(record.key, record.id);
    const sessionsKey = 'scan-sessions:' + record.id;
    const scanKey = record.scanHash && 'scan:' + record.scanHash;
    const aliases = record.aliases ?? [];
    const scanGrant = { key: record.key, scope: record.id };
    const now = Date.now();
    const deleting = remove || removeOffline;
    const scanTtl = deleting ? 0 : Math.max(0, record.lease - now);
    const ip = record.registrationIp;
    if (!this.redis) {
      const old = this.local(k);
      if (old && old.key !== record.key) return false;
      if (expect && old?.generation !== expect) return false;
      if (removeOffline && (!old || online(old) || old.generation !== record.generation)) return false;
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
      if (deleting) {
        this.entries.delete(k);
        this.entries.delete(name);
      } else {
        this.entries.set(k, { value: { ...record }, until: now + HISTORY * 1000 });
        if (this.local(name)) this.entries.get(name).until = now + HISTORY * 1000;
      }
      const updateSessions = k => {
        const sessions = this.local(k);
        if (!sessions) return;
        if (removeOffline) sessions.set('cleared-key', record.key);
        else if (remove) this.entries.delete(k);
        else {
          if (!expect) sessions.delete('cleared-key');
          this.entries.get(k).until = now + HISTORY * 1000;
        }
      };
      updateSessions(sessionsKey);
      if (scanKey) {
        if (scanTtl) this.entries.set(scanKey, { value: scanGrant, until: record.lease });
        else this.entries.delete(scanKey);
      }
      for (const alias of aliases) {
        const previous = 'process:' + alias.id;
        const oldSessions = 'scan-sessions:' + alias.id, sessions = this.local(oldSessions);
        if (this.local(previous)?.key === record.key) {
          const previousName = nameKey(record.key, alias.id);
          const customName = this.local(previousName);
          if (customName && !deleting && !this.local(name)) this.entries.set(name, { value: customName, until: now + HISTORY * 1000 });
          this.entries.delete(previousName);
          this.entries.delete(previous);
          sessions?.set('legacy-key', record.key);
        }
        if (sessions?.get('legacy-key') === record.key) {
          updateSessions(oldSessions);
        }
        for (const [index, value] of [['legacy-id:' + record.key + ':' + alias.id, record.id], ['legacy-scan:' + alias.restoreHash, scanGrant]]) {
          if (deleting) this.entries.delete(index);
          else this.entries.set(index, { value, until: Date.now() + HISTORY * 1000 });
        }
      }
      return true;
    }
    // Keep the self-registration wire format readable by older nodes during a rolling upgrade.
    const owner = keyIdentity(record.key);
    const keys = [this.prefix + k, this.prefix + 'owner:' + owner, this.prefix + sessionsKey, this.prefix + (scanKey || k), this.prefix + name];
    for (const alias of aliases) keys.push(this.prefix + 'process:' + alias.id,
      this.prefix + 'legacy-id:' + record.key + ':' + alias.id, this.prefix + 'legacy-scan:' + alias.restoreHash,
      this.prefix + 'scan-sessions:' + alias.id, this.prefix + nameKey(record.key, alias.id));
    return !!await this.redis.eval(`
      local raw = redis.call('GET',KEYS[1])
      local old = raw and cjson.decode(raw)
      if old and old.key ~= ARGV[10] then return 0 end
      if ARGV[1] ~= '' and (not old or old.generation ~= ARGV[1]) then return 0 end
      local incoming = cjson.decode(ARGV[4])
      if ARGV[15] == '1' and (not old or old.generation ~= incoming.generation or (old.lease or 0) > tonumber(ARGV[7])) then return 0 end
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
      local function updateSessions(k)
        if ARGV[15] == '1' then
          if redis.call('EXISTS',k) == 1 then redis.call('HSET',k,'cleared-key',ARGV[10]) end
        elseif ARGV[2] == '1' then redis.call('DEL',k)
        else
          if ARGV[1] == '' then redis.call('HDEL',k,'cleared-key') end
          redis.call('EXPIRE',k,ARGV[5])
        end
      end
      updateSessions(KEYS[3])
      if ARGV[2] == '1' then
        redis.call('DEL',KEYS[1],KEYS[5])
        redis.call('ZREM',KEYS[2],ARGV[3])
      else
        redis.call('SET',KEYS[1],ARGV[4],'EX',ARGV[5])
        redis.call('EXPIRE',KEYS[5],ARGV[5])
        redis.call('ZADD',KEYS[2],ARGV[6],ARGV[3])
        redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',ARGV[7])
        redis.call('EXPIRE',KEYS[2],ARGV[5])
      end
      if ARGV[11] == '1' then
        if ARGV[8] == '0' then redis.call('DEL',KEYS[4])
        else redis.call('SET',KEYS[4],ARGV[9],'PX',ARGV[8]) end
      end
      for i = 6, #KEYS, 5 do
        local previous = redis.call('GET',KEYS[i])
        if previous then
          local prior = cjson.decode(previous)
          if prior.key == ARGV[10] then
            local name = redis.call('GET',KEYS[i+4])
            if name and ARGV[2] ~= '1' then redis.call('SET',KEYS[5],name,'EX',ARGV[5],'NX') end
            redis.call('DEL',KEYS[i],KEYS[i+4])
            redis.call('ZREM',KEYS[2],prior.id)
            if redis.call('EXISTS',KEYS[i+3]) == 1 then redis.call('HSET',KEYS[i+3],'legacy-key',ARGV[10]) end
          end
        end
        if redis.call('HGET',KEYS[i+3],'legacy-key') == ARGV[10] then
            updateSessions(KEYS[i+3])
        end
        if ARGV[2] == '1' then redis.call('DEL',KEYS[i+1],KEYS[i+2])
        else
          redis.call('SET',KEYS[i+1],cjson.encode(ARGV[3]),'EX',ARGV[5])
          redis.call('SET',KEYS[i+2],ARGV[9],'EX',ARGV[5])
        end
      end
      return 1`, keys.length, ...keys, expect, deleting ? 1 : 0, record.id, encode({ ...record, owner }),
    HISTORY, now + HISTORY * 1000, now, scanTtl, encode({ ...scanGrant, owner }), record.key, scanKey ? 1 : 0,
    this.prefix + 'registration-ip:', maxPerIp, LEASE, removeOffline ? 1 : 0);
  }
  async findProcess({ key }, id) {
    const p = await this.get('process:' + id);
    if (p?.key === key) return p;
    const target = await this.get('legacy-id:' + key + ':' + id);
    if (!target && !(this.legacyUntil > Date.now())) return null;
    const alias = await this.get('process:' + (target || processId(key, id)));
    return alias?.key === key && matchesProcess(alias, id) ? alias : null;
  }
  // The browser owns this value. Agent snapshots (including those from older nodes) only update the terminal title.
  async renameProcess({ key, id }, name) {
    const record = 'process:' + id, field = nameKey(key, id);
    if (!this.redis) {
      if (this.local(record)?.key !== key) return false;
      if (name) this.entries.set(field, { value: name, until: this.entries.get(record).until });
      else this.entries.delete(field);
      return true;
    }
    return !!await this.redis.eval(`
      local record = redis.call('GET',KEYS[1])
      if not record or cjson.decode(record).key ~= ARGV[1] then return 0 end
      if ARGV[2] == '' then redis.call('DEL',KEYS[2])
      else
        local ttl = redis.call('PTTL',KEYS[1])
        redis.call('SET',KEYS[2],ARGV[2],'PX',math.max(1,ttl))
      end
      return 1`, 2, this.prefix + record, this.prefix + field, key, name);
  }
  async list({ key }) {
    if (!this.redis) {
      return Array.from(this.entries.keys()).filter(k => k.startsWith('process:'))
        .map(k => this.local(k)).filter(p => p?.key === key)
        .map(p => withName(p, this.local(nameKey(key, p.id))));
    }
    const ids = await this.redis.zrangebyscore(this.prefix + 'owner:' + keyIdentity(key), Date.now(), '+inf');
    if (!ids.length) return [];
    const values = await this.redis.mget(ids.flatMap(id => [this.prefix + 'process:' + id, this.prefix + nameKey(key, id)]));
    const rows = [];
    for (let i = 0; i < values.length; i += 2) {
      const p = decode(values[i]);
      if (p?.key === key) rows.push(withName(p, values[i + 1]));
    }
    return rows;
  }
  close() {
    clearInterval(this.timer);
    this.redis?.disconnect();
  }
}
