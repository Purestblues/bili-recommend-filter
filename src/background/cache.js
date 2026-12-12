import { CACHE_KEY } from "../lib/defaults.js";

const policies = {
  tags: { ttl: 7 * 86400000, limit: 800 },
  up: { ttl: 3600000, limit: 800 },
  related: { ttl: 600000, limit: 16 },
};
const storageKey = (kind) => `${CACHE_KEY}_${kind}`;
const loads = new Map();
const dirty = new Map();
let migration = null;
let flushTimer = null;

function prune(kind, bucket) {
  const { ttl, limit } = policies[kind];
  const cutoff = Date.now() - ttl;
  const keys = Object.keys(bucket);
  const valid = [];
  for (const key of keys) {
    const time = bucket[key]?.t;
    if (Number.isFinite(time) && time > cutoff) valid.push(key);
    else delete bucket[key];
  }
  if (valid.length > limit) {
    valid.sort((first, second) => bucket[second].t - bucket[first].t);
    for (const key of valid.slice(limit)) delete bucket[key];
  }
  return keys.length !== valid.length || valid.length > limit;
}

async function migrateLegacy() {
  const legacy = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
  if (!legacy) return {};
  const changes = { [CACHE_KEY]: null };
  for (const kind of Object.keys(policies)) {
    const bucket = legacy[kind] || {};
    prune(kind, bucket);
    changes[storageKey(kind)] = bucket;
  }
  await chrome.storage.local.set(changes);
  return changes;
}

async function readBucket(kind) {
  const key = storageKey(kind);
  const bucket = (await chrome.storage.local.get(key))[key];
  if (bucket) {
    if (prune(kind, bucket)) scheduleFlush(kind, bucket);
    return bucket;
  }
  migration ??= migrateLegacy().catch((error) => {
    migration = null;
    throw error;
  });
  return (await migration)[key] || {};
}

function loadBucket(kind) {
  if (!loads.has(kind)) {
    const pending = readBucket(kind).catch((error) => {
      loads.delete(kind);
      throw error;
    });
    loads.set(kind, pending);
  }
  return loads.get(kind);
}

function scheduleFlush(kind, bucket) {
  dirty.set(kind, bucket);
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    const changes = {};
    for (const [name, entries] of dirty) {
      prune(name, entries);
      changes[storageKey(name)] = entries;
    }
    dirty.clear();
    try {
      await chrome.storage.local.set(changes);
    } catch (error) {
      console.warn("[BRF] 缓存写入失败", error);
    }
  }, 3000);
}

export async function cacheGet(kind, key) {
  const bucket = await loadBucket(kind);
  const entry = bucket[key];
  if (!entry) return null;
  if (Date.now() - entry.t >= policies[kind].ttl) {
    delete bucket[key];
    scheduleFlush(kind, bucket);
    return null;
  }
  return entry.v;
}

export async function cacheSet(kind, key, value) {
  const bucket = await loadBucket(kind);
  bucket[key] = { v: value, t: Date.now() };
  scheduleFlush(kind, bucket);
}
