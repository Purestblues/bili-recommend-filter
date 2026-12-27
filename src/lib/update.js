// 自动检测更新的纯逻辑（无 DOM、无 chrome API 依赖，可直接单测）

export const UPDATE_REPO = "Purestblues/bilibili-filter";
export const UPDATE_API_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
export const UPDATE_RELEASES_URL = `https://github.com/${UPDATE_REPO}/releases`;
export const CHECK_INTERVAL_MINUTES = 24 * 60;
export const MIN_AUTO_GAP_MS = 60 * 60 * 1000;

export const DEFAULT_UPDATE_STATE = {
  latestVersion: "",
  tagName: "",
  releaseName: "",
  releaseNotes: "",
  htmlUrl: "",
  downloadUrl: "",
  publishedAt: "",
  etag: "",
  lastCheckedAt: 0,
  lastError: "",
  ignoredVersion: "",
};

const MAX_NOTES_LEN = 1200;

/** 补齐缺省字段并返回新对象 */
export function normalizeUpdateState(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    latestVersion: typeof r.latestVersion === "string" ? r.latestVersion.trim() : "",
    tagName: typeof r.tagName === "string" ? r.tagName.trim() : "",
    releaseName: typeof r.releaseName === "string" ? r.releaseName.trim() : "",
    releaseNotes: typeof r.releaseNotes === "string" ? r.releaseNotes : "",
    htmlUrl: typeof r.htmlUrl === "string" ? r.htmlUrl.trim() : "",
    downloadUrl: typeof r.downloadUrl === "string" ? r.downloadUrl.trim() : "",
    publishedAt: typeof r.publishedAt === "string" ? r.publishedAt.trim() : "",
    etag: typeof r.etag === "string" ? r.etag.trim() : "",
    lastCheckedAt: Number.isFinite(Number(r.lastCheckedAt)) ? Math.max(0, Number(r.lastCheckedAt)) : 0,
    lastError: typeof r.lastError === "string" ? r.lastError : "",
    ignoredVersion: typeof r.ignoredVersion === "string" ? r.ignoredVersion.trim() : "",
  };
}

/**
 * 解析版本号：去空白与前导 v/V，支持 2~4 段数字和可选 prerelease 后缀（-...）。
 * 非法返回 null。
 */
export function parseVersion(input) {
  if (typeof input !== "string" && typeof input !== "number") return null;
  const s = String(input).trim().replace(/^[vV]/, "");
  if (!s) return null;
  const m = s.match(/^(\d+(?:\.\d+){1,3})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  const nums = m[1].split(".").map((n) => Number(n));
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return {
    raw: s,
    parts: nums,
    major: nums[0] ?? 0,
    minor: nums[1] ?? 0,
    patch: nums[2] ?? 0,
    prerelease: m[2] || "",
  };
}

/** 规范化版本号（去除前导 v/V），解析失败返回 "" */
export function normalizeVersionString(input) {
  const p = parseVersion(input);
  return p ? p.raw : "";
}

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1; // 正式版 > 预发布版
  if (!b) return -1;
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx) return -1;
    if (ny) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/** 比较两个版本字符串，返回 1 (a>b)、-1 (a<b) 或 0 (相等或任一非法) */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  const len = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < len; i++) {
    const x = pa.parts[i] ?? 0;
    const y = pb.parts[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/** 仅允许 https://github.com/ 与 https://objects.githubusercontent.com/ 链接 */
export function sanitizeGitHubUrl(url) {
  if (typeof url !== "string") return "";
  const u = url.trim();
  if (u.startsWith("https://github.com/") || u.startsWith("https://objects.githubusercontent.com/")) {
    return u;
  }
  return "";
}

/** 解析 GitHub /releases/latest 返回值；忽略 draft 与 prerelease */
export function parseLatestRelease(json) {
  if (!json || typeof json !== "object") return null;
  if (json.draft === true || json.prerelease === true) return null;

  const tagName = typeof json.tag_name === "string" ? json.tag_name.trim() : "";
  const parsed = parseVersion(tagName);
  if (!parsed || parsed.prerelease) return null;

  const latestVersion = parsed.parts.join(".");
  const htmlUrl = sanitizeGitHubUrl(json.html_url) || UPDATE_RELEASES_URL;

  let downloadUrl = "";
  if (Array.isArray(json.assets)) {
    const zipAsset = json.assets.find(
      (a) =>
        a &&
        typeof a.name === "string" &&
        a.name.toLowerCase().endsWith(".zip") &&
        sanitizeGitHubUrl(a.browser_download_url),
    );
    if (zipAsset) downloadUrl = sanitizeGitHubUrl(zipAsset.browser_download_url);
  }
  if (!downloadUrl) downloadUrl = htmlUrl;

  let releaseNotes = typeof json.body === "string" ? json.body.replace(/\r\n/g, "\n").trim() : "";
  if (releaseNotes.length > MAX_NOTES_LEN) {
    releaseNotes = `${releaseNotes.slice(0, MAX_NOTES_LEN).trimEnd()}\n…`;
  }

  return {
    latestVersion,
    tagName,
    releaseName: typeof json.name === "string" ? json.name.trim() : "",
    releaseNotes,
    htmlUrl,
    downloadUrl,
    publishedAt: typeof json.published_at === "string" ? json.published_at.trim() : "",
  };
}

/** 是否存在比当前版本更新的正式版本（不考虑是否被忽略） */
export function isVersionNewer(state, currentVersion) {
  if (!state?.latestVersion || !currentVersion) return false;
  return compareVersions(state.latestVersion, currentVersion) > 0;
}

/** 是否被用户忽略 */
export function isVersionIgnored(state) {
  if (!state?.latestVersion || !state?.ignoredVersion) return false;
  const a = normalizeVersionString(state.latestVersion);
  const b = normalizeVersionString(state.ignoredVersion);
  if (a && b) return compareVersions(a, b) === 0;
  return state.latestVersion === state.ignoredVersion;
}

/** 是否需要向用户展示更新提醒（有新版且未被忽略） */
export function hasAvailableUpdate(state, currentVersion) {
  return isVersionNewer(state, currentVersion) && !isVersionIgnored(state);
}

/** 自动检查是否已过最小冷却间隔 */
export function shouldAutoCheck(state, now = Date.now(), minGapMs = MIN_AUTO_GAP_MS) {
  const last = Number(state?.lastCheckedAt) || 0;
  if (!last) return true;
  return now - last >= minGapMs;
}
