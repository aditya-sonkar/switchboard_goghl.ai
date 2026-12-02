import { Redis } from 'ioredis';
import { config } from './config.js';

let redis: Redis | undefined;
let subRedis: Redis | undefined;

export function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
  }
  return redis;
}

export function getSubRedis(): Redis {
  if (!subRedis) {
    subRedis = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
  }
  return subRedis;
}

export async function closeRedis(): Promise<void> {
  if (redis) {
    await redis.quit().catch(() => redis?.disconnect());
    redis = undefined;
  }
  if (subRedis) {
    await subRedis.quit().catch(() => subRedis?.disconnect());
    subRedis = undefined;
  }
}

const TOKEN_BUCKET_LUA = `
local cooldownKey = KEYS[1]
local bucketKey = KEYS[2]
local nowMs = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local refillPerMs = tonumber(ARGV[3])

local cooldownUntil = tonumber(redis.call('GET', cooldownKey) or '0')
if cooldownUntil > nowMs then
  return {0, cooldownUntil - nowMs}
end

local data = redis.call('HMGET', bucketKey, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if not tokens or not ts then
  tokens = capacity
  ts = nowMs
else
  local elapsed = math.max(0, nowMs - ts)
  tokens = math.min(capacity, tokens + elapsed * refillPerMs)
  ts = nowMs
end

if tokens < 1 then
  local waitMs = math.ceil((1 - tokens) / refillPerMs)
  redis.call('HMSET', bucketKey, 'tokens', tokens, 'ts', ts)
  redis.call('PEXPIRE', bucketKey, 60000)
  return {0, waitMs}
end

tokens = tokens - 1
redis.call('HMSET', bucketKey, 'tokens', tokens, 'ts', ts)
redis.call('PEXPIRE', bucketKey, 60000)
return {1, 0}
`;

export async function tryAcquireSendSlot(workspace: string): Promise<{ allowed: boolean; waitMs: number }> {
  const r = getRedis();
  const nowMs = Date.now();
  const cooldownKey = `pigeon:cooldown:${workspace}`;
  const bucketKey = `pigeon:bucket:${workspace}`;
  // Pigeon allows bucket=8, refill=4/sec. Use slightly conservative 7 and 3.8/sec
  // so distributed clocks/jitter do not trip 429 unnecessarily.
  const res = (await r.eval(
    TOKEN_BUCKET_LUA,
    2,
    cooldownKey,
    bucketKey,
    String(nowMs),
    '7',
    String(3.8 / 1000)
  )) as [number, number];
  return { allowed: res[0] === 1, waitMs: Math.max(0, Number(res[1] || 0)) };
}

export async function setWorkspaceCooldown(workspace: string, durationMs: number): Promise<void> {
  const r = getRedis();
  const key = `pigeon:cooldown:${workspace}`;
  const targetUntil = Date.now() + durationMs;
  const existing = Number((await r.get(key)) || '0');
  if (targetUntil > existing) {
    await r.set(key, String(targetUntil), 'PX', Math.max(1000, durationMs + 5000));
  }
}

export async function clearWorkspaceRateState(): Promise<void> {
  const r = getRedis();
  const keys = await r.keys('pigeon:*');
  if (keys.length > 0) {
    await r.del(...keys);
  }
}
