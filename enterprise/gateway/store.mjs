import Redis from 'ioredis';

export const LEASE = 45, HISTORY = 86400;
const encode = JSON.stringify;
const decode = value => value == null ? null : JSON.parse(value);

export class Store {
  constructor(url, namespace = 'my-cc') {
    this.prefix = namespace + ':';
    if (url) {
      this.redis = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 3500 });
      this.redis.on('error', () => {}); // Operations reject. Never fall back to local state.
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
        if not record or cjson.decode(record).key ~= ARGV[1] then return 0 end
        redis.call('HSET',KEYS[2],ARGV[2],ARGV[3])
        redis.call('EXPIRE',KEYS[2],ARGV[4])
        return 1`, 2, this.prefix + 'process:' + grant.scope, this.prefix + k, grant.key, hash, encode(grant), HISTORY);
    }
    if (this.local('process:' + grant.scope)?.key !== grant.key) return false;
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
  async revision(number, digest) {
    if (!this.redis) return true;
    return !!await this.redis.eval(`
      local rev = tonumber(redis.call('HGET',KEYS[1],'revision') or '-1')
      if tonumber(ARGV[1]) > rev then
        redis.call('HSET',KEYS[1],'revision',ARGV[1],'digest',ARGV[2])
        return 1
      end
      if tonumber(ARGV[1]) == rev and redis.call('HGET',KEYS[1],'digest') == ARGV[2] then return 1 end
      return 0`, 1, this.prefix + 'credentials', number, digest);
  }
  // A superseded connection must never update or remove its replacement.
  // Update the process and its lookup indexes under the same generation check.
  async process(record, { expect = '', remove = false } = {}) {
    const k = 'process:' + record.id;
    const sessionsKey = 'scan-sessions:' + record.id;
    const scanKey = record.scanHash && 'scan:' + record.scanHash;
    const scanGrant = { owner: record.owner, key: record.key, scope: record.id };
    const scanTtl = remove ? 0 : Math.max(0, record.lease - Date.now());
    if (!this.redis) {
      const old = this.local(k);
      if (expect && old?.generation !== expect) return false;
      if (remove) this.entries.delete(k);
      else this.entries.set(k, { value: { ...record }, until: Date.now() + HISTORY * 1000 });
      if (remove || (old && old.key !== record.key)) this.entries.delete(sessionsKey);
      else if (this.local(sessionsKey)) this.entries.get(sessionsKey).until = Date.now() + HISTORY * 1000;
      if (scanKey) {
        if (scanTtl) this.entries.set(scanKey, { value: scanGrant, until: record.lease });
        else this.entries.delete(scanKey);
      }
      return true;
    }
    const keys = [this.prefix + k, this.prefix + 'owner:' + record.owner, this.prefix + sessionsKey];
    if (scanKey) keys.push(this.prefix + scanKey);
    return !!await this.redis.eval(`
      local raw = redis.call('GET',KEYS[1])
      local old = raw and cjson.decode(raw)
      if ARGV[1] ~= '' and (not old or old.generation ~= ARGV[1]) then return 0 end
      if ARGV[2] == '1' then
        redis.call('DEL',KEYS[1],KEYS[3])
        redis.call('ZREM',KEYS[2],ARGV[3])
      else
        redis.call('SET',KEYS[1],ARGV[4],'EX',ARGV[5])
        redis.call('ZADD',KEYS[2],ARGV[6],ARGV[3])
        redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',ARGV[7])
        redis.call('EXPIRE',KEYS[2],ARGV[5])
        if old and old.key ~= ARGV[10] then redis.call('DEL',KEYS[3])
        else redis.call('EXPIRE',KEYS[3],ARGV[5]) end
      end
      if KEYS[4] then
        if ARGV[8] == '0' then redis.call('DEL',KEYS[4])
        else redis.call('SET',KEYS[4],ARGV[9],'PX',ARGV[8]) end
      end
      return 1`, keys.length, ...keys, expect, remove ? 1 : 0, record.id, encode(record),
    HISTORY, Date.now() + HISTORY * 1000, Date.now(), scanTtl, encode(scanGrant), record.key);
  }
  async list(owner) {
    if (!this.redis) {
      return Array.from(this.entries.keys()).filter(k => k.startsWith('process:'))
        .map(k => this.local(k)).filter(p => p && p.owner === owner);
    }
    const ids = await this.redis.zrangebyscore(this.prefix + 'owner:' + owner, Date.now(), '+inf');
    if (!ids.length) return [];
    return (await this.redis.mget(ids.map(id => this.prefix + 'process:' + id))).map(decode).filter(p => p && p.owner === owner);
  }
  close() {
    clearInterval(this.timer);
    this.redis?.disconnect();
  }
}
