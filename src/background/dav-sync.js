// 多端云同步与快照引擎：统一驱动 WebDAV 与 S3 协议。
//
// 分工：
//   src/lib/sync.js   纯逻辑（载荷 / 合并 / 可选偏好 / 重建设置），可在 node 里单测
//   src/lib/s3.js     纯 S3 协议工具（AWS SigV4 签名 / URL 构造 / XML 解析）
//   本文件             网络 + chrome.storage + 云端快照管理 + 触发时机
//
// 硬约束：
// 1) 凭据只存 chrome.storage.local 的 brf_sync，绝不进 brf_settings，也绝不进云端快照
// 2) 每次写远端都是「先读、再合并、再条件写（If-Match）」，冲突（412）自动重读重并
// 3) 推送前自动留档（settings-*.json，最多留 10 份）；手动快照（manual-*.json，最多留 10 份）
// 4) 自动同步只在浏览器启动时跑一次（见 sw.js 的 onStartup），不监听 storage 变化

import { normalizeSettings, readSettings, writeSettings } from "../lib/defaults.js";
import {
  emptyPayload,
  mergePayloads,
  payloadToSettings,
  payloadView,
  reconcilePayload,
} from "../lib/sync.js";
import {
  parseListObjectsV2Xml,
  parseS3ErrorXml,
  s3OriginPattern,
  signS3Request,
} from "../lib/s3.js";

export const SYNC_KEY = "brf_sync";
export const DEFAULT_DIR = "bili-recommend-filter";
const FILE_NAME = "settings.json";
const BACKUP_DIR = "backup";
const BACKUP_KEEP = 10;
const REQUEST_TIMEOUT = 20000;
const RETRY_ALARM = "brf-sync-retry";
const SAFE_BACKUP_NAME_RE = /^(?:settings|manual)-\d{8,}\.json$/;

export const DEFAULT_S3 = {
  endpoint: "",
  region: "auto",
  bucket: "",
  accessKeyId: "",
  secretAccessKey: "",
  prefix: DEFAULT_DIR,
  pathStyle: true,
};

const DEFAULT_CONFIG = {
  enabled: false,
  provider: "webdav", // "webdav" | "s3"
  syncPrefs: false,
  url: "",
  user: "",
  pass: "",
  dir: DEFAULT_DIR,
  s3: { ...DEFAULT_S3 },
  payload: null, // 上次同步后的载荷（合并基线，含时间戳）
  lastOkAt: 0,
  lastAction: "",
  lastError: "",
  lastErrorAt: 0,
  lastRev: 0,
  retries: 0,
};

// ------------------------------------------------------------------ 配置

export async function readSyncConfig() {
  const got = await chrome.storage.local.get(SYNC_KEY);
  const raw = got?.[SYNC_KEY] || {};
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    provider: raw.provider === "s3" ? "s3" : "webdav",
    syncPrefs: raw.syncPrefs === true,
    s3: { ...DEFAULT_S3, ...(raw.s3 && typeof raw.s3 === "object" ? raw.s3 : {}) },
  };
}

async function writeSyncConfig(patch) {
  const cur = await readSyncConfig();
  const next = {
    ...cur,
    ...patch,
    s3: patch.s3 ? { ...cur.s3, ...patch.s3 } : cur.s3,
  };
  await chrome.storage.local.set({ [SYNC_KEY]: next });
  return next;
}

/** 设置页要看到的配置（去掉合并基线那种大对象） */
export function publicConfig(cfg) {
  return {
    enabled: cfg.enabled === true,
    provider: cfg.provider === "s3" ? "s3" : "webdav",
    syncPrefs: cfg.syncPrefs === true,
    url: cfg.url || "",
    user: cfg.user || "",
    pass: cfg.pass || "",
    dir: cfg.dir || DEFAULT_DIR,
    s3: { ...DEFAULT_S3, ...(cfg.s3 || {}) },
    hasBaseline: !!cfg.payload,
    lastOkAt: cfg.lastOkAt || 0,
    lastAction: cfg.lastAction || "",
    lastError: cfg.lastError || "",
    lastErrorAt: cfg.lastErrorAt || 0,
    lastRev: cfg.lastRev || 0,
  };
}

/** 仅用于加密导出包的账号配置（不含合并基线与运行状态） */
export function exportableSyncAccount(cfg) {
  return {
    enabled: cfg.enabled === true,
    provider: cfg.provider === "s3" ? "s3" : "webdav",
    syncPrefs: cfg.syncPrefs === true,
    url: cfg.url || "",
    user: cfg.user || "",
    pass: cfg.pass || "",
    dir: cfg.dir || DEFAULT_DIR,
    s3: { ...DEFAULT_S3, ...(cfg.s3 || {}) },
  };
}

let running = null;

export class SyncError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "SyncError";
    this.status = status || 0;
  }
}

// ------------------------------------------------------------------ 通用工具

function utf8b64(s) {
  const bytes = new TextEncoder().encode(String(s));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function normalizeBase(url) {
  const u = String(url || "").trim();
  if (!u) return "";
  return u.endsWith("/") ? u : `${u}/`;
}

function cleanDir(dir) {
  return String(dir || DEFAULT_DIR)
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean)
    .join("/");
}

function formatStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function originPattern(url) {
  try {
    const u = new URL(normalizeBase(url));
    return `${u.protocol}//${u.host}/*`;
  } catch {
    return "";
  }
}

export function activeOriginPattern(cfg) {
  if (cfg?.provider === "s3") return s3OriginPattern(cfg.s3);
  return originPattern(cfg?.url);
}

export async function hasPermission(pattern) {
  const p = pattern && pattern.includes("://") ? pattern : originPattern(pattern);
  if (!p) return false;
  try {
    return await chrome.permissions.contains({ origins: [p] });
  } catch {
    return false;
  }
}

function parsePayloadText(text, etag) {
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== "object" || !payload.rules) {
    return { payload: emptyPayload(), etag, exists: true, text, broken: true };
  }
  return { payload, etag, exists: true, text };
}

function backupKindOf(name) {
  return String(name || "").startsWith("manual-") ? "manual" : "auto";
}

// -------------------------------------------------------------- WebDAV 适配器

function createWebDavTransport(cfg) {
  const authHeader = `Basic ${utf8b64(`${cfg.user}:${cfg.pass}`)}`;
  const fileUrl = () => {
    const base = normalizeBase(cfg.url);
    const dir = cleanDir(cfg.dir).split("/").filter(Boolean).map(encodeURIComponent).join("/");
    return `${base}${dir}/${FILE_NAME}`;
  };
  const dirUrl = (extra = "") => {
    const full = fileUrl();
    const dirPart = full.slice(0, full.lastIndexOf("/") + 1);
    return extra ? `${dirPart}${extra}` : dirPart;
  };

  async function dav(method, url, { body, headers = {} } = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT);
    try {
      const res = await fetch(url, {
        method,
        headers: { Authorization: authHeader, ...headers },
        body,
        signal: ctl.signal,
        credentials: "omit",
        cache: "no-store",
        redirect: "follow",
      });
      let text = "";
      if (method !== "HEAD") {
        try {
          text = await res.text();
        } catch {
          text = "";
        }
      }
      return { status: res.status, etag: res.headers.get("etag") || "", text };
    } finally {
      clearTimeout(timer);
    }
  }

  async function ensureDir(url) {
    const res = await dav("MKCOL", url);
    return [201, 204, 405, 301, 200, 409].includes(res.status);
  }

  async function listBackups() {
    const listUrl = dirUrl(`${BACKUP_DIR}/`);
    const res = await dav("PROPFIND", listUrl, { headers: { Depth: "1" } });
    if (res.status === 404 || res.status === 409 || res.status === 403) return [];
    if (res.status === 401) throw new SyncError("认证失败（账号或应用密码不对）", 401);
    if (res.status >= 400) throw new SyncError(`读取快照列表失败 HTTP ${res.status}`, res.status);

    const blocks = [...res.text.matchAll(/<(?:[a-z0-9_-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?response>/gi)];
    const items = [];
    for (const m of blocks) {
      const block = m[1];
      const hrefMatch = block.match(/<(?:[a-z0-9_-]+:)?href>([^<]+)<\/(?:[a-z0-9_-]+:)?href>/i);
      if (!hrefMatch) continue;
      const decoded = decodeURIComponent(hrefMatch[1]);
      const name = decoded.split("/").filter(Boolean).pop() || "";
      if (!SAFE_BACKUP_NAME_RE.test(name)) continue;
      const modMatch = block.match(/<(?:[a-z0-9_-]+:)?getlastmodified>([^<]+)<\/(?:[a-z0-9_-]+:)?getlastmodified>/i);
      const lenMatch = block.match(/<(?:[a-z0-9_-]+:)?getcontentlength>([^<]+)<\/(?:[a-z0-9_-]+:)?getcontentlength>/i);
      items.push({
        name,
        kind: backupKindOf(name),
        size: lenMatch ? Number(lenMatch[1]) || 0 : 0,
        lastModified: modMatch ? modMatch[1].trim() : "",
      });
    }
    return items.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  }

  async function pruneBackups(kind) {
    try {
      const all = await listBackups();
      const same = all.filter((x) => x.kind === kind); // 已按时间降序
      for (const old of same.slice(BACKUP_KEEP)) {
        try {
          await dav("DELETE", dirUrl(`${BACKUP_DIR}/${old.name}`));
        } catch {
          /* 清理失败不影响主流程 */
        }
      }
    } catch {
      /* 列表读取失败不影响主流程 */
    }
  }

  return {
    provider: "webdav",
    originPattern: () => originPattern(cfg.url),
    validate: () => {
      if (!cfg.url || !cfg.user || !cfg.pass) return "还没填完服务器 / 账号 / 密码";
      return "";
    },
    ensureReady: () => ensureDir(dirUrl()),
    async readRemote() {
      const res = await dav("GET", fileUrl(), { headers: { Accept: "application/json" } });
      if (res.status === 404 || res.status === 403 || res.status === 409) {
        return { payload: emptyPayload(), etag: "", exists: false, text: "" };
      }
      if (res.status === 401) throw new SyncError("认证失败（账号或应用密码不对）", 401);
      if (res.status >= 400) throw new SyncError(`读取失败 HTTP ${res.status}`, res.status);
      return parsePayloadText(res.text, res.etag);
    },
    async writeRemote(payload, etag, { createOnly = false } = {}) {
      const url = fileUrl();
      const headers = { "Content-Type": "application/json; charset=utf-8" };
      if (etag) headers["If-Match"] = etag;
      else if (createOnly) headers["If-None-Match"] = "*";
      const body = JSON.stringify(payload, null, 2);
      const res = await dav("PUT", url, { body, headers });
      if (res.status === 401) throw new SyncError("认证失败（账号或应用密码不对）", 401);
      if (res.status === 412) return { ok: false, conflict: true };
      if (res.status === 409) {
        await ensureDir(dirUrl());
        const retry = await dav("PUT", url, { body, headers });
        if (retry.status === 412) return { ok: false, conflict: true };
        if (retry.status >= 400) throw new SyncError(`写入失败 HTTP ${retry.status}`, retry.status);
        return { ok: true };
      }
      if (res.status >= 400) throw new SyncError(`写入失败 HTTP ${res.status}`, res.status);
      return { ok: true };
    },
    async writeBackup(name, text) {
      const listUrl = dirUrl(`${BACKUP_DIR}/`);
      await ensureDir(listUrl);
      const res = await dav("PUT", `${listUrl}${name}`, {
        body: text,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
      if (res.status === 401) throw new SyncError("认证失败（账号或应用密码不对）", 401);
      if (res.status >= 400) throw new SyncError(`写入快照失败 HTTP ${res.status}`, res.status);
      await pruneBackups(backupKindOf(name));
    },
    listBackups,
    async readBackup(name) {
      const res = await dav("GET", dirUrl(`${BACKUP_DIR}/${name}`), { headers: { Accept: "application/json" } });
      if (res.status === 401) throw new SyncError("认证失败（账号或应用密码不对）", 401);
      if (res.status === 404) throw new SyncError("云端快照不存在", 404);
      if (res.status >= 400) throw new SyncError(`读取快照失败 HTTP ${res.status}`, res.status);
      return res.text;
    },
    async deleteBackup(name) {
      const res = await dav("DELETE", dirUrl(`${BACKUP_DIR}/${name}`));
      if (res.status === 401) throw new SyncError("认证失败（账号或应用密码不对）", 401);
      if (res.status >= 400 && res.status !== 404) throw new SyncError(`删除快照失败 HTTP ${res.status}`, res.status);
    },
    async testConnection() {
      const dir = dirUrl();
      const made = await ensureDir(dir);
      if (!made) return { ok: false, message: "无法创建远端目录，检查账号是否有写权限" };
      const probe = dirUrl(`.brf-probe-${Date.now()}.txt`);
      const put = await dav("PUT", probe, {
        body: "bili-recommend-filter sync probe",
        headers: { "Content-Type": "text/plain" },
      });
      if (put.status >= 400) return { ok: false, message: `写入失败 HTTP ${put.status}` };
      const get = await dav("GET", probe);
      await dav("DELETE", probe);
      if (get.status !== 200) return { ok: false, message: `回读失败 HTTP ${get.status}` };
      const remote = await this.readRemote();
      return {
        ok: true,
        message: remote.exists ? "连接正常，云端已有配置文件" : "连接正常（还没有云端配置，首次同步会创建）",
        remoteExists: remote.exists,
        remoteRev: remote.payload.rev || 0,
      };
    },
  };
}

// ------------------------------------------------------------------ S3 适配器

function createS3Transport(cfg) {
  const s3 = { ...DEFAULT_S3, ...(cfg.s3 || {}) };
  const prefix = cleanDir(s3.prefix || DEFAULT_DIR);
  const mainKey = prefix ? `${prefix}/${FILE_NAME}` : FILE_NAME;
  const backupPrefix = prefix ? `${prefix}/${BACKUP_DIR}/` : `${BACKUP_DIR}/`;

  async function req(method, key, { query = null, headers = {}, body = "" } = {}) {
    const signed = await signS3Request({
      method,
      endpoint: s3.endpoint,
      region: s3.region || "auto",
      bucket: s3.bucket,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      key,
      pathStyle: s3.pathStyle !== false,
      query,
      headers,
      body,
    });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT);
    try {
      const fetchInit = {
        method: String(method).toUpperCase(),
        headers: signed.headers,
        signal: ctl.signal,
        credentials: "omit",
        cache: "no-store",
        redirect: "follow",
      };
      if (fetchInit.method !== "GET" && fetchInit.method !== "HEAD" && body !== "" && body != null) {
        fetchInit.body = body;
      }
      const res = await fetch(signed.url, fetchInit);
      let text = "";
      if (fetchInit.method !== "HEAD") {
        try {
          text = await res.text();
        } catch {
          text = "";
        }
      }
      return {
        status: res.status,
        etag: res.headers.get("etag") || "",
        text,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function s3ErrMessage(prefixMsg, res) {
    const xmlErr = parseS3ErrorXml(res.text);
    if (xmlErr?.code || xmlErr?.message) {
      return `${prefixMsg}：${[xmlErr.code, xmlErr.message].filter(Boolean).join(" - ")}`;
    }
    return `${prefixMsg} HTTP ${res.status}`;
  }

  async function listBackups() {
    const res = await req("GET", "", {
      query: { "list-type": "2", prefix: backupPrefix },
    });
    if (res.status === 401 || res.status === 403) {
      throw new SyncError(s3ErrMessage("S3 认证或权限失败", res), res.status);
    }
    if (res.status === 404) return [];
    if (res.status >= 400) throw new SyncError(s3ErrMessage("读取 S3 快照列表失败", res), res.status);

    const objs = parseListObjectsV2Xml(res.text);
    const items = [];
    for (const obj of objs) {
      const name = obj.key.slice(backupPrefix.length);
      if (!SAFE_BACKUP_NAME_RE.test(name)) continue;
      items.push({
        name,
        kind: backupKindOf(name),
        size: obj.size || 0,
        lastModified: obj.lastModified || "",
      });
    }
    return items.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  }

  async function pruneBackups(kind) {
    try {
      const all = await listBackups();
      const same = all.filter((x) => x.kind === kind);
      for (const old of same.slice(BACKUP_KEEP)) {
        try {
          await req("DELETE", `${backupPrefix}${old.name}`);
        } catch {
          /* 清理失败不影响主流程 */
        }
      }
    } catch {
      /* 列表失败不影响主流程 */
    }
  }

  return {
    provider: "s3",
    originPattern: () => s3OriginPattern(s3),
    validate: () => {
      if (!s3.endpoint || !s3.bucket || !s3.accessKeyId || !s3.secretAccessKey) {
        return "还没填完 S3 Endpoint / Bucket / Access Key / Secret Key";
      }
      return "";
    },
    ensureReady: async () => true,
    async readRemote() {
      const res = await req("GET", mainKey, { headers: { Accept: "application/json" } });
      if (res.status === 404) {
        return { payload: emptyPayload(), etag: "", exists: false, text: "" };
      }
      const xmlErr = parseS3ErrorXml(res.text);
      if (xmlErr?.code === "NoSuchKey") {
        return { payload: emptyPayload(), etag: "", exists: false, text: "" };
      }
      if (res.status === 401 || res.status === 403) {
        throw new SyncError(s3ErrMessage("S3 认证或权限失败", res), res.status);
      }
      if (res.status >= 400) throw new SyncError(s3ErrMessage("读取 S3 失败", res), res.status);
      return parsePayloadText(res.text, res.etag);
    },
    async writeRemote(payload, etag, { createOnly = false } = {}) {
      const body = JSON.stringify(payload, null, 2);
      const headers = { "Content-Type": "application/json; charset=utf-8" };
      if (etag) headers["If-Match"] = etag;
      else if (createOnly) headers["If-None-Match"] = "*";
      let res = await req("PUT", mainKey, { body, headers });
      const xmlErr = parseS3ErrorXml(res.text);
      // 部分兼容 S3 的对象存储未实现条件写入头（返回 501 / NotImplemented）时退化为普通 PUT
      if ((res.status === 501 || xmlErr?.code === "NotImplemented") && (headers["If-Match"] || headers["If-None-Match"])) {
        res = await req("PUT", mainKey, {
          body,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      if (res.status === 401 || res.status === 403) {
        throw new SyncError(s3ErrMessage("S3 认证或权限失败", res), res.status);
      }
      if (res.status === 412) return { ok: false, conflict: true };
      if (res.status >= 400) throw new SyncError(s3ErrMessage("写入 S3 失败", res), res.status);
      return { ok: true };
    },
    async writeBackup(name, text) {
      const res = await req("PUT", `${backupPrefix}${name}`, {
        body: text,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
      if (res.status === 401 || res.status === 403) {
        throw new SyncError(s3ErrMessage("S3 认证或权限失败", res), res.status);
      }
      if (res.status >= 400) throw new SyncError(s3ErrMessage("写入 S3 快照失败", res), res.status);
      await pruneBackups(backupKindOf(name));
    },
    listBackups,
    async readBackup(name) {
      const res = await req("GET", `${backupPrefix}${name}`, { headers: { Accept: "application/json" } });
      if (res.status === 401 || res.status === 403) {
        throw new SyncError(s3ErrMessage("S3 认证或权限失败", res), res.status);
      }
      if (res.status === 404) throw new SyncError("云端快照不存在", 404);
      if (res.status >= 400) throw new SyncError(s3ErrMessage("读取 S3 快照失败", res), res.status);
      return res.text;
    },
    async deleteBackup(name) {
      const res = await req("DELETE", `${backupPrefix}${name}`);
      if (res.status === 401 || res.status === 403) {
        throw new SyncError(s3ErrMessage("S3 认证或权限失败", res), res.status);
      }
      if (res.status >= 400 && res.status !== 404) throw new SyncError(s3ErrMessage("删除 S3 快照失败", res), res.status);
    },
    async testConnection() {
      const probeKey = prefix ? `${prefix}/.brf-probe-${Date.now()}.txt` : `.brf-probe-${Date.now()}.txt`;
      const put = await req("PUT", probeKey, {
        body: "bili-recommend-filter sync probe",
        headers: { "Content-Type": "text/plain" },
      });
      if (put.status >= 400) return { ok: false, message: s3ErrMessage("S3 写入失败", put) };
      const get = await req("GET", probeKey);
      await req("DELETE", probeKey);
      if (get.status !== 200) return { ok: false, message: s3ErrMessage("S3 回读失败", get) };
      const remote = await this.readRemote();
      return {
        ok: true,
        message: remote.exists ? "S3 连接正常，云端已有配置文件" : "S3 连接正常（还没有云端配置，首次同步会创建）",
        remoteExists: remote.exists,
        remoteRev: remote.payload.rev || 0,
      };
    },
  };
}

export function createTransport(cfg) {
  return cfg?.provider === "s3" ? createS3Transport(cfg) : createWebDavTransport(cfg);
}

// ------------------------------------------------------------ 同步主流程

/**
 * 同步一次：读云端 → 与本地合并 → 写回本地 → 需要时推送。
 * @param {{reason?: string}} opts
 */
export async function syncNow({ reason = "manual" } = {}) {
  if (running) return running;
  running = (async () => {
    try {
      const cfg = await readSyncConfig();
      if (!cfg.enabled) return { ok: false, skipped: "未开启同步" };
      const transport = createTransport(cfg);
      const invalid = transport.validate();
      if (invalid) return { ok: false, skipped: invalid };
      const pattern = transport.originPattern();
      if (!(await hasPermission(pattern))) {
        const msg = "缺少访问该云端地址的权限，请在设置页点一次「保存并测试」授权";
        await writeSyncConfig({ lastError: msg, lastErrorAt: Date.now() });
        return { ok: false, error: msg };
      }

      const syncPrefs = cfg.syncPrefs === true;
      const syncOpts = { syncPrefs };
      const settings = await readSettings();
      const now = Date.now();
      const local = reconcilePayload(cfg.payload, settings, now, syncOpts);
      const localChanged = payloadView(local, syncOpts) !== payloadView(cfg.payload || emptyPayload(), syncOpts);

      let remote = await transport.readRemote();
      if (!remote.exists) {
        await transport.ensureReady();
      }

      let merged = mergePayloads(remote.payload, local, now);
      let push = payloadView(merged, syncOpts) !== payloadView(remote.payload, syncOpts);
      let didPush = false;
      let conflictRetry = 0;

      while (push && conflictRetry < 2) {
        if (remote.exists && remote.text) {
          try {
            await transport.writeBackup(`settings-${formatStamp()}.json`, remote.text);
          } catch {
            /* 备份失败不阻塞同步 */
          }
        }
        const w = await transport.writeRemote(merged, remote.etag, { createOnly: !remote.exists });
        if (w.ok) {
          push = false;
          didPush = true;
          break;
        }
        conflictRetry++;
        remote = await transport.readRemote();
        merged = mergePayloads(remote.payload, local, Date.now());
        push = payloadView(merged, syncOpts) !== payloadView(remote.payload, syncOpts);
      }

      const nextSettings = payloadToSettings(merged, settings, syncOpts);
      const settingsChanged = syncPrefs
        ? JSON.stringify(normalizeSettings(nextSettings)) !== JSON.stringify(normalizeSettings(settings))
        : JSON.stringify(nextSettings.rules) !== JSON.stringify(settings.rules) ||
          JSON.stringify(nextSettings.blockedUps) !== JSON.stringify(settings.blockedUps) ||
          JSON.stringify(nextSettings.whitelist) !== JSON.stringify(settings.whitelist);

      if (settingsChanged) await writeSettings(nextSettings);
      const action = [
        didPush ? "已上传本机改动" : "已同步（云端无变化）",
        settingsChanged ? "并应用了云端修改" : "",
        !didPush && localChanged ? "（本机有未推送的改动）" : "",
      ]
        .filter(Boolean)
        .join("");

      await writeSyncConfig({
        payload: merged,
        lastOkAt: Date.now(),
        lastError: "",
        lastErrorAt: 0,
        lastRev: merged.rev || 0,
        retries: 0,
        lastAction: `${action}（${transport.provider.toUpperCase()} / ${reason}）`,
      });
      if (cfg.retries) chrome.alarms?.clear(RETRY_ALARM);
      return {
        ok: true,
        provider: transport.provider,
        rev: merged.rev,
        appliedRemote: settingsChanged,
        pushed: didPush,
      };
    } catch (e) {
      const msg = e instanceof SyncError ? e.message : String(e?.message || e);
      const cfg = await readSyncConfig();
      const retries = (cfg.retries || 0) + 1;
      await writeSyncConfig({ lastError: msg, lastErrorAt: Date.now(), retries });
      if (!(e instanceof SyncError) || (e.status && e.status >= 500)) {
        try {
          chrome.alarms?.create(RETRY_ALARM, { delayInMinutes: Math.min(30, 2 * retries) });
        } catch {
          /* 没有 alarms 权限就算了 */
        }
      }
      return { ok: false, error: msg };
    } finally {
      running = null;
    }
  })();
  return running;
}

/** 启动时调用（唯一的自动入口）：只在开了同步时才拉一次 */
export async function syncOnStart(reason = "startup") {
  const cfg = await readSyncConfig();
  if (!cfg.enabled) return { ok: false, skipped: "未开启同步" };
  return syncNow({ reason });
}

// ------------------------------------------------------------ 云端快照备份

async function readyTransport() {
  const cfg = await readSyncConfig();
  const transport = createTransport(cfg);
  const invalid = transport.validate();
  if (invalid) return { error: invalid };
  if (!(await hasPermission(transport.originPattern()))) {
    return { error: "缺少访问该云端地址的权限，请先点一次「保存并测试」授权" };
  }
  return { cfg, transport };
}

export async function listCloudBackups() {
  const { transport, error } = await readyTransport();
  if (error) return { ok: false, error };
  try {
    const backups = await transport.listBackups();
    return { ok: true, provider: transport.provider, backups };
  } catch (e) {
    return { ok: false, error: e instanceof SyncError ? e.message : String(e?.message || e) };
  }
}

/** 手动创建一份完整云端快照（绝不包含 brf_sync 云账号密钥） */
export async function createCloudBackup() {
  const { cfg, transport, error } = await readyTransport();
  if (error) return { ok: false, error };
  try {
    const settings = await readSettings();
    const now = Date.now();
    const snapshot = {
      app: "bili-recommend-filter",
      format: "cloud-snapshot-v1",
      createdAt: new Date(now).toISOString(),
      settings,
      payload: reconcilePayload(cfg.payload, settings, now, { syncPrefs: true }),
    };
    const name = `manual-${formatStamp(new Date(now))}.json`;
    await transport.ensureReady();
    await transport.writeBackup(name, JSON.stringify(snapshot, null, 2));
    return { ok: true, provider: transport.provider, name };
  } catch (e) {
    return { ok: false, error: e instanceof SyncError ? e.message : String(e?.message || e) };
  }
}

/** 从云端快照恢复（支持 manual-* 完整快照与 settings-* 同步自动留档） */
export async function restoreCloudBackup(name) {
  if (!SAFE_BACKUP_NAME_RE.test(String(name || ""))) {
    return { ok: false, error: "快照文件名不合法" };
  }
  const { cfg, transport, error } = await readyTransport();
  if (error) return { ok: false, error };
  try {
    const text = await transport.readBackup(name);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: "快照内容不是有效的 JSON" };
    }

    const curSettings = await readSettings();
    const syncPrefs = cfg.syncPrefs === true;
    let restored;
    let kind;
    if (parsed && parsed.format === "cloud-snapshot-v1" && parsed.settings && typeof parsed.settings === "object") {
      restored = normalizeSettings(parsed.settings);
      kind = "manual";
    } else if (parsed && typeof parsed === "object" && parsed.rules) {
      restored = normalizeSettings(payloadToSettings(parsed, curSettings, { syncPrefs: syncPrefs && !!parsed.prefs }));
      kind = "auto";
    } else {
      return { ok: false, error: "无法识别该快照的数据格式" };
    }

    await writeSettings(restored);
    // 用当前时间更新基线，避免下次同步时立刻被旧的云端数据覆盖
    const updatedBaseline = reconcilePayload(cfg.payload, restored, Date.now(), { syncPrefs });
    await writeSyncConfig({
      payload: updatedBaseline,
      lastAction: `已从云端快照 ${name} 恢复`,
      lastError: "",
      lastErrorAt: 0,
    });
    return { ok: true, kind, rulesCount: restored.rules.length };
  } catch (e) {
    return { ok: false, error: e instanceof SyncError ? e.message : String(e?.message || e) };
  }
}

export async function deleteCloudBackup(name) {
  if (!SAFE_BACKUP_NAME_RE.test(String(name || ""))) {
    return { ok: false, error: "快照文件名不合法" };
  }
  const { transport, error } = await readyTransport();
  if (error) return { ok: false, error };
  try {
    await transport.deleteBackup(name);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof SyncError ? e.message : String(e?.message || e) };
  }
}

// ------------------------------------------------------------------ 测试

/** 测试连接 + 写入权限，不动真实数据文件 */
export async function testConnection(input) {
  const base = await readSyncConfig();
  const cfg = {
    ...DEFAULT_CONFIG,
    ...base,
    ...(input || {}),
    s3: { ...DEFAULT_S3, ...base.s3, ...(input?.s3 || {}) },
  };
  const transport = createTransport(cfg);
  const invalid = transport.validate();
  if (invalid) return { ok: false, message: invalid };
  if (!(await hasPermission(transport.originPattern()))) {
    return { ok: false, message: "缺少访问该云端地址的权限（需要点「保存并测试」授权一次）" };
  }
  try {
    return await transport.testConnection();
  } catch (e) {
    return { ok: false, message: String(e?.message || e) };
  }
}

/** 清掉同步基线与状态（换服务器、或想彻底重新合并时用） */
export async function resetSyncState() {
  await writeSyncConfig({ payload: null, lastOkAt: 0, lastAction: "", lastError: "", lastRev: 0, retries: 0 });
  try {
    chrome.alarms?.clear(RETRY_ALARM);
  } catch {
    /* 忽略 */
  }
  return { ok: true };
}

// 重试闹钟。包在 try 里是为了让这个模块也能在 node 里被 import（单测 / 诊断脚本）
try {
  chrome.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name !== RETRY_ALARM) return;
    syncNow({ reason: "retry" });
  });
} catch {
  /* node 环境没有 chrome.alarms */
}
