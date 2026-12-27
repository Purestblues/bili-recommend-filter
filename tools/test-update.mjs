// 自动检测更新：纯逻辑单测 + 本地 Mock GitHub HTTP 全链路 + 无头 Chrome 管理页与 Popup 验证
// 用法：npm run update

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  MIN_AUTO_GAP_MS,
  parseVersion,
  compareVersions,
  sanitizeGitHubUrl,
  parseLatestRelease,
  hasAvailableUpdate,
  isVersionNewer,
  shouldAutoCheck,
} from "../src/lib/update.js";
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

// ---------------------------------------------------------------------- 1
section("1. 纯逻辑：版本比较、Release 解析与冷却判定");

check("parseVersion 解析 v0.5.1", parseVersion("v0.5.1")?.parts.join(".") === "0.5.1");
check("parseVersion 拒绝非法输入", parseVersion("abc") === null && parseVersion("") === null);
check("compareVersions 0.5.1 < 0.6.0", compareVersions("0.5.1", "0.6.0") === -1);
check("compareVersions 0.10.0 > 0.9.9", compareVersions("0.10.0", "0.9.9") === 1);
check("compareVersions v1.0.0 == 1.0.0", compareVersions("v1.0.0", "1.0.0") === 0);
check("compareVersions 1.0.0 > 1.0.0-beta.1", compareVersions("1.0.0", "1.0.0-beta.1") === 1);
check("compareVersions 非法返回 0", compareVersions("bad", "1.0.0") === 0);

check(
  "sanitizeGitHubUrl 拦截非 GitHub 与 javascript 链接",
  sanitizeGitHubUrl("https://github.com/a/b") === "https://github.com/a/b" &&
    sanitizeGitHubUrl("https://objects.githubusercontent.com/x.zip") !== "" &&
    sanitizeGitHubUrl("javascript:alert(1)") === "" &&
    sanitizeGitHubUrl("https://evil.example/a.zip") === "",
);

const parsedOk = parseLatestRelease({
  tag_name: "v0.6.0",
  name: "Release 0.6.0",
  html_url: "https://github.com/Purestblues/bilibili-filter/releases/tag/v0.6.0",
  published_at: "2026-12-27T04:00:00Z",
  draft: false,
  prerelease: false,
  body: "line1\r\nline2\r\n",
  assets: [
    { name: "notes.txt", browser_download_url: "https://github.com/Purestblues/bilibili-filter/releases/download/v0.6.0/notes.txt" },
    { name: "bili-recommend-filter-0.6.0.zip", browser_download_url: "https://github.com/Purestblues/bilibili-filter/releases/download/v0.6.0/bili-recommend-filter-0.6.0.zip" },
  ],
});
check(
  "parseLatestRelease 提取版本号、zip 直链与规范化说明",
  parsedOk?.latestVersion === "0.6.0" &&
    parsedOk?.downloadUrl.endsWith("bili-recommend-filter-0.6.0.zip") &&
    parsedOk?.releaseNotes === "line1\nline2",
  JSON.stringify(parsedOk),
);

const parsedFallback = parseLatestRelease({
  tag_name: "v0.6.1",
  html_url: "https://github.com/Purestblues/bilibili-filter/releases/tag/v0.6.1",
  draft: false,
  prerelease: false,
  assets: [],
  body: "x".repeat(1500),
});
check(
  "无 zip asset 时回退 html_url 且超长说明截断",
  parsedFallback?.downloadUrl === parsedFallback?.htmlUrl &&
    parsedFallback?.releaseNotes.length < 1210 &&
    parsedFallback?.releaseNotes.endsWith("…"),
);
check("忽略 draft", parseLatestRelease({ tag_name: "v0.9.0", draft: true }) === null);
check("忽略 prerelease", parseLatestRelease({ tag_name: "v0.9.0", prerelease: true }) === null);
check("忽略带预发布后缀的 tag", parseLatestRelease({ tag_name: "v0.9.0-rc.1", prerelease: false }) === null);

check("hasAvailableUpdate 新版未忽略为 true", hasAvailableUpdate({ latestVersion: "0.6.0", ignoredVersion: "" }, "0.5.1") === true);
check("hasAvailableUpdate 被忽略后为 false，但 isVersionNewer 仍为 true", hasAvailableUpdate({ latestVersion: "0.6.0", ignoredVersion: "0.6.0" }, "0.5.1") === false && isVersionNewer({ latestVersion: "0.6.0", ignoredVersion: "0.6.0" }, "0.5.1") === true);
check("hasAvailableUpdate 已升级后为 false", hasAvailableUpdate({ latestVersion: "0.6.0", ignoredVersion: "" }, "0.6.0") === false);
check("shouldAutoCheck 冷却边界正确", shouldAutoCheck({ lastCheckedAt: 0 }, 1000) === true && shouldAutoCheck({ lastCheckedAt: 1000 }, 1000 + MIN_AUTO_GAP_MS - 1) === false && shouldAutoCheck({ lastCheckedAt: 1000 }, 1000 + MIN_AUTO_GAP_MS) === true);

// ---------------------------------------------------------------------- 2
section("2. Mock GitHub HTTP 全链路：200 / 冷却 / 304 ETag / 忽略 / 限流 / 升级清角标");

const memStore = new Map();
const badgeLog = { text: "", color: "", textColor: "", title: "" };
const alarmsMap = new Map();

globalThis.chrome = {
  runtime: {
    getManifest: () => ({ version: "0.5.1" }),
  },
  storage: {
    local: {
      async get(keys) {
        const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {});
        const out = {};
        for (const k of list) {
          if (memStore.has(k)) out[k] = structuredClone(memStore.get(k));
        }
        return out;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) memStore.set(k, structuredClone(v));
      },
    },
    onChanged: {
      addListener() {},
      removeListener() {},
    },
  },
  action: {
    async setBadgeText({ text }) { badgeLog.text = text; },
    async setBadgeBackgroundColor({ color }) { badgeLog.color = color; },
    async setBadgeTextColor({ color }) { badgeLog.textColor = color; },
    async setTitle({ title }) { badgeLog.title = title; },
  },
  alarms: {
    async get(name) { return alarmsMap.get(name); },
    async create(name, info) { alarmsMap.set(name, { name, ...info }); },
  },
};

// 必须在 mock globalThis.chrome 之后再动态 import（defaults.js 会缓存 hasChrome）
const { writeSettings, normalizeSettings } = await import("../src/lib/defaults.js");
const {
  checkForUpdates,
  ignoreUpdateVersion,
  clearIgnoredUpdate,
  syncUpdateBadge,
  readUpdateState,
  ensureUpdateAlarm,
  UPDATE_ALARM_NAME,
} = await import("../src/background/update-checker.js");

let reqCount = 0;
let lastIfNoneMatch = "";
let mockMode = "v060";

const server = http.createServer((req, res) => {
  reqCount++;
  lastIfNoneMatch = req.headers["if-none-match"] || "";
  if (mockMode === "v060") {
    res.writeHead(200, { "Content-Type": "application/json", ETag: '"etag-v060"' });
    res.end(JSON.stringify({
      tag_name: "v0.6.0",
      name: "v0.6.0",
      html_url: "https://github.com/Purestblues/bilibili-filter/releases/tag/v0.6.0",
      published_at: "2026-12-27T05:00:00Z",
      draft: false,
      prerelease: false,
      body: "新增自动检测更新功能",
      assets: [
        {
          name: "bili-recommend-filter-0.6.0.zip",
          browser_download_url: "https://github.com/Purestblues/bilibili-filter/releases/download/v0.6.0/bili-recommend-filter-0.6.0.zip",
        },
      ],
    }));
    return;
  }
  if (mockMode === "304") {
    res.writeHead(304, { ETag: '"etag-v060"' });
    res.end();
    return;
  }
  if (mockMode === "v070") {
    res.writeHead(200, { "Content-Type": "application/json", ETag: '"etag-v070"' });
    res.end(JSON.stringify({
      tag_name: "v0.7.0",
      name: "v0.7.0",
      html_url: "https://github.com/Purestblues/bilibili-filter/releases/tag/v0.7.0",
      published_at: "2026-12-28T05:00:00Z",
      draft: false,
      prerelease: false,
      body: "更新 0.7.0",
      assets: [],
    }));
    return;
  }
  if (mockMode === "403") {
    res.writeHead(403, { "Content-Type": "application/json", "x-ratelimit-remaining": "0" });
    res.end(JSON.stringify({ message: "API rate limit exceeded" }));
    return;
  }
  res.writeHead(500);
  res.end("err");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port: mockPort } = server.address();
const mockUrl = `http://127.0.0.1:${mockPort}/releases/latest`;

try {
  await writeSettings(normalizeSettings({ autoCheckUpdate: true }));
  await ensureUpdateAlarm();
  check("ensureUpdateAlarm 注册 24 小时定时器", alarmsMap.get(UPDATE_ALARM_NAME)?.periodInMinutes === 1440);

  const t0 = 1_700_000_000_000;
  const r1 = await checkForUpdates({ manual: false, now: t0, apiUrl: mockUrl });
  check("200 首次检查发现 v0.6.0 且角标变为 NEW", r1.ok === true && r1.hasUpdate === true && badgeLog.text === "NEW" && badgeLog.title.includes("v0.6.0"), JSON.stringify({ r1, badgeLog }));
  check("保存了 zip 下载直链与 ETag", r1.state.downloadUrl.endsWith("0.6.0.zip") && r1.state.etag === '"etag-v060"');

  const countBeforeCooldown = reqCount;
  const r2 = await checkForUpdates({ manual: false, now: t0 + 10 * 60 * 1000, apiUrl: mockUrl });
  check("1 小时冷却期内自动检查跳过且未发请求", r2.skipped === "cooldown" && reqCount === countBeforeCooldown);

  mockMode = "304";
  const r3 = await checkForUpdates({ manual: true, now: t0 + 11 * 60 * 1000, apiUrl: mockUrl });
  check("手动检查跳过冷却、携带 If-None-Match 并命中 304", r3.ok === true && r3.notModified === true && lastIfNoneMatch === '"etag-v060"' && r3.state.latestVersion === "0.6.0" && badgeLog.text === "NEW", JSON.stringify({ r3, lastIfNoneMatch, badgeLog }));

  const rIgn = await ignoreUpdateVersion("0.6.0");
  check("忽略 v0.6.0 后角标清空但 isNewer 仍为 true", rIgn.hasUpdate === false && rIgn.isNewer === true && rIgn.isIgnored === true && badgeLog.text === "", JSON.stringify({ rIgn, badgeLog }));

  const rUnign = await clearIgnoredUpdate();
  check("取消忽略后角标恢复 NEW", rUnign.hasUpdate === true && badgeLog.text === "NEW");

  await ignoreUpdateVersion("0.6.0");
  mockMode = "v070";
  const r4 = await checkForUpdates({ manual: true, now: t0 + 20 * 60 * 1000, apiUrl: mockUrl });
  check("发布新版本 v0.7.0 后忽略失效并重新亮起 NEW", r4.hasUpdate === true && r4.state.latestVersion === "0.7.0" && badgeLog.text === "NEW");

  mockMode = "403";
  const r5 = await checkForUpdates({ manual: true, now: t0 + 30 * 60 * 1000, apiUrl: mockUrl });
  check("403 限流保留原版本信息与角标并记录错误", r5.ok === false && r5.error.includes("频繁") && r5.state.latestVersion === "0.7.0" && badgeLog.text === "NEW", JSON.stringify({ r5, badgeLog }));

  await writeSettings(normalizeSettings({ autoCheckUpdate: false }));
  const countBeforeDisabled = reqCount;
  const r6 = await checkForUpdates({ manual: false, now: t0 + 10 * MIN_AUTO_GAP_MS, apiUrl: mockUrl });
  check("关闭 autoCheckUpdate 后自动检查跳过且未发请求", r6.skipped === "disabled" && reqCount === countBeforeDisabled);

  await syncUpdateBadge(await readUpdateState(), "0.7.0");
  check("扩展升级到 0.7.0 后角标自动清空", badgeLog.text === "" && badgeLog.title === "B站推荐过滤", JSON.stringify(badgeLog));
} finally {
  server.closeAllConnections?.();
  server.close();
}

// ---------------------------------------------------------------------- 3
section("3. 真实无头 Chrome：管理页「版本与更新」卡片与 Popup 跳转链接");

const EXT = path.resolve(import.meta.dirname, "..").split(String.fromCharCode(92)).join("/");
const PORT = 9226;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "brf-upd-"));
const proc = spawn(
  chromeExecutable(),
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--enable-unsafe-extension-debugging",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    "--window-size=1280,900",
    "about:blank",
  ],
  { stdio: "ignore" },
);

let cdp;
try {
  let verInfo;
  for (let i = 0; i < 20; i++) {
    try {
      verInfo = await fetchJson(`http://127.0.0.1:${PORT}/json/version`);
      break;
    } catch {
      await sleep(250);
    }
  }
  cdp = await new CDP(verInfo.webSocketDebuggerUrl).connect();
  await sleep(1000);
  const { id: extId } = await cdp.send("Extensions.loadUnpacked", { path: EXT });
  await sleep(800);

  async function openExtPage(relUrl) {
    const t = await cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/${relUrl}` });
    const a = await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    await cdp.send("Page.enable", {}, a.sessionId);
    await cdp.send("Runtime.enable", {}, a.sessionId);
    await sleep(1000);
    return a.sessionId;
  }

  const optSid = await openExtPage("src/options/options.html#advanced-update");
  const initUI = await evaluate(
    cdp,
    optSid,
    `(() => ({
      advActive: document.getElementById('panel-advanced')?.classList.contains('is-active'),
      curVer: document.getElementById('updateCurrentVer')?.textContent,
      autoChecked: document.getElementById('autoCheckUpdate')?.checked,
      boxHidden: document.getElementById('updateReleaseBox')?.hidden,
      manifestVer: chrome.runtime.getManifest().version,
    }))()`,
  );
  check("hash #advanced-update 自动切换到行为与高级面板", initUI?.advActive === true, JSON.stringify(initUI));
  check("显示当前 manifest 版本且自动检测默认勾选", initUI?.curVer === `v${initUI?.manifestVer}` && initUI?.autoChecked === true && initUI?.boxHidden === true, JSON.stringify(initUI));

  // 写入模拟新版本 brf_update
  await evaluate(
    cdp,
    optSid,
    `(async () => {
      await chrome.storage.local.set({
        brf_update: {
          latestVersion: '9.9.9',
          tagName: 'v9.9.9',
          releaseName: 'v9.9.9',
          releaseNotes: '测试更新说明\\n第二行',
          htmlUrl: 'https://github.com/Purestblues/bilibili-filter/releases/tag/v9.9.9',
          downloadUrl: 'https://github.com/Purestblues/bilibili-filter/releases/download/v9.9.9/bili-recommend-filter-9.9.9.zip',
          publishedAt: '2026-12-27T04:00:00Z',
          etag: '"test"',
          lastCheckedAt: Date.now(),
          lastError: '',
          ignoredVersion: '',
        }
      });
    })()`,
  );
  await sleep(600);

  const newUI = await evaluate(
    cdp,
    optSid,
    `(() => ({
      boxHidden: document.getElementById('updateReleaseBox')?.hidden,
      latestVer: document.getElementById('updateLatestVer')?.textContent,
      notes: document.getElementById('updateNotes')?.textContent,
      dlHref: document.getElementById('btnUpdateDownload')?.getAttribute('href'),
      pageHref: document.getElementById('btnUpdatePage')?.getAttribute('href'),
      ignBtn: document.getElementById('btnUpdateIgnore')?.textContent,
    }))()`,
  );
  check(
    "检测到新版 9.9.9 时卡片展示版本、说明与下载/发布页链接",
    newUI?.boxHidden === false &&
      newUI?.latestVer?.includes("9.9.9") &&
      newUI?.notes?.includes("测试更新说明") &&
      newUI?.dlHref?.endsWith("9.9.9.zip") &&
      newUI?.pageHref?.endsWith("/tag/v9.9.9") &&
      newUI?.ignBtn === "忽略此版本",
    JSON.stringify(newUI),
  );

  // Popup 底部链接（有新版未忽略时可见）
  const popSid1 = await openExtPage("src/popup/popup.html");
  const pop1 = await evaluate(
    cdp,
    popSid1,
    `(() => {
      const btn = document.getElementById('openUpdate');
      return { hidden: btn?.hidden, text: btn?.textContent };
    })()`,
  );
  check("Popup 底部栏在有新版时显示 v9.9.9 可更新", pop1?.hidden === false && pop1?.text === "v9.9.9 可更新", JSON.stringify(pop1));

  // 在管理页点忽略
  await evaluate(cdp, optSid, `document.getElementById('btnUpdateIgnore').click()`);
  await sleep(500);
  const ignUI = await evaluate(
    cdp,
    optSid,
    `(() => ({
      tagHidden: document.getElementById('updateIgnoredTag')?.hidden,
      btnText: document.getElementById('btnUpdateIgnore')?.textContent,
    }))()`,
  );
  check("点击忽略此版本后显示已忽略标签且按钮变为恢复提醒", ignUI?.tagHidden === false && ignUI?.btnText === "恢复提醒", JSON.stringify(ignUI));

  // Popup 底部链接（已忽略时隐藏）
  const popSid2 = await openExtPage("src/popup/popup.html");
  const pop2 = await evaluate(
    cdp,
    popSid2,
    `(() => {
      const btn = document.getElementById('openUpdate');
      return { hidden: btn?.hidden, text: btn?.textContent };
    })()`,
  );
  check("忽略新版后 Popup 底部更新链接隐藏", pop2?.hidden === true, JSON.stringify(pop2));

  // 恢复提醒
  await evaluate(cdp, optSid, `document.getElementById('btnUpdateIgnore').click()`);
  await sleep(400);
  const unignUI = await evaluate(
    cdp,
    optSid,
    `(() => ({
      tagHidden: document.getElementById('updateIgnoredTag')?.hidden,
      btnText: document.getElementById('btnUpdateIgnore')?.textContent,
    }))()`,
  );
  check("点击恢复提醒后撤销忽略状态", unignUI?.tagHidden === true && unignUI?.btnText === "忽略此版本", JSON.stringify(unignUI));

  // 切换 autoCheckUpdate 持久化验证
  await evaluate(
    cdp,
    optSid,
    `(() => {
      const cb = document.getElementById('autoCheckUpdate');
      cb.checked = false;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('saveNow').click();
    })()`,
  );
  await sleep(500);
  await cdp.send("Page.reload", {}, optSid);
  await sleep(900);
  const afterReload = await evaluate(cdp, optSid, `document.getElementById('autoCheckUpdate')?.checked`);
  check("关闭自动检测更新并保存刷新后持久化生效", afterReload === false, String(afterReload));

  // 还原测试数据
  await evaluate(
    cdp,
    optSid,
    `(async () => {
      const cb = document.getElementById('autoCheckUpdate');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('saveNow').click();
      await chrome.storage.local.remove('brf_update');
    })()`,
  );
  await sleep(400);
} finally {
  try { cdp?.close?.(); } catch {}
  try { proc.kill("SIGKILL"); } catch {}
  await sleep(400);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
