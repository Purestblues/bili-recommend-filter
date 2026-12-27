// 搜索页的端到端验证：真实 Chrome + 真实 search.bilibili.com 搜索结果页。
// 用法：node tools/test-search.mjs
// 退出码 0 = 通过

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CDP, sleep, fetchJson, evaluate } from "./cdp.mjs";
import { chromeExecutable } from "./chrome.mjs";

const EXT = path.resolve(import.meta.dirname, "..");
const PORT = 9478;
const SEARCH_URL = "https://search.bilibili.com/all?keyword=python";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "brf-search-e2e-"));

let pass = 0;
let fail = 0;
let skip = 0;
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? "  → " + detail : ""}`);
  }
}
function skipped(name, why) {
  skip++;
  console.log(`  SKIP  ${name}  (${why})`);
}
const section = (t) => console.log(`\n== ${t} ==`);

let cdp;
let proc;
const cleanup = () => {
  try {
    cdp?.close();
  } catch {}
  try {
    proc?.kill("SIGKILL");
  } catch {}
  setTimeout(() => {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {}
  }, 300);
};
process.on("exit", cleanup);

proc = spawn(
  chromeExecutable(),
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--enable-unsafe-extension-debugging",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    "--window-size=1600,1100",
    "about:blank",
  ],
  { stdio: "ignore" },
);
cdp = await new CDP((await fetchJson(`http://127.0.0.1:${PORT}/json/version`)).webSocketDebuggerUrl).connect();
await sleep(1500);
const { id: extId } = await cdp.send("Extensions.loadUnpacked", { path: EXT });

async function newPage(url) {
  const t = await cdp.send("Target.createTarget", { url });
  const a = await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  await cdp.send("Page.enable", {}, a.sessionId);
  await cdp.send("Runtime.enable", {}, a.sessionId);
  return a.sessionId;
}

const optsSid = await newPage(`chrome-extension://${extId}/src/options/options.html`);
await sleep(1200);

async function setSettings(patch) {
  return evaluate(
    cdp,
    optsSid,
    `(async () => {
      const KEY = 'brf_settings';
      const got = await chrome.storage.local.get(KEY);
      const cur = got[KEY] || {};
      const patch = ${JSON.stringify(patch)};
      const next = { ...cur, ...patch };
      next.search = { ...(cur.search || {}), ...(patch.search || {}) };
      next.version = 1;
      await chrome.storage.local.set({ [KEY]: next });
      return 'ok';
    })()`,
  );
}

async function sendToSearch(msg) {
  return evaluate(
    cdp,
    optsSid,
    `(async () => {
      const tabs = await chrome.tabs.query({ url: 'https://search.bilibili.com/*' });
      const t = tabs[0];
      if (!t) return { error: 'no search tab' };
      try { return await chrome.tabs.sendMessage(t.id, ${JSON.stringify(msg)}); }
      catch (e) { return { error: String(e) }; }
    })()`,
  );
}

const contentState = () => sendToSearch({ type: "BRF_PAGE_STATE" });
const explain = () => sendToSearch({ type: "BRF_EXPLAIN" });

async function searchEval(expr) {
  const target = (await cdp.send("Target.getTargets")).targetInfos.find((t) =>
    t.url.startsWith("https://search.bilibili.com/"),
  );
  if (!target) throw new Error("no search target");
  const a = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  return evaluate(cdp, a.sessionId, expr);
}

const PAGE_STATS = `(() => {
  const hidden = [...document.querySelectorAll('.brf-hidden')];
  const cards = [...document.querySelectorAll('.bili-video-card')];
  const videoCards = cards.filter(c => c.querySelector('a[href*="/video/BV"]'));
  const visibleVideoCards = videoCards.filter(c => !c.closest('.brf-hidden'));
  const hiddenWrappers = hidden.filter(el => !/bili-video-card/.test(String(el.className || '')) && el.querySelector('.bili-video-card')).length;
  const hiddenCards = hidden.filter(el => /bili-video-card/.test(String(el.className || ''))).length;
  const realAdCards = [...document.querySelectorAll('.video-list > *')].filter(el =>
    !el.querySelector('a[href*="/video/BV"]') && el.querySelector('[href*="cm.bilibili.com"], .bili-video-card__stats--ad, .ad-feedback-entry')
  );
  const realAdHidden = realAdCards.filter(el => el.classList.contains('brf-hidden') || el.closest('.brf-hidden')).length;
  const realBanners = [...document.querySelectorAll('.activity-game-list')].filter(el => el.children.length > 0 && !el.hasAttribute('data-brf-fake'));
  const realBannersHidden = realBanners.filter(el => el.classList.contains('brf-hidden')).length;
  return {
    href: location.href,
    cards: cards.length,
    videoCards: videoCards.length,
    visibleVideoCards: visibleVideoCards.length,
    hiddenNodes: hidden.length,
    hiddenWrappers,
    hiddenCards,
    realAdCards: realAdCards.length,
    realAdHidden,
    realBanners: realBanners.length,
    realBannersHidden,
  };
})()`;

async function waitFor(fn, timeout = 15000, gap = 400) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      /* 页面还在加载 */
    }
    await sleep(gap);
  }
  return last;
}

// ---------------------------------------------------------------- 开跑
await newPage(SEARCH_URL);
await sleep(5500);

section("1. 扩展注入搜索页与首屏 SSR 采集");
let st = await waitFor(async () => {
  const s = await contentState();
  return s && s.isSearch && s.scanned > 0 ? s : null;
}, 15000);
check("content script 注入搜索页（isSearch）", !!(st && st.isSearch), JSON.stringify(st));
check("首屏采集到视频卡片候选（scanned > 0）", !!(st && st.scanned > 0), JSON.stringify(st));
check("首屏 __pinia 元数据已到达（hasRelated）", !!(st && st.hasRelated), JSON.stringify(st));

section("2. 标题清洗与标签数据");
const ex1 = await explain();
if (ex1 && Array.isArray(ex1.cards)) {
  const hasEm = ex1.cards.filter((c) => /<\/?em\b/i.test(String(c.title || "")));
  check("标题已去除 <em> 高亮标签", hasEm.length === 0, JSON.stringify(hasEm.slice(0, 2)));
  const badTitle = ex1.cards.filter((c) => String(c.title || "").includes("不感兴趣"));
  check("没有卡片把「不感兴趣」当标题", badTitle.length === 0, JSON.stringify(badTitle.slice(0, 2)));
  const withTags = ex1.cards.filter((c) => typeof c.tagsCount === "number" && c.tagsCount > 0);
  check("搜索卡片自带本地 tags", withTags.length > 0, `${withTags.length}/${ex1.cards.length}`);
  console.log(`      候选 ${ex1.cards.length} 张，含本地 tags ${withTags.length} 张`);
} else {
  check("BRF_EXPLAIN 可用", false, JSON.stringify(ex1).slice(0, 160));
}

section("3. 关闭额外请求时，本地 tag 仍能直接过滤（零请求）");
const sampleTag = await searchEval(`(() => {
  const res = window.__pinia?.searchResponse?.searchAllResponse?.result || [];
  const vid = res.find(g => g.result_type === 'video')?.data || [];
  const counts = new Map();
  for (const v of vid) {
    for (const t of String(v.tag || '').split(/[,，]/).map(s => s.trim()).filter(Boolean)) {
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : '';
})()`);
if (sampleTag) {
  await setSettings({
    enabled: true,
    action: "hide",
    remoteEnabled: true,
    search: { enabled: true, hidePromo: true, remote: false },
    rules: [{ id: "srch_tag", enabled: true, metric: "tagKeyword", op: "contains", value: [sampleTag], value2: "", note: "", presetId: null }],
  });
  await sleep(3000);
  st = await contentState();
  check(`tagKeyword 命中「${sampleTag}」过滤成功`, st && st.filtered > 0, JSON.stringify(st));
  check("search.remote=false 时零额外请求（remoteUsed === 0）", st && (st.remoteUsed || 0) === 0, JSON.stringify(st));
} else {
  skipped("本地 tag 过滤", "未在 __pinia 中取到样本 tag");
}

section("4. 数值规则（播放量）过滤与外层 wrapper 隐藏");
await setSettings({
  rules: [{ id: "srch_view", enabled: true, metric: "view", op: "lt", value: 50000000, value2: "", note: "", presetId: null }],
});
await sleep(3000);
let stats = await searchEval(PAGE_STATS);
st = await contentState();
check("搜索视频卡片被数值规则过滤", st && st.filtered > 0 && stats.visibleVideoCards < stats.videoCards, JSON.stringify({ filtered: st?.filtered, stats }));
check("隐藏的是外层 .col_* wrapper（便于网格补位）", stats.hiddenWrappers > 0, JSON.stringify(stats));

section("5. 商业推广与广告横幅隐藏 / 恢复 / 对照组保护");
if (stats.realAdCards > 0) {
  check("页面真实商业推广卡被隐藏", stats.realAdHidden === stats.realAdCards, `${stats.realAdHidden}/${stats.realAdCards}`);
} else {
  skipped("页面真实商业推广卡被隐藏", "本次搜索未出现网格推广卡");
}
if (stats.realBanners > 0) {
  check("页面真实活动/课程推广横幅被隐藏", stats.realBannersHidden === stats.realBanners, `${stats.realBannersHidden}/${stats.realBanners}`);
} else {
  skipped("页面真实活动/课程推广横幅被隐藏", "本次搜索未出现顶部推广横幅");
}

await setSettings({ rules: [], search: { hidePromo: true } });
await sleep(1500);

const injected = await searchEval(`(() => {
  document.querySelectorAll('[data-brf-fake]').forEach(e => e.remove());
  const grid = document.querySelector('.video-list');
  const pageAll = document.querySelector('.search-page-all > div') || document.querySelector('.search-page-wrapper');
  if (!grid || !pageAll) return { ok: false };

  const fakeAd = document.createElement('div');
  fakeAd.className = 'col_3 col_xs_1_5 col_md_2 col_xl_1_7 mb_x40';
  fakeAd.setAttribute('data-brf-fake', 'grid-ad');
  fakeAd.style.height = '220px';
  fakeAd.innerHTML = '<div class="bili-video-card"><a href="//cm.bilibili.com/cm/api/fees/pc/sync/v2?msg=fake">推广视频</a><span class="bili-video-card__stats--ad"></span></div>';
  grid.appendChild(fakeAd);

  const fakeBanner = document.createElement('div');
  fakeBanner.className = 'activity-game-list i_wrapper search-all-list';
  fakeBanner.setAttribute('data-brf-fake', 'banner');
  fakeBanner.style.height = '120px';
  fakeBanner.innerHTML = '<a href="https://www.bilibili.com/cheese/play/ss999999">推广课程</a>';
  pageAll.insertBefore(fakeBanner, pageAll.firstChild);

  const fakeBangumi = document.createElement('div');
  fakeBangumi.className = 'media-list i_wrapper search-all-list';
  fakeBangumi.setAttribute('data-brf-fake', 'bangumi');
  fakeBangumi.style.height = '120px';
  fakeBangumi.innerHTML = '<a href="https://www.bilibili.com/bangumi/play/ep123456">正版番剧</a>';
  pageAll.insertBefore(fakeBangumi, pageAll.firstChild);

  return { ok: true };
})()`);
check("注入假推广卡、假横幅与番剧对照组", !!(injected && injected.ok), JSON.stringify(injected));
await sleep(2500);

const FAKE_STATE = `(() => [...document.querySelectorAll('[data-brf-fake]')].map(e => ({
  kind: e.getAttribute('data-brf-fake'),
  hidden: e.classList.contains('brf-hidden'),
})))()`;
let fakes = await searchEval(FAKE_STATE);
check("假商业推广卡被隐藏", fakes.some((f) => f.kind === "grid-ad" && f.hidden), JSON.stringify(fakes));
check("假活动推广横幅被隐藏", fakes.some((f) => f.kind === "banner" && f.hidden), JSON.stringify(fakes));
check("番剧对照组不被误藏", fakes.some((f) => f.kind === "bangumi" && !f.hidden), JSON.stringify(fakes));

await setSettings({ search: { hidePromo: false } });
await sleep(2500);
fakes = await searchEval(FAKE_STATE);
check("关闭 hidePromo 后假推广卡与横幅恢复", fakes.length === 3 && fakes.every((f) => !f.hidden), JSON.stringify(fakes));
await searchEval(`document.querySelectorAll('[data-brf-fake]').forEach(e => e.remove()); true`);
await setSettings({ search: { hidePromo: true } });
await sleep(1200);

section("6. 翻页到第 2 页后仍正常过滤且无旧隐藏残影");
await setSettings({
  rules: [{ id: "srch_p2", enabled: true, metric: "duration", op: "lt", value: 60, value2: "", note: "", presetId: null }],
});
await sleep(1500);
const clicked = await searchEval(`(() => {
  const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '2');
  if (btn) { btn.click(); return true; }
  return false;
})()`);
if (clicked) {
  await sleep(4500);
  const p2 = await searchEval(PAGE_STATS);
  const p2State = await contentState();
  check("翻页后 URL 含 page=2", /[?&]page=2\b/.test(p2.href), p2.href);
  check("第 2 页有视频卡片且被扫描", p2.videoCards > 5 && p2State && p2State.scanned > 0, JSON.stringify({ p2, p2State }));
  // 检查没有「可见 bvid 时长 >= 60s 却被旧页状态误藏」的情况
  const p2Explain = await explain();
  if (p2Explain && Array.isArray(p2Explain.cards)) {
    const falseHidden = p2Explain.cards.filter((c) => c.decision === "pass" && c.hiddenByUs === true);
    check("第 2 页无旧隐藏状态残留误藏", falseHidden.length === 0, JSON.stringify(falseHidden.slice(0, 2)));
  }
} else {
  skipped("翻页测试", "未找到第 2 页按钮");
}

section("7. 关闭搜索页总开关 → 恢复；重新开启 → 恢复过滤");
await setSettings({
  rules: [{ id: "srch_all", enabled: true, metric: "view", op: "lt", value: 50000000, value2: "", note: "", presetId: null }],
});
await sleep(2500);
await setSettings({ search: { enabled: false } });
await sleep(2500);
stats = await searchEval(PAGE_STATS);
check("关闭 search.enabled 后被藏节点归零", stats.hiddenNodes === 0, JSON.stringify(stats));
await setSettings({ search: { enabled: true } });
await sleep(2500);
stats = await searchEval(PAGE_STATS);
check("重新开启 search.enabled 后恢复过滤", stats.hiddenNodes > 0, JSON.stringify(stats));

section("8. search.remote=false 时 UP 频率规则不发请求");
await setSettings({
  remoteEnabled: true,
  search: { enabled: true, remote: false },
  rules: [{ id: "srch_up", enabled: true, metric: "upPost24h", op: "gte", value: 1, value2: "", note: "", presetId: null }],
});
await sleep(2500);
st = await contentState();
check("search.remote=false 时 upPost24h 不发请求（remoteUsed === 0）", st && (st.remoteUsed || 0) === 0, JSON.stringify(st));

section("9. 扫描耗时在红线内");
st = await contentState();
check("单次扫描 < 60ms", (st?.lastScanCost ?? 0) < 60, `lastScanCost=${st?.lastScanCost}`);

console.log(`\n全部结束  ${pass} passed, ${fail} failed, ${skip} skipped`);
cleanup();
process.exit(fail ? 1 : 0);
