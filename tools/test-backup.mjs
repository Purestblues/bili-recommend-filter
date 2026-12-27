// 验证「导出到文件 / 从文件导入」真的能用（真实下载目录 + 真实 file input）
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CDP, sleep, fetchJson, evaluate } from "./cdp.mjs";
import { chromeExecutable } from "./chrome.mjs";

const EXT = path.resolve(import.meta.dirname, "..").split(String.fromCharCode(92)).join("/");
const PORT = 9977;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "brf-bk-"));
const downloads = fs.mkdtempSync(path.join(os.tmpdir(), "brf-dl-"));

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

const proc = spawn(
  chromeExecutable(),
  ["--headless=new", "--disable-gpu", "--no-first-run", "--enable-unsafe-extension-debugging",
   `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"],
  { stdio: "ignore" },
);

const cdp = await new CDP((await fetchJson(`http://127.0.0.1:${PORT}/json/version`)).webSocketDebuggerUrl).connect();
await sleep(1500);

// 自动接受 confirm 弹窗
const pendingDialogs = [];
cdp.ws.addEventListener("message", (ev) => {
  let m;
  try {
    m = JSON.parse(ev.data);
  } catch {
    return;
  }
  if (m.method === "Page.javascriptDialogOpening") {
    pendingDialogs.push(m.params.message);
    cdp.send("Page.handleJavaScriptDialog", { accept: true }, m.sessionId).catch(() => {});
  }
});

const { id: extId } = await cdp.send("Extensions.loadUnpacked", { path: EXT });
await sleep(800);
await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads.replace(/\\/g, "/") });

const t = await cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/src/options/options.html` });
const a = await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
const sid = a.sessionId;
await cdp.send("Page.enable", {}, sid);
await cdp.send("Runtime.enable", {}, sid);
await cdp.send("DOM.enable", {}, sid);
await sleep(2000);

// 准备一份有辨识度的配置
const SEED = {
  version: 1,
  enabled: true,
  action: "hide",
  remoteEnabled: true,
  maxRemotePerPage: 33,
  likeRateMinView: 1234,
  rules: [
    { id: "bk1", enabled: true, metric: "duration", op: "lt", value: 45, value2: "", note: "备份测试规则", presetId: null },
    { id: "bk2", enabled: true, metric: "titleKeyword", op: "contains", value: ["备份关键词A", "备份关键词B"], value2: "", note: "", presetId: null },
  ],
  blockedUps: { mids: ["999001"], names: ["黑名单UP测试"] },
  whitelist: { upMids: [], upNames: ["白名单UP测试"], titleKeywords: [], tagKeywords: [] },
  quickButtons: false,
  theme: "dark",
  video: { hidePromo: false, exemptCurrentUp: false },
  home: { enabled: true, remote: true, hide: { bangumi: false, movie: false, manga: false, course: false, live: true, esports: false, ad: false, promo: false } },
  search: { enabled: false, hidePromo: false, remote: true },
  logLimit: 321,
};
await evaluate(cdp, sid, `chrome.storage.local.set({brf_settings: ${JSON.stringify(SEED)}})`);
await sleep(500);
await evaluate(cdp, sid, "location.reload()");
await sleep(2000);

console.log("\n== 1. 导出到文件 ==");
// headless 下浏览器会取消真实下载（这是测试环境限制，不是产品问题），
// 所以这里拦截 URL.createObjectURL + a.click，验证「导出的文件名和内容」都是对的。
// 真实浏览器里 a[download] 是原生能力，不需要任何额外权限。
await evaluate(
  cdp,
  sid,
  `(() => {
    window.__brfDl = null;
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      window.__brfDl = { blob, name: null };
      return origCreate.call(URL, blob);
    };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (window.__brfDl) window.__brfDl.name = this.download;
      return origClick.call(this);
    };
    return true;
  })()`,
);
await evaluate(cdp, sid, `document.querySelector('#btnExportFile').click()`);
await sleep(600);

const dl = await evaluate(
  cdp,
  sid,
  `(async () => {
    const d = window.__brfDl;
    if (!d) return null;
    return { name: d.name, text: await d.blob.text() };
  })()`,
);
let file = null;
check("点击导出产生了下载", !!dl && !!dl.text, JSON.stringify(dl && dl.name));
if (dl) {
  console.log(`      文件名: ${dl.name}`);
  check("文件名带日期", /^bili-recommend-filter-\d{8}\.json$/.test(dl.name || ""), String(dl.name));
  const payload = JSON.parse(dl.text);
  check("导出的是带包装的结构", payload.app === "bili-recommend-filter" && !!payload.settings, Object.keys(payload).join(","));
  const s = payload.settings;
  check("规则条数一致", s.rules.length === 2, String(s.rules?.length));
  check(
    "关键词数组完整",
    JSON.stringify(s.rules[1].value) === JSON.stringify(["备份关键词A", "备份关键词B"]),
    JSON.stringify(s.rules[1].value),
  );
  check("黑名单被导出", s.blockedUps.mids.includes("999001"));
  check("白名单被导出", s.whitelist.upNames.includes("白名单UP测试"));
  check("高级设置被导出", s.maxRemotePerPage === 33 && s.likeRateMinView === 1234 && s.logLimit === 321);

  // 落盘一份，给第 2 步的「从文件导入」用
  file = path.join(downloads, dl.name);
  fs.writeFileSync(file, dl.text, "utf8");
}

console.log("\n== 2. 改掉当前配置，再从文件导入 ==");
await evaluate(cdp, sid, `chrome.storage.local.set({brf_settings: ${JSON.stringify({
  version: 1, enabled: true, action: "remove", remoteEnabled: false, maxRemotePerPage: 1,
  likeRateMinView: 1, rules: [], blockedUps: { mids: [], names: [] },
  whitelist: { upMids: [], upNames: [], titleKeywords: [], tagKeywords: [] },
  quickButtons: true, logLimit: 20,
})}})`);
await sleep(400);
await evaluate(cdp, sid, "location.reload()");
await sleep(2000);

const { root } = await cdp.send("DOM.getDocument", {}, sid);
const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" }, sid);
check("找到 file input", !!nodeId, String(nodeId));
await cdp.send("DOM.setFileInputFiles", { files: [file.replace(/\\/g, "/")], nodeId }, sid);
await sleep(1500);

const after = await evaluate(
  cdp,
  sid,
  `(async () => {
    const g = await chrome.storage.local.get('brf_settings');
    const s = g.brf_settings;
    return { rules: s.rules.length, kw: (s.rules.find(r => r.metric === 'titleKeyword') || {}).value, mid: s.blockedUps.mids, wl: s.whitelist.upNames, max: s.maxRemotePerPage, log: s.logLimit };
  })()`,
);
console.log(`      导入后: ${JSON.stringify(after).slice(0, 200)}`);
check("规则被恢复", after.rules === 2, String(after.rules));
check("关键词被恢复", JSON.stringify(after.kw) === JSON.stringify(["备份关键词A", "备份关键词B"]), JSON.stringify(after.kw));
check("黑名单被恢复", after.mid.includes("999001"));
check("白名单被恢复", after.wl.includes("白名单UP测试"));
check("高级设置被恢复", after.max === 33 && after.log === 321, `${after.max}/${after.log}`);
check("导入时弹了确认框", pendingDialogs.some((d) => d.includes("覆盖当前全部配置")), pendingDialogs.join(" | ").slice(0, 100));

console.log("\n== 3. 导入非法文件要被拒绝 ==");
const badFile = path.join(downloads, "bad.json");
fs.writeFileSync(badFile, JSON.stringify({ hello: "world" }), "utf8");
const before3 = await evaluate(cdp, sid, `(async () => (await chrome.storage.local.get('brf_settings')).brf_settings.rules.length)()`);
await cdp.send("DOM.setFileInputFiles", { files: [badFile.replace(/\\/g, "/")], nodeId }, sid);
await sleep(1200);
const after3 = await evaluate(cdp, sid, `(async () => (await chrome.storage.local.get('brf_settings')).brf_settings.rules.length)()`);
check("非法文件不会清空现有配置", after3 === before3, `${before3} → ${after3}`);

console.log("\n== 4. 文本框导出 / 导入 ==");
await evaluate(cdp, sid, `document.querySelector('#btnExport').click()`);
await sleep(300);
const boxText = await evaluate(cdp, sid, `document.querySelector('#jsonBox').value`);
check("文本框里有 JSON", typeof boxText === "string" && boxText.includes("bili-recommend-filter"), String(boxText).slice(0, 40));

console.log("\n== 5. 全量个性化配置均被导出与恢复 ==");
const fullPrefs = await evaluate(
  cdp,
  sid,
  `(async () => {
    const s = (await chrome.storage.local.get('brf_settings')).brf_settings;
    return {
      theme: s.theme,
      quickButtons: s.quickButtons,
      videoHidePromo: s.video?.hidePromo,
      homeLive: s.home?.hide?.live,
      searchEnabled: s.search?.enabled,
      searchRemote: s.search?.remote,
    };
  })()`,
);
check(
  "全部个性化配置（主题/快捷按钮/播放页/主站/搜索页）完整恢复",
  fullPrefs.theme === "dark" &&
    fullPrefs.quickButtons === false &&
    fullPrefs.videoHidePromo === false &&
    fullPrefs.homeLive === true &&
    fullPrefs.searchEnabled === false &&
    fullPrefs.searchRemote === true,
  JSON.stringify(fullPrefs),
);

console.log("\n== 6. 包含云同步账号时强制密码加密导出与解密导入 ==");
await evaluate(
  cdp,
  sid,
  `(async () => {
    await chrome.runtime.sendMessage({
      type: 'SYNC_SAVE',
      enabled: true,
      provider: 's3',
      syncPrefs: true,
      url: 'https://dav.bk.invalid/',
      user: 'bk-user',
      pass: 'DAV_SECRET_111',
      dir: 'bk-dir',
      s3: {
        endpoint: 'https://r2.bk.invalid',
        region: 'auto',
        bucket: 'bk-bucket',
        prefix: 'bk-prefix',
        accessKeyId: 'BK_AK',
        secretAccessKey: 'S3_SECRET_222',
        pathStyle: true,
      },
    });
  })()`,
);
await sleep(300);

// 切到云同步与备份页
await evaluate(cdp, sid, `document.querySelector('[data-tab="sync"]').click()`);
await sleep(200);

// 勾选「包含云同步账号」→ 应强制勾选并锁定加密
await evaluate(
  cdp,
  sid,
  `(() => {
    const inc = document.querySelector('#exportIncludeSync');
    inc.checked = true;
    inc.dispatchEvent(new Event('change', { bubbles: true }));
  })()`,
);
await sleep(150);
const lockState = await evaluate(
  cdp,
  sid,
  `({
    encChecked: document.querySelector('#exportEncrypt').checked,
    encDisabled: document.querySelector('#exportEncrypt').disabled,
    pwdHidden: document.querySelector('#exportPwdBox').hidden,
  })`,
);
check(
  "勾选包含账号后强制开启并锁定加密选项",
  lockState.encChecked === true && lockState.encDisabled === true && lockState.pwdHidden === false,
  JSON.stringify(lockState),
);

// 重新挂上导出下载拦截（第 2 步 reload 后原拦截已被清掉）
await evaluate(
  cdp,
  sid,
  `(() => {
    window.__brfDl = null;
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      window.__brfDl = { blob, name: null };
      return origCreate.call(URL, blob);
    };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (window.__brfDl) window.__brfDl.name = this.download;
      return origClick.call(this);
    };
    return true;
  })()`,
);

// 不填密码时应拒绝导出
await evaluate(cdp, sid, `window.__brfDl = null; document.querySelector('#btnExportFile').click()`);
await sleep(300);
const blockedNoPwd = await evaluate(
  cdp,
  sid,
  `({ dl: window.__brfDl, msg: document.querySelector('#exportMsg').textContent })`,
);
check("未设置密码时阻止导出含账号数据包", blockedNoPwd.dl === null && /密码/.test(blockedNoPwd.msg), JSON.stringify(blockedNoPwd));

// 设置密码并导出加密包
await evaluate(
  cdp,
  sid,
  `(() => {
    document.querySelector('#exportPassword').value = 'MyBackupPwd!88';
    document.querySelector('#exportPasswordConfirm').value = 'MyBackupPwd!88';
    window.__brfDl = null;
    document.querySelector('#btnExportFile').click();
  })()`,
);
await sleep(2200);
const encDl = await evaluate(
  cdp,
  sid,
  `(async () => window.__brfDl ? { name: window.__brfDl.name, text: await window.__brfDl.blob.text() } : null)()`,
);
check("加密导出生成 .encrypted.json 文件", !!encDl && /\.encrypted\.json$/.test(encDl.name || ""), JSON.stringify(encDl?.name));
check("加密导出包内绝无明文密钥", !!encDl && !encDl.text.includes("DAV_SECRET_111") && !encDl.text.includes("S3_SECRET_222"));

const encFile = path.join(downloads, encDl.name);
fs.writeFileSync(encFile, encDl.text, "utf8");

// 清空本地设置与云同步账号
await evaluate(
  cdp,
  sid,
  `(async () => {
    await chrome.storage.local.set({
      brf_settings: { version: 1, enabled: true, action: 'hide', rules: [], theme: 'light', blockedUps: { mids: [], names: [] }, whitelist: { upMids: [], upNames: [], titleKeywords: [], tagKeywords: [] } },
      brf_sync: { enabled: false, provider: 'webdav', url: '', user: '', pass: '', s3: {} },
    });
  })()`,
);
await sleep(200);

// 导入加密文件 → 触发页内密码弹窗
await cdp.send("DOM.setFileInputFiles", { files: [encFile.replace(/\\/g, "/")], nodeId }, sid);
await sleep(400);
const modalOpen = await evaluate(cdp, sid, `document.querySelector('#pwdModal').hidden === false`);
check("导入加密包弹出页内密码输入框", modalOpen === true);

// 先输入错误密码 → 拒绝并提示重试，本地配置仍为空
await evaluate(
  cdp,
  sid,
  `(() => {
    document.querySelector('#pwdModalInput').value = 'WrongPwd!';
    document.querySelector('#pwdModalOk').click();
  })()`,
);
await sleep(900);
const afterWrong = await evaluate(
  cdp,
  sid,
  `(async () => ({
    modalStillOpen: document.querySelector('#pwdModal').hidden === false,
    err: document.querySelector('#pwdModalError').textContent,
    rules: (await chrome.storage.local.get('brf_settings')).brf_settings.rules.length,
  }))()`,
);
check(
  "错误密码被拦截且保持弹窗可重试、不破坏配置",
  afterWrong.modalStillOpen === true && /密码|损坏/.test(afterWrong.err) && afterWrong.rules === 0,
  JSON.stringify(afterWrong),
);

// 再输入正确密码 → 完整恢复配置与云同步账号
await evaluate(
  cdp,
  sid,
  `(() => {
    document.querySelector('#pwdModalInput').value = 'MyBackupPwd!88';
    document.querySelector('#pwdModalOk').click();
  })()`,
);
await sleep(1600);
const afterRight = await evaluate(
  cdp,
  sid,
  `(async () => {
    const g = await chrome.storage.local.get(['brf_settings', 'brf_sync']);
    return {
      rules: g.brf_settings.rules.length,
      theme: g.brf_settings.theme,
      provider: g.brf_sync?.provider,
      davPass: g.brf_sync?.pass,
      s3Secret: g.brf_sync?.s3?.secretAccessKey,
    };
  })()`,
);
check(
  "正确密码解密并完整恢复全部配置与 WebDAV/S3 账号",
  afterRight.rules === 2 &&
    afterRight.theme === "dark" &&
    afterRight.provider === "s3" &&
    afterRight.davPass === "DAV_SECRET_111" &&
    afterRight.s3Secret === "S3_SECRET_222",
  JSON.stringify(afterRight),
);

console.log(`\n${fail === 0 ? "全部通过" : `${fail} 项失败`}  (${pass} passed, ${fail} failed)`);
cdp.close();
proc.kill("SIGKILL");
process.exit(fail === 0 ? 0 : 1);
