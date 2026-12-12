import assert from "node:assert/strict";

const now = Date.now();
const record = (value, age = 0) => ({ v: value, t: now - age });
const entries = Array.from({ length: 30 }, (_, index) => [`mock${index}`, record({ post24h: index })]);
const storage = {
  brf_cache: {
    up: { ...Object.fromEntries(entries), stale: record({}, 3600001) },
    tags: { example: record(["sample"]), stale: record([], 7 * 86400000 + 1) },
    related: { example: record([{ bvid: "sample" }]), stale: record([], 600001) },
  },
  brf_settings: { enabled: true },
};
const reads = [];
const writes = [];
let failNextRead = false;
let onMessage;
globalThis.chrome = {
  storage: {
    local: {
      async get(key) {
        reads.push(key);
        await new Promise((resolve) => setImmediate(resolve));
        if (failNextRead) {
          failNextRead = false;
          throw new Error("模拟读取失败");
        }
        return { [key]: structuredClone(storage[key]) };
      },
      async set(changes) {
        writes.push(Object.keys(changes));
        Object.assign(storage, structuredClone(changes));
      },
    },
  },
  runtime: {
    onMessage: { addListener(handler) { onMessage = handler; } },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
  },
};
let requests = 0;
globalThis.fetch = async () => {
  requests++;
  return new Response(JSON.stringify({ code: 0, data: [{ tag_name: "fresh" }] }));
};
await import("../src/background/sw.js");
const send = (message) => new Promise((resolve) => onMessage(message, {}, resolve));
const batch = () => Promise.all(entries.map(([mid]) => send({ type: "REMOTE_UP", mid })));

const [results, tags, related] = await Promise.all([
  batch(),
  send({ type: "REMOTE_TAGS", bvid: "example" }),
  send({ type: "GET_RELATED", bvid: "example" }),
]);
assert.equal(reads.filter((key) => key === "brf_cache").length, 1);
assert.ok(results.every((result, index) => result.cached && result.value.post24h === index));
assert.deepEqual(tags.value, ["sample"]);
assert.deepEqual(related.items, [{ bvid: "sample" }]);
assert.equal(requests, 0);
assert.equal(writes.length, 1);
assert.equal(storage.brf_cache, null);
for (const kind of ["up", "tags", "related"]) assert.ok(!storage[`brf_cache_${kind}`].stale);
assert.deepEqual(storage.brf_settings, { enabled: true });
console.log("PASS  三类并发查询只迁移一次，保留有效数据并回收过期数据");

reads.length = 0;
writes.length = 0;
const { cacheGet, cacheSet } = await import("../src/background/cache.js?restart");
const query = () => Promise.all(entries.map(([mid]) => cacheGet("up", mid)));
assert.deepEqual(await query(), entries.map(([, entry]) => entry.v));
await query();
assert.deepEqual(reads, ["brf_cache_up"]);
console.log("PASS  重启后 30 个 UP 查询只读一次 UP 缓存，重复查询不再读取");

failNextRead = true;
await assert.rejects(cacheGet("tags", "example"), /模拟读取失败/);
assert.deepEqual(await cacheGet("tags", "example"), ["sample"]);
assert.deepEqual(reads.slice(1), ["brf_cache_tags", "brf_cache_tags"]);
console.log("PASS  读取失败后可重试");

storage.brf_cache_related = Object.fromEntries(
  Array.from({ length: 40 }, (_, index) => [`video${index}`, record([], index)]),
);
await cacheSet("related", "new", [{ bvid: "new" }]);
await new Promise((resolve) => setTimeout(resolve, 3100));
assert.deepEqual(writes, [["brf_cache_related"]]);
assert.equal(Object.keys(storage.brf_cache_related).length, 16);
assert.ok(storage.brf_cache_related.new && !storage.brf_cache_related.video39);
assert.equal(await cacheGet("related", "video39"), null);
console.log("PASS  仅写回变动的缓存，推荐列表保留最近 16 页");
