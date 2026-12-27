// S3 协议同步、云端快照备份、加密备份与新版管理页（Nord Frost UI）综合验证
// 用法：npm run s3

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  buildS3Url,
  s3OriginPattern,
  signS3Request,
  parseListObjectsV2Xml,
  parseS3ErrorXml,
} from "../src/lib/s3.js";
import {
  DecryptionError,
  encryptJson,
  decryptJson,
  isEncryptedBackup,
  buildExportEnvelope,
} from "../src/lib/crypto.js";
import {
  reconcilePayload,
  mergePayloads,
  payloadToSettings,
  payloadView,
} from "../src/lib/sync.js";
import { chromeExecutable } from "./chrome.mjs";
import { CDP, sleep, fetchJson, evaluate } from "./cdp.mjs";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? "  → " + detail : ""}`);
  }
};
const section = (t) => console.log(`\n== ${t} ==`);
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------- 1
section("1. 纯逻辑：S3 URL 构造、AWS SigV4 签名与 XML 解析");

const pathUrl = buildS3Url({
  endpoint: "https://r2.example.invalid/",
  bucket: "my-bucket",
  key: "brf/settings.json",
  pathStyle: true,
});
check("Path-Style URL 正确", pathUrl.url === "https://r2.example.invalid/my-bucket/brf/settings.json", pathUrl.url);
check("Path-Style originPattern 正确", s3OriginPattern({ endpoint: "https://r2.example.invalid", bucket: "my-bucket", pathStyle: true }) === "https://r2.example.invalid/*");

const vhUrl = buildS3Url({
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  bucket: "my-oss",
  key: "brf/settings.json",
  pathStyle: false,
});
check("Virtual-Hosted-Style URL 正确", vhUrl.url === "https://my-oss.oss-cn-hangzhou.aliyuncs.com/brf/settings.json", vhUrl.url);
check(
  "Virtual-Hosted-Style originPattern 含 bucket 子域",
  s3OriginPattern({ endpoint: "https://oss-cn-hangzhou.aliyuncs.com", bucket: "my-oss", pathStyle: false }) ===
    "https://my-oss.oss-cn-hangzhou.aliyuncs.com/*",
);

const fixedNow = new Date("2026-12-25T10:00:00.000Z");
const sig1 = await signS3Request({
  method: "PUT",
  endpoint: "https://r2.example.invalid",
  region: "auto",
  bucket: "my-bucket",
  accessKeyId: "TEST_AK",
  secretAccessKey: "TEST_SK",
  key: "brf/settings.json",
  headers: { "Content-Type": "application/json" },
  body: '{"ok":true}',
  now: fixedNow,
});
const sig2 = await signS3Request({
  method: "PUT",
  endpoint: "https://r2.example.invalid",
  region: "auto",
  bucket: "my-bucket",
  accessKeyId: "TEST_AK",
  secretAccessKey: "TEST_SK",
  key: "brf/settings.json",
  headers: { "Content-Type": "application/json" },
  body: '{"ok":true}',
  now: fixedNow,
});
check("SigV4 Authorization 头格式合规", sig1.headers.Authorization.startsWith("AWS4-HMAC-SHA256 Credential=TEST_AK/20261225/auto/s3/aws4_request,"), sig1.headers.Authorization);
check("SigV4 签名确定性一致", sig1.headers.Authorization === sig2.headers.Authorization);
check("SigV4 返回头不含禁止的 host 头", !("host" in sig1.headers) && !("Host" in sig1.headers));
check("SigV4 包含 x-amz-content-sha256 与 x-amz-date", /^[0-9a-f]{64}$/.test(sig1.headers["x-amz-content-sha256"]) && sig1.headers["x-amz-date"] === "20261225T100000Z");

const listXml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <Contents>
    <Key>brf/backup/manual-20261225100000.json</Key>
    <LastModified>2026-12-25T10:00:00.000Z</LastModified>
    <ETag>"abc123"</ETag>
    <Size>2048</Size>
  </Contents>
  <Contents>
    <Key>brf/backup/settings-20261225090000.json</Key>
    <LastModified>2026-12-25T09:00:00.000Z</LastModified>
    <ETag>"def456"</ETag>
    <Size>1024</Size>
  </Contents>
</ListBucketResult>`;
const parsedList = parseListObjectsV2Xml(listXml);
check("ListObjectsV2 XML 解析出 2 个对象", parsedList.length === 2 && parsedList[0].size === 2048 && parsedList[0].etag === "abc123", JSON.stringify(parsedList));

const errXml = `<Error><Code>SignatureDoesNotMatch</Code><Message>bad sig &amp; key</Message></Error>`;
const parsedErr = parseS3ErrorXml(errXml);
check("S3 Error XML 解析正确", parsedErr?.code === "SignatureDoesNotMatch" && parsedErr?.message === "bad sig & key", JSON.stringify(parsedErr));

// ---------------------------------------------------------------------- 2
section("2. 纯逻辑：PBKDF2 + AES-256-GCM 加密导出与校验");

const sampleData = { app: "bili-recommend-filter", msg: "中文加密测试", num: 42 };
const env = await encryptJson(sampleData, "correct-horse-123");
check("isEncryptedBackup 识别加密信封", isEncryptedBackup(env) === true && isEncryptedBackup(sampleData) === false);
check("加密后密文不包含明文内容", !JSON.stringify(env).includes("中文加密测试"));
const dec = await decryptJson(env, "correct-horse-123");
check("正确密码解密往返一致", dec.msg === "中文加密测试" && dec.num === 42, JSON.stringify(dec));

let wrongErr = null;
try {
  await decryptJson(env, "wrong-password");
} catch (e) {
  wrongErr = e;
}
check("错误密码抛出 DecryptionError", wrongErr instanceof DecryptionError, String(wrongErr));

const tampered = clone(env);
tampered.ciphertext = tampered.ciphertext.slice(0, -4) + "AAAA";
let tamperErr = null;
try {
  await decryptJson(tampered, "correct-horse-123");
} catch (e) {
  tamperErr = e;
}
check("篡改密文抛出 DecryptionError", tamperErr instanceof DecryptionError, String(tamperErr));

const fakeSettings = {
  version: 1, enabled: true, action: "hide", remoteEnabled: true, maxRemotePerPage: 40, likeRateMinView: 1000,
  quickButtons: true, theme: "dark", logLimit: 200,
  rules: [{ id: "r1", enabled: true, metric: "duration", op: "lt", value: 30, value2: "", note: "", presetId: null }],
  blockedUps: { mids: [], names: [] },
  whitelist: { upMids: [], upNames: [], titleKeywords: [], tagKeywords: [] },
  video: { hidePromo: true, exemptCurrentUp: true },
  home: { enabled: true, remote: false, hide: { bangumi: false, movie: false, manga: false, course: false, live: false, esports: false, ad: false, promo: false } },
  search: { enabled: true, hidePromo: true, remote: false },
};
const fakeAccount = { enabled: true, provider: "s3", s3: { secretAccessKey: "SUPER_SECRET_KEY_XYZ" } };

let mustPwdErr = null;
try {
  await buildExportEnvelope({ settings: fakeSettings, syncAccount: fakeAccount, includeSyncAccount: true, encrypt: false, password: "" });
} catch (e) {
  mustPwdErr = e;
}
check("包含账号信息但无密码时硬拦截并抛错", !!mustPwdErr, String(mustPwdErr));

const encWithCreds = await buildExportEnvelope({
  settings: fakeSettings,
  syncAccount: fakeAccount,
  includeSyncAccount: true,
  encrypt: false, // 即使传 false，包含账号也必须强制加密
  password: "pw-999",
});
check("包含账号时即使 encrypt=false 也强制加密", encWithCreds.encrypted === true && encWithCreds.includesCredentials === true);
check("密文中绝无明文 secretAccessKey", !JSON.stringify(encWithCreds).includes("SUPER_SECRET_KEY_XYZ"));
const restoredCreds = await decryptJson(encWithCreds, "pw-999");
check("解密后完整恢复 settings 与 syncAccount", restoredCreds.settings.theme === "dark" && restoredCreds.syncAccount.s3.secretAccessKey === "SUPER_SECRET_KEY_XYZ");

const plainEnv = await buildExportEnvelope({ settings: fakeSettings, includeSyncAccount: false, encrypt: false });
check("不含账号且不勾加密时输出明文 JSON", plainEnv.encrypted !== true && !!plainEnv.settings);

const optEncEnv = await buildExportEnvelope({ settings: fakeSettings, includeSyncAccount: false, encrypt: true, password: "opt-pw" });
check("不含账号但手动勾选加密时输出加密信封", optEncEnv.encrypted === true && optEncEnv.includesCredentials === false);

// ---------------------------------------------------------------------- 3
section("3. 纯逻辑：syncPrefs 可选同步偏好");

const prefBaseA = { ...clone(fakeSettings), theme: "light", home: { ...clone(fakeSettings.home), enabled: false }, search: { ...clone(fakeSettings.search), hidePromo: false }, action: "remove" };
const prefBaseB = { ...clone(fakeSettings), theme: "dark", home: { ...clone(fakeSettings.home), enabled: true }, search: { ...clone(fakeSettings.search), hidePromo: true }, action: "hide" };
const ppA = reconcilePayload(null, prefBaseA, 1000, { syncPrefs: true });
const ppA2 = reconcilePayload(ppA, prefBaseA, 2000, { syncPrefs: true });
check("syncPrefs=true 往返 reconcile 不产生变化", payloadView(ppA, { syncPrefs: true }) === payloadView(ppA2, { syncPrefs: true }));

const ppB = reconcilePayload(ppA, prefBaseB, 3000, { syncPrefs: true });
const mergedPrefs = mergePayloads(ppA, ppB, 3000);
const appliedOff = payloadToSettings(mergedPrefs, prefBaseA, { syncPrefs: false });
const appliedOn = payloadToSettings(mergedPrefs, prefBaseA, { syncPrefs: true });
check("syncPrefs=false 时不覆盖本地偏好", appliedOff.theme === "light" && appliedOff.home.enabled === false);
check("syncPrefs=true 时按时间戳合并最新偏好", appliedOn.theme === "dark" && appliedOn.home.enabled === true && appliedOn.search.hidePromo === true && appliedOn.action === "hide");

// ---------------------------------------------------------------------- 4
section("4. 真本地 Mock S3 服务器 × dav-sync.js 全链路");

const objects = new Map(); // key -> { body, etag, lastModified }
let etagSeq = 1;
let forceNextConflict = false;
let sawSigV4 = false;

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const server = http.createServer((req, res) => {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("AWS4-HMAC-SHA256")) sawSigV4 = true;
  if (!auth.includes("MOCK_AK/")) {
    res.writeHead(403, { "Content-Type": "application/xml" });
    res.end("<Error><Code>InvalidAccessKeyId</Code><Message>bad ak</Message></Error>");
    return;
  }

  const u = new URL(req.url, "http://127.0.0.1");
  const fullPath = decodeURIComponent(u.pathname).replace(/^\/+/, "");
  const slashIdx = fullPath.indexOf("/");
  const key = slashIdx === -1 ? "" : fullPath.slice(slashIdx + 1);

  if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
    const prefix = u.searchParams.get("prefix") || "";
    const entries = [...objects.entries()].filter(([k]) => k.startsWith(prefix));
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>` +
      entries
        .map(
          ([k, v]) =>
            `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${v.lastModified}</LastModified><ETag>"${v.etag}"</ETag><Size>${Buffer.byteLength(v.body)}</Size></Contents>`,
        )
        .join("") +
      `</ListBucketResult>`;
    res.writeHead(200, { "Content-Type": "application/xml" });
    res.end(xml);
    return;
  }

  if (req.method === "GET") {
    const obj = objects.get(key);
    if (!obj) {
      res.writeHead(404, { "Content-Type": "application/xml" });
      res.end("<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", ETag: `"${obj.etag}"` });
    res.end(obj.body);
    return;
  }

  if (req.method === "PUT") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (forceNextConflict && key.endsWith("settings.json")) {
        forceNextConflict = false;
        res.writeHead(412, { "Content-Type": "application/xml" });
        res.end("<Error><Code>PreconditionFailed</Code><Message>etag mismatch</Message></Error>");
        return;
      }
      const ifMatch = (req.headers["if-match"] || "").replace(/"/g, "");
      const existing = objects.get(key);
      if (ifMatch && existing && existing.etag !== ifMatch) {
        res.writeHead(412, { "Content-Type": "application/xml" });
        res.end("<Error><Code>PreconditionFailed</Code><Message>etag mismatch</Message></Error>");
        return;
      }
      const etag = `etag${etagSeq++}`;
      objects.set(key, { body, etag, lastModified: new Date().toISOString() });
      res.writeHead(200, { ETag: `"${etag}"` });
      res.end("");
    });
    return;
  }

  if (req.method === "DELETE") {
    objects.delete(key);
    res.writeHead(204);
    res.end("");
    return;
  }

  res.writeHead(405);
  res.end();
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const endpoint = `http://127.0.0.1:${port}`;

// 注入最小 chrome.storage 替身
const store = new Map();
globalThis.chrome = {
  storage: {
    local: {
      async get(key) {
        if (typeof key === "string") return store.has(key) ? { [key]: store.get(key) } : {};
        const out = {};
        for (const k of key || []) if (store.has(k)) out[k] = store.get(k);
        return out;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) store.set(k, v);
      },
    },
  },
  permissions: { async contains() { return true; }, async request() { return true; } },
  alarms: { onAlarm: { addListener() {} }, create() {}, clear() {} },
};

const { normalizeSettings } = await import("../src/lib/defaults.js");
const davSync = await import("../src/background/dav-sync.js");

const s3Cfg = {
  endpoint,
  region: "auto",
  bucket: "test-bucket",
  prefix: "brf-s3-test",
  accessKeyId: "MOCK_AK",
  secretAccessKey: "MOCK_SK_SUPER_SECRET",
  pathStyle: true,
};

const makeMachine = () => {
  const bag = new Map();
  bag.set("brf_sync", {
    enabled: true,
    provider: "s3",
    syncPrefs: true,
    url: "",
    user: "",
    pass: "",
    dir: "bili-recommend-filter",
    s3: { ...s3Cfg },
    payload: null,
    lastOkAt: 0,
    lastRev: 0,
    lastError: "",
  });
  return bag;
};
const useMachine = (bag) => {
  store.clear();
  for (const [k, v] of bag) store.set(k, v);
};
const saveMachine = (bag) => {
  bag.clear();
  for (const [k, v] of store) bag.set(k, v);
};

try {
  const mA = makeMachine();
  const mB = makeMachine();

  useMachine(mA);
  const testRes = await davSync.testConnection();
  check("S3 testConnection 成功", testRes.ok === true && sawSigV4 === true, JSON.stringify(testRes));

  await chrome.storage.local.set({
    brf_settings: normalizeSettings({
      theme: "dark",
      rules: [{ id: "s3_rA", enabled: true, metric: "duration", op: "lt", value: 30, value2: "", note: "A" }],
      blockedUps: { mids: ["111"], names: ["UP-A"] },
    }),
  });
  const syncA = await davSync.syncNow({ reason: "mA" });
  saveMachine(mA);
  check("机器 A 首次推送 S3 成功", syncA.ok === true && syncA.pushed === true, JSON.stringify(syncA));

  useMachine(mB);
  await chrome.storage.local.set({
    brf_settings: normalizeSettings({
      theme: "light",
      rules: [{ id: "s3_rB", enabled: true, metric: "view", op: "lt", value: 500, value2: "", note: "B" }],
      blockedUps: { mids: ["222"], names: ["UP-B"] },
    }),
  });
  const syncB = await davSync.syncNow({ reason: "mB" });
  const bSettings = (await chrome.storage.local.get("brf_settings")).brf_settings;
  saveMachine(mB);
  check(
    "机器 B 与 S3 合并后同时拥有 A/B 规则与黑名单",
    syncB.ok === true &&
      bSettings.rules.some((r) => r.id === "s3_rA") &&
      bSettings.rules.some((r) => r.id === "s3_rB") &&
      bSettings.blockedUps.mids.includes("111") &&
      bSettings.blockedUps.mids.includes("222"),
    JSON.stringify({ rules: bSettings.rules.map((r) => r.id), mids: bSettings.blockedUps.mids }),
  );

  // 模拟 412 并发冲突自动重试
  useMachine(mA);
  const curA = (await chrome.storage.local.get("brf_settings")).brf_settings;
  curA.rules.push({ id: "s3_rConflict", enabled: true, metric: "duration", op: "gt", value: 3600, value2: "", note: "" });
  await chrome.storage.local.set({ brf_settings: curA });
  forceNextConflict = true;
  const syncRetry = await davSync.syncNow({ reason: "retry-test" });
  saveMachine(mA);
  check("S3 遇到 412 冲突能自动重读重试并成功", syncRetry.ok === true && syncRetry.pushed === true, JSON.stringify(syncRetry));

  // 云端快照备份 / 列表 / 恢复 / 删除
  const bk = await davSync.createCloudBackup();
  check("S3 创建手动云端快照成功", bk.ok === true && /^manual-\d+\.json$/.test(bk.name), JSON.stringify(bk));
  const rawSnap = objects.get(`brf-s3-test/backup/${bk.name}`)?.body || "";
  check("云端快照绝不含 S3 密钥", !rawSnap.includes("MOCK_SK_SUPER_SECRET") && !rawSnap.includes("MOCK_AK"));

  const list = await davSync.listCloudBackups();
  check("S3 列出云端快照包含手动与自动留档", list.ok === true && list.backups.some((x) => x.kind === "manual") && list.backups.some((x) => x.kind === "auto"), JSON.stringify(list));

  // 篡改本地设置后从快照回滚
  await chrome.storage.local.set({ brf_settings: normalizeSettings({ rules: [], theme: "light" }) });
  const resSnap = await davSync.restoreCloudBackup(bk.name);
  const afterRestore = (await chrome.storage.local.get("brf_settings")).brf_settings;
  check(
    "从 S3 云端快照恢复完整配置",
    resSnap.ok === true && afterRestore.rules.some((r) => r.id === "s3_rConflict"),
    JSON.stringify({ resSnap, rules: afterRestore.rules.map((r) => r.id) }),
  );

  const delSnap = await davSync.deleteCloudBackup(bk.name);
  const listAfter = await davSync.listCloudBackups();
  check("删除 S3 云端快照成功", delSnap.ok === true && !listAfter.backups.some((x) => x.name === bk.name));
} finally {
  server.close();
}

// ---------------------------------------------------------------------- 5
section("5. 真浏览器：新版管理页布局（Nord Frost UI）、主题切换与 S3 表单");

const EXT = path.resolve(import.meta.dirname, "..");
const PORT = 9479;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "brf-ui-"));
const proc = spawn(
  chromeExecutable(),
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--enable-unsafe-extension-debugging",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    "--window-size=1440,960",
    "about:blank",
  ],
  { stdio: "ignore" },
);

let cdp = null;
try {
  await sleep(1500);
  cdp = await new CDP((await fetchJson(`http://127.0.0.1:${PORT}/json/version`)).webSocketDebuggerUrl).connect();
  const { id: extId } = await cdp.send("Extensions.loadUnpacked", { path: EXT });
  await sleep(800);
  const t = await cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/src/options/options.html` });
  const a = await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  const sid = a.sessionId;
  await cdp.send("Page.enable", {}, sid);
  await cdp.send("Runtime.enable", {}, sid);
  await sleep(1800);

  const navInfo = await evaluate(
    cdp,
    sid,
    `(() => ({
      tabs: [...document.querySelectorAll('#tabs .tab')].map(b => b.dataset.tab),
      subTabs: [...document.querySelectorAll('#ruleSubTabs .seg-btn')].map(b => b.dataset.sub),
      hasPages: !!document.querySelector('#videoExemptUp') && !!document.querySelector('#homeEnabled') && !!document.querySelector('#searchEnabled'),
      hasPwdModal: !!document.querySelector('#pwdModal'),
    }))()`,
  );
  check("左侧导航栏为 6 个分组核心项", JSON.stringify(navInfo.tabs) === JSON.stringify(["rules", "lists", "pages", "sync", "advanced", "log"]), JSON.stringify(navInfo.tabs));
  check("过滤策略整合规则表/关键词/预设三子视图", JSON.stringify(navInfo.subTabs) === JSON.stringify(["rules", "keywords", "presets"]));
  check("生效页面聚合并保留三类页面控件与密码弹窗", navInfo.hasPages && navInfo.hasPwdModal);

  // 主题切换
  await evaluate(cdp, sid, `document.querySelector('[data-theme-opt="dark"]').click()`);
  await sleep(200);
  const darkAttr = await evaluate(cdp, sid, `document.documentElement.dataset.theme`);
  check("切换深色主题生效（data-theme=dark）", darkAttr === "dark", String(darkAttr));
  await evaluate(cdp, sid, `document.querySelector('[data-theme-opt="light"]').click()`);
  await sleep(200);
  const lightAttr = await evaluate(cdp, sid, `document.documentElement.dataset.theme`);
  check("切换浅色主题生效（data-theme=light）", lightAttr === "light", String(lightAttr));

  // 协议切换互不清空
  await evaluate(cdp, sid, `document.querySelector('[data-tab="sync"]').click()`);
  await sleep(150);
  await evaluate(cdp, sid, `document.querySelector('#syncUrl').value = 'https://dav.test.invalid/'; document.querySelector('#syncProviderS3').click();`);
  await sleep(150);
  const s3Visible = await evaluate(
    cdp,
    sid,
    `({ s3Hidden: document.querySelector('#syncFieldsS3').hidden, davHidden: document.querySelector('#syncFieldsWebdav').hidden })`,
  );
  check("切到 S3 显示 S3 表单并隐藏 WebDAV 表单", s3Visible.s3Hidden === false && s3Visible.davHidden === true, JSON.stringify(s3Visible));
  await evaluate(cdp, sid, `document.querySelector('#s3Endpoint').value = 'https://r2.test.invalid'; document.querySelector('#syncProviderWebdav').click();`);
  await sleep(150);
  const kept = await evaluate(
    cdp,
    sid,
    `({ url: document.querySelector('#syncUrl').value, ep: document.querySelector('#s3Endpoint').value })`,
  );
  check("切换协议时 WebDAV 与 S3 各自保留输入", kept.url === "https://dav.test.invalid/" && kept.ep === "https://r2.test.invalid", JSON.stringify(kept));

  // SYNC_SAVE S3 凭据不泄露进 brf_settings
  const savedCheck = await evaluate(
    cdp,
    sid,
    `(async () => {
      await chrome.runtime.sendMessage({
        type: 'SYNC_SAVE', enabled: true, provider: 's3', syncPrefs: true,
        s3: { endpoint: 'https://r2.test.invalid', region: 'auto', bucket: 'bkt', prefix: 'p', accessKeyId: 'AK1', secretAccessKey: 'S3_ONLY_SECRET_999', pathStyle: true },
      });
      const st = await chrome.storage.local.get(['brf_sync', 'brf_settings']);
      return {
        provider: st.brf_sync?.provider,
        syncPrefs: st.brf_sync?.syncPrefs,
        hasSecretInSync: st.brf_sync?.s3?.secretAccessKey === 'S3_ONLY_SECRET_999',
        leaked: JSON.stringify(st.brf_settings || {}).includes('S3_ONLY_SECRET_999'),
      };
    })()`,
  );
  check("S3 凭据仅存 brf_sync 且绝不泄露进 brf_settings", savedCheck.provider === "s3" && savedCheck.syncPrefs === true && savedCheck.hasSecretInSync && !savedCheck.leaked, JSON.stringify(savedCheck));
} catch (e) {
  check("浏览器验证无异常", false, String(e?.message || e));
} finally {
  try { cdp?.close(); } catch {}
  try { proc.kill("SIGKILL"); } catch {}
  setTimeout(() => {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }, 300);
}

console.log(`\n${fail === 0 ? "全部通过" : `${fail} 项失败`}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
