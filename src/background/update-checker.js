// 后台自动检测更新与扩展图标角标管理

import { UPDATE_KEY, readSettings } from "../lib/defaults.js";
import {
  UPDATE_API_URL,
  CHECK_INTERVAL_MINUTES,
  normalizeUpdateState,
  normalizeVersionString,
  parseLatestRelease,
  hasAvailableUpdate,
  isVersionNewer,
  isVersionIgnored,
  shouldAutoCheck,
} from "../lib/update.js";

export const UPDATE_ALARM_NAME = "brf_update_check";
const DEFAULT_ACTION_TITLE = "B站推荐过滤";
const REQUEST_TIMEOUT_MS = 12_000;

let inflight = null;

function getCurrentVersion(override) {
  if (override) return String(override);
  try {
    return chrome.runtime?.getManifest?.()?.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export async function readUpdateState() {
  if (typeof chrome === "undefined" || !chrome?.storage?.local) {
    return normalizeUpdateState(null);
  }
  const got = await chrome.storage.local.get(UPDATE_KEY);
  return normalizeUpdateState(got?.[UPDATE_KEY]);
}

export async function writeUpdateState(state) {
  const next = normalizeUpdateState(state);
  if (typeof chrome !== "undefined" && chrome?.storage?.local) {
    await chrome.storage.local.set({ [UPDATE_KEY]: next });
  }
  return next;
}

function buildInfo(state, currentVersion, extra = {}) {
  const curVer = getCurrentVersion(currentVersion);
  const st = normalizeUpdateState(state);
  return {
    currentVersion: curVer,
    state: st,
    hasUpdate: hasAvailableUpdate(st, curVer),
    isNewer: isVersionNewer(st, curVer),
    isIgnored: isVersionIgnored(st),
    ...extra,
  };
}

/** 同步扩展图标角标与悬停标题 */
export async function syncUpdateBadge(state, currentVersion) {
  const action = typeof chrome !== "undefined" ? chrome?.action : null;
  if (!action) return;
  const st = state ? normalizeUpdateState(state) : await readUpdateState();
  const curVer = getCurrentVersion(currentVersion);
  try {
    if (hasAvailableUpdate(st, curVer)) {
      await action.setBadgeText?.({ text: "NEW" });
      await action.setBadgeBackgroundColor?.({ color: "#527CE6" });
      try {
        await action.setBadgeTextColor?.({ color: "#FFFFFF" });
      } catch {
        /* 兼容不支持 setBadgeTextColor 的环境 */
      }
      await action.setTitle?.({ title: `${DEFAULT_ACTION_TITLE}（发现新版本 v${st.latestVersion}）` });
    } else {
      await action.setBadgeText?.({ text: "" });
      await action.setTitle?.({ title: DEFAULT_ACTION_TITLE });
    }
  } catch (e) {
    console.warn("[BRF] 更新角标设置失败", e);
  }
}

/** 确保 24 小时周期检查的 alarm 存在 */
export async function ensureUpdateAlarm() {
  if (typeof chrome === "undefined" || !chrome?.alarms?.get || !chrome?.alarms?.create) return;
  try {
    const existing = await chrome.alarms.get(UPDATE_ALARM_NAME);
    if (!existing) {
      await chrome.alarms.create(UPDATE_ALARM_NAME, {
        periodInMinutes: CHECK_INTERVAL_MINUTES,
      });
    }
  } catch (e) {
    console.warn("[BRF] 注册更新检查定时器失败", e);
  }
}

export async function getUpdateInfo({ currentVersion } = {}) {
  const st = await readUpdateState();
  return buildInfo(st, currentVersion);
}

async function runCheck({ manual, now, apiUrl, fetchImpl, currentVersion }) {
  const settings = await readSettings();
  const prev = await readUpdateState();
  const curVer = getCurrentVersion(currentVersion);

  if (!manual && settings.autoCheckUpdate === false) {
    await syncUpdateBadge(prev, curVer);
    return { ok: true, skipped: "disabled", ...buildInfo(prev, curVer) };
  }

  if (!manual && !shouldAutoCheck(prev, now)) {
    await syncUpdateBadge(prev, curVer);
    return { ok: true, skipped: "cooldown", ...buildInfo(prev, curVer) };
  }

  const headers = {
    Accept: "application/vnd.github+json",
  };
  if (prev.etag && prev.latestVersion) {
    headers["If-None-Match"] = prev.etag;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetchImpl(apiUrl, {
      method: "GET",
      headers,
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (e) {
    const isAbort = e?.name === "AbortError";
    const errMsg = isAbort ? "网络超时，无法连接 GitHub" : "无法连接 GitHub，请检查网络";
    const next = await writeUpdateState({
      ...prev,
      lastError: errMsg,
    });
    await syncUpdateBadge(next, curVer);
    return { ok: false, error: errMsg, ...buildInfo(next, curVer) };
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 304) {
    const next = await writeUpdateState({
      ...prev,
      lastCheckedAt: now,
      lastError: "",
    });
    await syncUpdateBadge(next, curVer);
    return { ok: true, notModified: true, ...buildInfo(next, curVer) };
  }

  if (res.status === 404) {
    const next = await writeUpdateState({
      ...prev,
      lastCheckedAt: now,
      lastError: "",
    });
    await syncUpdateBadge(next, curVer);
    return { ok: true, empty: true, ...buildInfo(next, curVer) };
  }

  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers?.get?.("x-ratelimit-remaining");
    const errMsg =
      remaining === "0" || res.status === 429
        ? "GitHub 接口请求过于频繁，稍后会自动重试"
        : `检查更新失败（HTTP ${res.status}）`;
    const next = await writeUpdateState({
      ...prev,
      lastCheckedAt: now,
      lastError: errMsg,
    });
    await syncUpdateBadge(next, curVer);
    return { ok: false, error: errMsg, ...buildInfo(next, curVer) };
  }

  if (!res.ok) {
    const errMsg = `检查更新失败（HTTP ${res.status}）`;
    const next = await writeUpdateState({
      ...prev,
      lastError: errMsg,
    });
    await syncUpdateBadge(next, curVer);
    return { ok: false, error: errMsg, ...buildInfo(next, curVer) };
  }

  let json;
  try {
    json = await res.json();
  } catch {
    const errMsg = "GitHub 返回内容无法解析";
    const next = await writeUpdateState({
      ...prev,
      lastError: errMsg,
    });
    await syncUpdateBadge(next, curVer);
    return { ok: false, error: errMsg, ...buildInfo(next, curVer) };
  }

  const parsed = parseLatestRelease(json);
  const etag = res.headers?.get?.("etag") || "";
  if (!parsed) {
    const next = await writeUpdateState({
      ...prev,
      lastCheckedAt: now,
      lastError: "",
    });
    await syncUpdateBadge(next, curVer);
    return { ok: true, empty: true, ...buildInfo(next, curVer) };
  }

  const next = await writeUpdateState({
    ...prev,
    ...parsed,
    etag: etag || prev.etag,
    lastCheckedAt: now,
    lastError: "",
  });
  await syncUpdateBadge(next, curVer);
  return { ok: true, ...buildInfo(next, curVer) };
}

/**
 * 检查最新正式 Release（并发去重）。
 */
export function checkForUpdates({
  manual = false,
  now = Date.now(),
  apiUrl = UPDATE_API_URL,
  fetchImpl = fetch,
  currentVersion,
} = {}) {
  if (inflight) return inflight;
  inflight = runCheck({ manual, now, apiUrl, fetchImpl, currentVersion }).finally(() => {
    inflight = null;
  });
  return inflight;
}

export async function ignoreUpdateVersion(version, { currentVersion } = {}) {
  const prev = await readUpdateState();
  const target = normalizeVersionString(version || prev.latestVersion);
  const next = await writeUpdateState({
    ...prev,
    ignoredVersion: target || String(version || prev.latestVersion || "").trim(),
  });
  await syncUpdateBadge(next, currentVersion);
  return { ok: true, ...buildInfo(next, currentVersion) };
}

export async function clearIgnoredUpdate({ currentVersion } = {}) {
  const prev = await readUpdateState();
  const next = await writeUpdateState({
    ...prev,
    ignoredVersion: "",
  });
  await syncUpdateBadge(next, currentVersion);
  return { ok: true, ...buildInfo(next, currentVersion) };
}
