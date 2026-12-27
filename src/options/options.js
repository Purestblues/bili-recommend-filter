import { METRICS, METRIC_GROUPS, operatorsFor, metricKind, isRemoteMetric } from "../lib/metrics.js";
import { PRESETS, presetToRules } from "../lib/presets.js";
import {
  readSettings,
  writeSettings,
  normalizeSettings,
  readStats,
  writeStats,
  readLog,
  writeLog,
  HOME_CATEGORIES,
} from "../lib/defaults.js";
import { formatRule, splitKeywordInput, displayKeyword, hasSpace, hasPunct, normalizeKeyword } from "../lib/rules.js";
import { buildExportEnvelope, decryptJson, isEncryptedBackup } from "../lib/crypto.js";
import { s3OriginPattern } from "../lib/s3.js";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

let settings = normalizeSettings(null);
let saveTimer = null;

// ------------------------------------------------------------------ 保存
let dirty = false;

function markDirty() {
  if (dirty) return;
  dirty = true;
  updateSaveUI();
}

function updateSaveUI() {
  const btn = $("#saveNow");
  const st = $("#saveState");
  if (btn) btn.classList.toggle("is-dirty", dirty);
  if (st && dirty) {
    st.textContent = "有未保存的修改";
    st.classList.add("is-warn", "is-on");
    st.classList.remove("is-ok");
  }
}

/** 把内存里的设置真正写进 storage。绝不把 writeSettings 返回值赋回 settings（防引用脱钩） */
async function flushSave(showToast) {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!dirty) {
    if (showToast) flashSaved("已是最新");
    return false;
  }
  selfWriteUntil = Date.now() + 2000;
  await writeSettings(settings);
  dirty = false;
  updateSaveUI();
  flashSaved(showToast ? "已保存并立即生效" : "已保存");
  return true;
}

function scheduleSave() {
  markDirty();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => flushSave(), 250);
}

// ------------------------------------------------------------------ 外部变更同步
let selfWriteUntil = 0;
let pendingRefresh = false;

function isEditingInPage() {
  const ae = document.activeElement;
  if (!ae) return false;
  if (ae.tagName !== "INPUT" && ae.tagName !== "TEXTAREA") return false;
  return !!ae.closest(".panel.is-active");
}

function refreshFromStorage(reason) {
  if (dirty) return;
  if (isEditingInPage()) {
    pendingRefresh = true;
    return;
  }
  pendingRefresh = false;
  readSettings().then((next) => {
    if (dirty) return;
    if (JSON.stringify(next) === JSON.stringify(settings)) return;
    settings = next;
    renderAll();
    flashSaved(reason ? `已同步：${reason}` : "已同步");
  });
}

function initExternalSync() {
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes["brf_settings"]) return;
      if (Date.now() < selfWriteUntil) return;
      refreshFromStorage("配置已更新");
    });
  } catch {
    /* 环境不支持时忽略 */
  }

  document.addEventListener(
    "focusout",
    () => {
      if (!pendingRefresh) return;
      setTimeout(() => {
        if (!isEditingInPage()) refreshFromStorage("配置已更新");
      }, 200);
    },
    true,
  );

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushSave();
      return;
    }
    refreshFromStorage();
  });

  window.addEventListener("pagehide", () => {
    if (dirty) flushSave();
  });
  window.addEventListener("beforeunload", () => {
    if (dirty) flushSave();
  });
}

function flashSaved(text) {
  const el = $("#saveState");
  if (!el) return;
  el.textContent = text || "已保存";
  el.classList.remove("is-warn");
  el.classList.add("is-ok");
  clearTimeout(el._t);
  el._t = setTimeout(() => {
    if (!dirty) {
      el.textContent = "已保存";
      el.classList.remove("is-ok");
    }
  }, 1800);
}

// ------------------------------------------------------------------ 导航与主题

const PAGE_META = {
  rules: { title: "过滤策略", sub: "管理规则表、批量关键词与预设规则包，三者共享同一份规则数据" },
  lists: { title: "黑白名单", sub: "白名单最高优先级放行，黑名单汇总已屏蔽的 UP 主" },
  pages: { title: "生效页面", sub: "统一控制播放页、主站首页与搜索页的过滤开关与页面专属行为" },
  sync: { title: "云同步与备份", sub: "多端云同步（WebDAV / S3）、云端历史快照与本地加密导入导出" },
  advanced: { title: "行为与高级", sub: "控制隐藏动作、请求预算、主题与日志保留策略" },
  log: { title: "命中日志", sub: "最近被过滤的视频记录与汇总统计" },
};

function activateTab(key) {
  if (!PAGE_META[key]) return;
  $$(".tab").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === key));
  $$(".panel").forEach((p) => p.classList.toggle("is-active", p.id === `panel-${key}`));
  const meta = PAGE_META[key];
  if (meta) {
    if ($("#pageTitle")) $("#pageTitle").textContent = meta.title;
    if ($("#pageSub")) $("#pageSub").textContent = meta.sub;
  }
  if (key === "log") renderLog();
}

function initTabs() {
  for (const btn of $$(".tab")) {
    btn.addEventListener("click", () => {
      activateTab(btn.dataset.tab);
    });
  }
  const hash = String(location.hash || "").replace(/^#/, "");
  if (hash === "advanced-update") {
    activateTab("advanced");
    requestAnimationFrame(() => {
      $("#updateCard")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  } else if (PAGE_META[hash]) {
    activateTab(hash);
  }
}

function initSubTabs() {
  for (const btn of $$("#ruleSubTabs .seg-btn")) {
    btn.addEventListener("click", () => {
      const sub = btn.dataset.sub;
      $$("#ruleSubTabs .seg-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
      $$(".sub-panel").forEach((p) => p.classList.toggle("is-active", p.id === `sub-${sub}`));
    });
  }
}

function applyTheme(mode) {
  const m = ["auto", "light", "dark"].includes(mode) ? mode : "auto";
  if (m === "auto") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", m);
  }
  for (const btn of $$("#themeTrack .theme-btn")) {
    btn.classList.toggle("is-active", btn.dataset.themeOpt === m);
  }
  const sel = $("#themeSelect");
  if (sel && sel.value !== m) sel.value = m;
}

function initTheme() {
  for (const btn of $$("#themeTrack .theme-btn")) {
    btn.addEventListener("click", () => {
      settings.theme = btn.dataset.themeOpt || "auto";
      applyTheme(settings.theme);
      scheduleSave();
    });
  }
}

// ------------------------------------------------------------ 关键词工具
const KW_METRICS = { title: "titleKeyword", up: "upKeyword", tag: "tagKeyword" };

function splitWords(text) {
  return String(text || "")
    .split(/[\n,，、;；|]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((v, i, arr) => arr.indexOf(v) === i);
}

function splitKeywordLines(text) {
  const out = [];
  for (const piece of String(text || "").split(/[\n\r,，、;；|]/)) {
    const w = normalizeKeyword(piece);
    if (w === "") continue;
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

function findKeywordRule(metric) {
  return settings.rules.find((r) => r.metric === metric && r.op === "contains");
}

function getWords(metric) {
  const rule = findKeywordRule(metric);
  if (!rule) return [];
  return Array.isArray(rule.value) ? rule.value : splitWords(rule.value);
}

function setWords(metric, words) {
  const rule = findKeywordRule(metric);
  if (!words.length) {
    if (rule) settings.rules = settings.rules.filter((r) => r !== rule);
  } else if (rule) {
    rule.value = words;
  } else {
    settings.rules.push({
      id: `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      enabled: true,
      metric,
      op: "contains",
      value: words,
      value2: "",
      note: "",
      presetId: null,
    });
  }
}

// ------------------------------------------------------------------ 规则表
function renderRules() {
  const tbody = $("#ruleRows");
  tbody.innerHTML = "";
  const rules = settings.rules;
  $("#rulesEmpty").style.display = rules.length ? "none" : "block";

  rules.forEach((rule) => {
    const tr = document.createElement("tr");
    if (rule.enabled === false) tr.classList.add("is-off");

    const tdOn = document.createElement("td");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = rule.enabled !== false;
    cb.addEventListener("change", () => {
      rule.enabled = cb.checked;
      tr.classList.toggle("is-off", !cb.checked);
      scheduleSave();
    });
    tdOn.appendChild(cb);
    tr.appendChild(tdOn);

    const tdMetric = document.createElement("td");
    const selMetric = document.createElement("select");
    for (const group of METRIC_GROUPS) {
      const og = document.createElement("optgroup");
      og.label = group;
      for (const m of Object.values(METRICS)) {
        if (m.group !== group) continue;
        const opt = document.createElement("option");
        opt.value = m.key;
        opt.textContent = m.label + (m.remote ? " ⚡" : "");
        if (m.key === rule.metric) opt.selected = true;
        og.appendChild(opt);
      }
      selMetric.appendChild(og);
    }
    selMetric.addEventListener("change", () => {
      rule.metric = selMetric.value;
      rule.op = operatorsFor(rule.metric)[0].key;
      rule.value = metricKind(rule.metric) === "keyword" ? [] : "";
      rule.value2 = "";
      scheduleSave();
      renderRules();
    });
    const metricWrap = document.createElement("div");
    metricWrap.className = "value-cell";
    metricWrap.appendChild(selMetric);
    if (isRemoteMetric(rule.metric)) {
      const tag = document.createElement("span");
      tag.className = "tag-remote";
      tag.textContent = rule.metric === "tagKeyword" ? "搜索免请求" : "额外请求";
      metricWrap.appendChild(tag);
    }
    tdMetric.appendChild(metricWrap);
    tr.appendChild(tdMetric);

    const tdOp = document.createElement("td");
    const selOp = document.createElement("select");
    for (const op of operatorsFor(rule.metric)) {
      const opt = document.createElement("option");
      opt.value = op.key;
      opt.textContent = `${op.label} ${op.symbol}`;
      if (op.key === rule.op) opt.selected = true;
      selOp.appendChild(opt);
    }
    selOp.addEventListener("change", () => {
      rule.op = selOp.value;
      scheduleSave();
      renderRules();
    });
    tdOp.appendChild(selOp);
    tr.appendChild(tdOp);

    const tdValue = document.createElement("td");
    const wrap = document.createElement("div");
    wrap.className = "value-cell";

    if (metricKind(rule.metric) === "keyword") {
      const input = document.createElement("input");
      input.type = "text";
      input.placeholder = "多个词用逗号分隔，例如：AI批量, 日更";
      input.value = Array.isArray(rule.value) ? rule.value.join(", ") : String(rule.value || "");
      const cellHint = document.createElement("div");
      cellHint.className = "cell-hint";
      const refreshHint = () => {
        const words = Array.isArray(rule.value) ? rule.value : [];
        const spaceCount = words.filter((w) => hasSpace(w)).length;
        const punctCount = words.filter((w) => hasPunct(w)).length;
        const parts = [];
        if (spaceCount) {
          parts.push(`${spaceCount} 个含空格：${words.filter((w) => hasSpace(w)).map(displayKeyword).join("、")}`);
        }
        if (punctCount) parts.push(`${punctCount} 个含标点，容易误伤`);
        cellHint.textContent = parts.join("；");
        cellHint.style.display = parts.length ? "block" : "none";
      };
      refreshHint();
      input.addEventListener("change", () => {
        rule.value = splitKeywordInput(input.value);
        input.value = rule.value.join(", ");
        refreshHint();
        scheduleSave();
      });
      wrap.appendChild(input);
      wrap.appendChild(cellHint);
    } else {
      const unit = METRICS[rule.metric]?.unit || "";
      const inp = document.createElement("input");
      inp.type = "number";
      inp.step = "any";
      inp.value = rule.value ?? "";
      inp.addEventListener("change", () => {
        rule.value = inp.value === "" ? "" : Number(inp.value);
        scheduleSave();
      });
      wrap.appendChild(inp);

      if (rule.op === "between") {
        const span = document.createElement("span");
        span.className = "unit";
        span.textContent = "~";
        wrap.appendChild(span);
        const inp2 = document.createElement("input");
        inp2.type = "number";
        inp2.step = "any";
        inp2.value = rule.value2 ?? "";
        inp2.addEventListener("change", () => {
          rule.value2 = inp2.value === "" ? "" : Number(inp2.value);
          scheduleSave();
        });
        wrap.appendChild(inp2);
      }

      if (unit) {
        const u = document.createElement("span");
        u.className = "unit";
        u.textContent = unit;
        wrap.appendChild(u);
      }
    }
    tdValue.appendChild(wrap);
    tr.appendChild(tdValue);

    const tdNote = document.createElement("td");
    const note = document.createElement("input");
    note.type = "text";
    note.placeholder = "备注";
    note.value = rule.note || "";
    note.addEventListener("change", () => {
      rule.note = note.value;
      scheduleSave();
    });
    tdNote.appendChild(note);
    tr.appendChild(tdNote);

    const tdDel = document.createElement("td");
    const del = document.createElement("button");
    del.className = "icon-btn";
    del.title = "删除这条规则";
    del.textContent = "✕";
    del.addEventListener("click", () => {
      settings.rules = settings.rules.filter((r) => r.id !== rule.id);
      scheduleSave();
      renderRules();
      renderKeywords();
    });
    tdDel.appendChild(del);
    tr.appendChild(tdDel);

    tbody.appendChild(tr);
  });
}

// -------------------------------------------------------------- 关键词面板
function renderKeywordHints(id, words) {
  const countEl = $(`#${id}Count`);
  const box = $(`#${id}Preview`);
  const spaceWords = words.filter((w) => hasSpace(w));
  const punctWords = words.filter((w) => hasPunct(w));

  if (countEl) {
    let text = `${words.length} 个词`;
    if (spaceWords.length) text += ` · ${spaceWords.length} 个含空格`;
    if (punctWords.length) text += ` · ${punctWords.length} 个含标点`;
    countEl.textContent = text;
  }
  if (!box) return;
  box.innerHTML = "";
  if (!spaceWords.length && !punctWords.length) {
    box.style.display = "none";
    return;
  }
  box.style.display = "flex";
  for (const w of spaceWords) {
    const chip = document.createElement("span");
    chip.className = "kw-chip";
    chip.textContent = displayKeyword(w);
    box.appendChild(chip);
  }
  for (const w of punctWords) {
    const chip = document.createElement("span");
    chip.className = "kw-chip kw-chip--warn";
    chip.textContent = w;
    chip.title = "含标点，容易大范围误伤";
    box.appendChild(chip);
  }
}

function renderKeywords() {
  const map = { kwTitle: KW_METRICS.title, kwUp: KW_METRICS.up, kwTag: KW_METRICS.tag };
  for (const [id, metric] of Object.entries(map)) {
    const ta = $(`#${id}`);
    const words = getWords(metric);
    ta.value = words.join("\n");
    renderKeywordHints(id, words);
  }
}

function initKeywords() {
  const map = { kwTitle: KW_METRICS.title, kwUp: KW_METRICS.up, kwTag: KW_METRICS.tag };
  for (const [id, metric] of Object.entries(map)) {
    const ta = $(`#${id}`);
    ta.addEventListener("change", () => {
      const words = splitKeywordLines(ta.value);
      setWords(metric, words);
      ta.value = words.join("\n");
      renderKeywordHints(id, words);
      scheduleSave();
      renderRules();
    });
  }
}

// ------------------------------------------------------------------ 名单
function renderLists() {
  $("#wlMids").value = (settings.whitelist.upMids || []).join("\n");
  $("#wlNames").value = (settings.whitelist.upNames || []).join("\n");
  $("#wlTitles").value = (settings.whitelist.titleKeywords || []).join("\n");
  $("#wlTags").value = (settings.whitelist.tagKeywords || []).join("\n");
  $("#blMids").value = (settings.blockedUps?.mids || []).join("\n");
  $("#blNames").value = (settings.blockedUps?.names || []).join("\n");
}

function initLists() {
  const bind = (id, get, set) => {
    const ta = $(`#${id}`);
    ta.addEventListener("change", () => {
      set(splitWords(ta.value));
      ta.value = get().join("\n");
      scheduleSave();
    });
  };
  bind("wlMids", () => settings.whitelist.upMids, (v) => (settings.whitelist.upMids = v));
  bind("wlNames", () => settings.whitelist.upNames, (v) => (settings.whitelist.upNames = v));
  bind("wlTitles", () => settings.whitelist.titleKeywords, (v) => (settings.whitelist.titleKeywords = v));
  bind("wlTags", () => settings.whitelist.tagKeywords, (v) => (settings.whitelist.tagKeywords = v));
  bind("blMids", () => settings.blockedUps.mids, (v) => (settings.blockedUps.mids = v));
  bind("blNames", () => settings.blockedUps.names, (v) => (settings.blockedUps.names = v));
}

// ------------------------------------------------------------------ 预设
function renderPresets() {
  const grid = $("#presetGrid");
  grid.innerHTML = "";
  for (const preset of PRESETS) {
    const card = document.createElement("div");
    card.className = "preset-card";

    const h3 = document.createElement("h3");
    h3.textContent = preset.name;
    card.appendChild(h3);

    const p = document.createElement("p");
    p.className = "summary";
    p.textContent = preset.summary;
    card.appendChild(p);

    const tags = document.createElement("div");
    tags.className = "preset-tags";
    for (const t of preset.tags) {
      const s = document.createElement("span");
      s.textContent = t;
      tags.appendChild(s);
    }
    card.appendChild(tags);

    const ul = document.createElement("ul");
    ul.className = "preset-rules";
    for (const r of preset.rules) {
      const li = document.createElement("li");
      li.textContent = formatRule({ ...r, id: "x" });
      ul.appendChild(li);
    }
    card.appendChild(ul);

    const row = document.createElement("div");
    row.className = "row";
    const btn = document.createElement("button");
    btn.className = "btn btn-primary btn-mini";
    btn.textContent = "导入这些规则";
    btn.addEventListener("click", () => {
      const sig = (r) => `${r.metric}|${r.op}|${JSON.stringify(r.value)}`;
      const existing = new Set(settings.rules.map(sig));
      let added = 0;
      for (const r of presetToRules(preset)) {
        if (existing.has(sig(r))) continue;
        settings.rules.push({ ...r, id: `${r.id}_${Math.random().toString(36).slice(2, 6)}` });
        added++;
      }
      scheduleSave();
      renderRules();
      renderKeywords();
      btn.textContent = added ? `已导入 ${added} 条` : "已存在，未重复导入";
      setTimeout(() => (btn.textContent = "导入这些规则"), 1600);
    });
    row.appendChild(btn);
    card.appendChild(row);
    grid.appendChild(card);
  }
}

// ------------------------------------------------------------------ 密码弹窗
function promptPasswordModal({
  title = "输入解密密码",
  desc = "此备份包已加密，请输入导出时设置的密码。",
  error = "",
} = {}) {
  return new Promise((resolve) => {
    const backdrop = $("#pwdModal");
    const titleEl = $("#pwdModalTitle");
    const descEl = $("#pwdModalDesc");
    const input = $("#pwdModalInput");
    const errEl = $("#pwdModalError");
    const btnCancel = $("#pwdModalCancel");
    const btnOk = $("#pwdModalOk");

    titleEl.textContent = title;
    descEl.textContent = desc;
    input.value = "";
    errEl.textContent = error;
    backdrop.hidden = false;
    setTimeout(() => input.focus(), 20);

    const finish = (val) => {
      backdrop.hidden = true;
      btnOk.onclick = null;
      btnCancel.onclick = null;
      input.onkeydown = null;
      resolve(val);
    };

    const submit = () => {
      if (!input.value) {
        errEl.textContent = "密码不能为空";
        input.focus();
        return;
      }
      finish(input.value);
    };

    btnOk.onclick = submit;
    btnCancel.onclick = () => finish(null);
    input.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      }
    };
  });
}

// ---------------------------------------------------------- 备份 / 加密导入导出
function setExportMsg(text, ok = false) {
  const el = $("#exportMsg");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("is-ok", ok);
}

function updateExportOptionsUI() {
  const inc = $("#exportIncludeSync")?.checked === true;
  const encBox = $("#exportEncrypt");
  const encLabel = $("#exportEncryptLabel");
  const lockHint = $("#exportEncryptLockHint");
  const pwdBox = $("#exportPwdBox");

  if (inc) {
    if (encBox) {
      encBox.checked = true;
      encBox.disabled = true;
    }
    if (encLabel) encLabel.classList.add("is-locked");
    if (lockHint) lockHint.hidden = false;
  } else {
    if (encBox) encBox.disabled = false;
    if (encLabel) encLabel.classList.remove("is-locked");
    if (lockHint) lockHint.hidden = true;
  }
  const needPwd = inc || encBox?.checked === true;
  if (pwdBox) pwdBox.hidden = !needPwd;
  setExportMsg("");
}

async function buildCurrentExport() {
  const includeSyncAccount = $("#exportIncludeSync")?.checked === true;
  const encrypt = includeSyncAccount || $("#exportEncrypt")?.checked === true;
  const password = $("#exportPassword")?.value || "";
  const confirmPwd = $("#exportPasswordConfirm")?.value || "";

  if (encrypt) {
    if (!password) {
      setExportMsg(includeSyncAccount ? "包含云同步账号信息时必须设置加密密码" : "请先设置加密密码");
      $("#exportPassword")?.focus();
      return null;
    }
    if (password !== confirmPwd) {
      setExportMsg("两次输入的密码不一致，请重新确认");
      $("#exportPasswordConfirm")?.focus();
      return null;
    }
  }

  let syncAccount = null;
  if (includeSyncAccount) {
    const res = await ask("SYNC_EXPORT_ACCOUNT");
    if (!res?.ok || !res.account) {
      setExportMsg("读取云同步账号信息失败，已取消导出");
      return null;
    }
    syncAccount = res.account;
  }

  const envelope = await buildExportEnvelope({
    settings,
    syncAccount,
    includeSyncAccount,
    encrypt,
    password,
  });
  setExportMsg(encrypt ? "已生成加密备份包" : "已生成配置备份包", true);
  return {
    text: JSON.stringify(envelope, null, 2),
    encrypted: encrypt,
    includesCredentials: includeSyncAccount,
  };
}

/** 解密并导入（支持明文或加密 JSON，也支持恢复云同步账号） */
async function handleImportRawText(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("文件内容不是有效的 JSON");
  }

  let inner = parsed;
  let wasEncrypted = false;
  if (isEncryptedBackup(parsed)) {
    wasEncrypted = true;
    const desc = parsed.includesCredentials
      ? "此备份包包含云同步账号与密钥（已加密），请输入导出时设置的密码。"
      : "此备份包已加密，请输入导出时设置的密码。";
    let decrypted = null;
    let lastError = "";
    while (!decrypted) {
      const pwd = await promptPasswordModal({ title: "输入解密密码", desc, error: lastError });
      if (pwd === null) return null; // 用户取消
      try {
        decrypted = await decryptJson(parsed, pwd);
      } catch (err) {
        lastError = err.message || "密码错误或备份文件已损坏，请重试";
      }
    }
    inner = decrypted;
  }

  const rawSettings = inner && inner.settings ? inner.settings : inner;
  const syncAccount = inner && inner.syncAccount && typeof inner.syncAccount === "object" ? inner.syncAccount : null;
  if (!rawSettings || typeof rawSettings !== "object") throw new Error("文件内容不是有效的 JSON 对象");
  if (!Array.isArray(rawSettings.rules)) throw new Error("文件里没有找到规则列表（rules）");

  const next = normalizeSettings(rawSettings);
  const parts = [
    `${next.rules.length} 条规则`,
    `${(next.whitelist.upNames || []).length} 个白名单 UP`,
    `${(next.blockedUps.mids || []).length} 个黑名单 UP`,
    "全部页面与高级偏好",
  ];
  if (syncAccount) parts.push("云同步账号配置（WebDAV / S3）");
  const msg = `将导入 ${parts.join("、")}。\n\n这会覆盖当前全部配置，确定吗？`;
  if (!confirm(msg)) return null;

  settings = next;
  dirty = true;
  await flushSave();
  renderAll();

  if (syncAccount) {
    const saved = await ask("SYNC_SAVE", syncAccount);
    if (saved?.ok) {
      syncConfig = saved.config;
      syncFieldsFromConfig(syncConfig);
      renderSyncStatus("已导入云同步账号配置。若在新设备使用，请点击「保存并测试」完成浏览器授权。");
    }
  }
  const suffix = syncAccount ? "，并已导入云同步账号（在新设备使用请点「保存并测试」授权）" : "";
  setExportMsg(`${wasEncrypted ? "解密并" : ""}导入成功，共 ${next.rules.length} 条规则`, true);
  return { count: next.rules.length, suffix, hasSync: !!syncAccount };
}

function initBackup() {
  $("#exportIncludeSync")?.addEventListener("change", updateExportOptionsUI);
  $("#exportEncrypt")?.addEventListener("change", updateExportOptionsUI);
  updateExportOptionsUI();

  $("#btnExportFile").addEventListener("click", async () => {
    try {
      const built = await buildCurrentExport();
      if (!built) return;
      const blob = new Blob([built.text], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
      const a = document.createElement("a");
      a.href = url;
      a.download = built.encrypted
        ? `bili-recommend-filter-${stamp}.encrypted.json`
        : `bili-recommend-filter-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      setExportMsg(`导出失败：${err.message}`);
    }
  });

  $("#btnImportFile").addEventListener("click", () => $("#fileInput").click());
  $("#fileInput").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = await handleImportRawText(text);
      if (res !== null) alert(`导入成功，共 ${res.count} 条规则${res.suffix}。`);
    } catch (err) {
      setExportMsg(`导入失败：${err.message}`);
      alert(`导入失败：${err.message}`);
    } finally {
      e.target.value = "";
    }
  });

  $("#btnExport").addEventListener("click", async () => {
    try {
      const built = await buildCurrentExport();
      if (!built) return;
      $("#jsonBox").value = built.text;
    } catch (err) {
      setExportMsg(`导出失败：${err.message}`);
    }
  });

  $("#btnImport").addEventListener("click", async () => {
    const text = $("#jsonBox").value.trim();
    if (!text) return;
    try {
      const res = await handleImportRawText(text);
      if (res !== null) {
        $("#jsonBox").value = "";
        alert(`导入成功，共 ${res.count} 条规则${res.suffix}。`);
      }
    } catch (err) {
      setExportMsg(`导入失败：${err.message}`);
      alert(`导入失败：${err.message}`);
    }
  });

  $("#btnReset").addEventListener("click", async () => {
    if (!confirm("恢复默认设置会清空所有规则、白名单、黑名单与页面偏好。确定吗？")) return;
    settings = normalizeSettings(null);
    dirty = true;
    await flushSave(true);
    renderAll();
  });
}

// ------------------------------------------------------------------ 高级
function renderAdvanced() {
  $("#masterEnabled").checked = settings.enabled !== false;
  $("#action").value = settings.action || "hide";
  $("#remoteEnabled").checked = settings.remoteEnabled !== false;
  $("#maxRemotePerPage").value = settings.maxRemotePerPage;
  $("#likeRateMinView").value = settings.likeRateMinView;
  $("#quickButtons").checked = settings.quickButtons !== false;
  $("#logLimit").value = settings.logLimit;
  if ($("#autoCheckUpdate")) $("#autoCheckUpdate").checked = settings.autoCheckUpdate !== false;
  applyTheme(settings.theme || "auto");
}

function initAdvanced() {
  $("#masterEnabled").addEventListener("change", (e) => {
    settings.enabled = e.target.checked;
    scheduleSave();
  });
  $("#action").addEventListener("change", (e) => {
    settings.action = e.target.value;
    scheduleSave();
  });
  $("#themeSelect")?.addEventListener("change", (e) => {
    settings.theme = e.target.value;
    applyTheme(settings.theme);
    scheduleSave();
  });
  $("#remoteEnabled").addEventListener("change", (e) => {
    settings.remoteEnabled = e.target.checked;
    scheduleSave();
  });
  $("#maxRemotePerPage").addEventListener("change", (e) => {
    settings.maxRemotePerPage = Number(e.target.value) || 0;
    scheduleSave();
  });
  $("#likeRateMinView").addEventListener("change", (e) => {
    settings.likeRateMinView = Number(e.target.value) || 0;
    scheduleSave();
  });
  $("#quickButtons").addEventListener("change", (e) => {
    settings.quickButtons = e.target.checked;
    scheduleSave();
  });
  $("#logLimit").addEventListener("change", (e) => {
    settings.logLimit = Number(e.target.value) || 200;
    scheduleSave();
  });
  $("#autoCheckUpdate")?.addEventListener("change", (e) => {
    settings.autoCheckUpdate = e.target.checked;
    scheduleSave();
  });
  initBackup();
}

// ------------------------------------------------------------------ 日志
async function renderLog() {
  const [stats, log] = await Promise.all([readStats(), readLog()]);
  const box = $("#statsBox");
  const days = Object.keys(stats.byDay || {}).sort().slice(-7);
  const recent = days.reduce((a, d) => a + (stats.byDay[d] || 0), 0);
  box.innerHTML = "";
  const cards = [
    { num: stats.totalFiltered || 0, lbl: "累计过滤" },
    { num: recent, lbl: "最近 7 天" },
    { num: log.length, lbl: "日志条数" },
  ];
  for (const c of cards) {
    const d = document.createElement("div");
    d.className = "stat";
    d.innerHTML = `<div class="num">${c.num}</div><div class="lbl">${c.lbl}</div>`;
    box.appendChild(d);
  }

  const tbody = $("#logRows");
  tbody.innerHTML = "";
  $("#logEmpty").style.display = log.length ? "none" : "block";
  for (const entry of log.slice(0, 200)) {
    const tr = document.createElement("tr");
    const time = new Date(entry.ts || Date.now());
    const hhmm = `${String(time.getMonth() + 1).padStart(2, "0")}-${String(time.getDate()).padStart(2, "0")} ${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
    tr.innerHTML = `
      <td class="hint">${hhmm}</td>
      <td class="title-cell"><a href="https://www.bilibili.com/video/${entry.bvid}" target="_blank" rel="noreferrer"></a></td>
      <td class="hint"></td>
      <td class="reason"></td>`;
    tr.querySelector("a").textContent = entry.title || entry.bvid || "";
    tr.children[2].textContent = entry.ownerName || "";
    tr.children[3].textContent = entry.reason || "";
    tbody.appendChild(tr);
  }
}

function initLog() {
  $("#btnRefreshLog").addEventListener("click", renderLog);
  $("#btnClearLog").addEventListener("click", async () => {
    if (!confirm("清空命中日志与统计？")) return;
    await writeStats({ totalFiltered: 0, byRule: {}, byDay: {} });
    await writeLog([]);
    renderLog();
  });
}

// ------------------------------------------------------------------ 生效页面
function initVideo() {
  $("#videoHidePromo")?.addEventListener("change", (e) => {
    settings.video.hidePromo = e.target.checked;
    scheduleSave();
  });
  $("#videoExemptUp")?.addEventListener("change", (e) => {
    settings.video.exemptCurrentUp = e.target.checked;
    scheduleSave();
  });
}

function renderVideo() {
  if ($("#videoHidePromo")) $("#videoHidePromo").checked = !settings.video || settings.video.hidePromo !== false;
  if ($("#videoExemptUp")) $("#videoExemptUp").checked = !settings.video || settings.video.exemptCurrentUp !== false;
}

function initHome() {
  $("#homeEnabled")?.addEventListener("change", (e) => {
    settings.home.enabled = e.target.checked;
    scheduleSave();
  });
  $("#homeRemote")?.addEventListener("change", (e) => {
    settings.home.remote = e.target.checked;
    scheduleSave();
  });
}

function renderHome() {
  const h = settings.home || {};
  if ($("#homeEnabled")) $("#homeEnabled").checked = h.enabled !== false;
  if ($("#homeRemote")) $("#homeRemote").checked = h.remote === true;

  const box = $("#homeCategories");
  if (!box) return;
  box.innerHTML = "";
  for (const c of HOME_CATEGORIES) {
    const label = document.createElement("label");
    label.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.dataset.cat = c.key;
    input.checked = h.hide ? h.hide[c.key] === true : false;
    input.addEventListener("change", (e) => {
      settings.home.hide[c.key] = e.target.checked;
      scheduleSave();
    });
    const span = document.createElement("span");
    span.textContent = c.label;
    span.title = c.hint;
    label.append(input, span);
    box.append(label);
  }
}

function initSearch() {
  $("#searchEnabled")?.addEventListener("change", (e) => {
    settings.search.enabled = e.target.checked;
    scheduleSave();
  });
  $("#searchHidePromo")?.addEventListener("change", (e) => {
    settings.search.hidePromo = e.target.checked;
    scheduleSave();
  });
  $("#searchRemote")?.addEventListener("change", (e) => {
    settings.search.remote = e.target.checked;
    scheduleSave();
  });
}

function renderSearch() {
  const sc = settings.search || {};
  if ($("#searchEnabled")) $("#searchEnabled").checked = sc.enabled !== false;
  if ($("#searchHidePromo")) $("#searchHidePromo").checked = sc.hidePromo !== false;
  if ($("#searchRemote")) $("#searchRemote").checked = sc.remote === true;
}

function renderAll() {
  renderRules();
  renderKeywords();
  renderLists();
  renderAdvanced();
  renderVideo();
  renderHome();
  renderSearch();
}

function initSaveButton() {
  $("#saveNow")?.addEventListener("click", async () => {
    await flushSave(true);
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "s") {
      e.preventDefault();
      flushSave(true);
    }
  });
}

// ------------------------------------------------------------------ 云同步与快照
let syncConfig = null;
let currentProvider = "webdav";

function originPatternOf(url) {
  try {
    const u = new URL(String(url || "").trim());
    return `${u.protocol}//${u.host}/*`;
  } catch {
    return "";
  }
}

async function readSyncConfigUI() {
  try {
    const got = await chrome.storage.local.get("brf_sync");
    return got?.brf_sync || null;
  } catch {
    return null;
  }
}

function fmtTime(ts) {
  if (!ts) return "从未";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBackupNameTime(name) {
  const m = String(name || "").match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (!m) return name;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "";
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

function setProviderUI(provider) {
  currentProvider = provider === "s3" ? "s3" : "webdav";
  if ($("#syncProvider")) $("#syncProvider").value = currentProvider;
  $("#syncProviderWebdav")?.classList.toggle("is-active", currentProvider === "webdav");
  $("#syncProviderS3")?.classList.toggle("is-active", currentProvider === "s3");
  if ($("#syncFieldsWebdav")) $("#syncFieldsWebdav").hidden = currentProvider !== "webdav";
  if ($("#syncFieldsS3")) $("#syncFieldsS3").hidden = currentProvider !== "s3";
}

function collectSyncForm() {
  return {
    enabled: $("#syncEnabled").checked,
    provider: currentProvider,
    syncPrefs: $("#syncPrefs").checked,
    url: $("#syncUrl").value.trim(),
    user: $("#syncUser").value.trim(),
    pass: $("#syncPass").value,
    dir: $("#syncDir").value.trim() || "bili-recommend-filter",
    s3: {
      endpoint: $("#s3Endpoint").value.trim(),
      region: $("#s3Region").value.trim() || "auto",
      bucket: $("#s3Bucket").value.trim(),
      prefix: $("#s3Prefix").value.trim() || "bili-recommend-filter",
      accessKeyId: $("#s3AccessKey").value.trim(),
      secretAccessKey: $("#s3SecretKey").value,
      pathStyle: $("#s3PathStyle").checked,
    },
  };
}

function renderSyncStatus(extra) {
  const box = $("#syncStatus");
  if (!box) return;
  const cfg = syncConfig;
  const lines = [];
  if (!cfg || !cfg.enabled) {
    lines.push("还没开启同步。");
  } else {
    const proto = cfg.provider === "s3" ? "S3" : "WebDAV";
    lines.push(`当前协议：${proto}　最后成功同步：${fmtTime(cfg.lastOkAt)}　云端版本：${cfg.lastRev || 0}`);
  }
  if (extra) lines.push(extra);
  if (cfg && cfg.lastError) lines.push(`最近一次失败（${fmtTime(cfg.lastErrorAt)}）：${cfg.lastError}`);
  else if (cfg && cfg.lastAction) lines.push(`最近操作：${cfg.lastAction}`);
  box.innerHTML = "";
  for (const t of lines) {
    const div = document.createElement("div");
    div.textContent = t;
    box.appendChild(div);
  }
  box.classList.toggle("is-error", !!(cfg && cfg.lastError));
}

function syncFieldsFromConfig(cfg) {
  if (!cfg) return;
  $("#syncEnabled").checked = cfg.enabled === true;
  $("#syncPrefs").checked = cfg.syncPrefs === true;
  setProviderUI(cfg.provider === "s3" ? "s3" : "webdav");
  $("#syncUrl").value = cfg.url || "";
  $("#syncUser").value = cfg.user || "";
  $("#syncPass").value = cfg.pass || "";
  $("#syncDir").value = cfg.dir || "bili-recommend-filter";
  const s3 = cfg.s3 || {};
  $("#s3Endpoint").value = s3.endpoint || "";
  $("#s3Region").value = s3.region || "auto";
  $("#s3Bucket").value = s3.bucket || "";
  $("#s3Prefix").value = s3.prefix || "bili-recommend-filter";
  $("#s3AccessKey").value = s3.accessKeyId || "";
  $("#s3SecretKey").value = s3.secretAccessKey || "";
  $("#s3PathStyle").checked = s3.pathStyle !== false;
}

function ask(type, payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type, ...(payload || {}) }, (res) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(res ?? { ok: false, error: "无响应" });
      });
    } catch (e) {
      resolve({ ok: false, error: String(e?.message || e) });
    }
  });
}

async function ensureSyncPermission(pattern) {
  if (!pattern) return { ok: false, message: "云端地址不合法（请检查 URL / Endpoint / Bucket）" };
  const has = await chrome.permissions.contains({ origins: [pattern] });
  if (has) return { ok: true };
  const granted = await Promise.race([
    chrome.permissions.request({ origins: [pattern] }).catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 60000)),
  ]);
  if (granted === "timeout") return { ok: false, message: "等待浏览器授权超时了：请在弹出的提示里点「允许」后重试" };
  return granted ? { ok: true } : { ok: false, message: "你拒绝了访问该服务器的权限，同步无法工作" };
}

function renderCloudBackups(backups) {
  const listEl = $("#cloudBackupList");
  if (!listEl) return;
  listEl.innerHTML = "";
  if (!Array.isArray(backups) || !backups.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "云端还没有历史快照。";
    listEl.appendChild(p);
    return;
  }
  for (const item of backups) {
    const row = document.createElement("div");
    row.className = "backup-item";

    const meta = document.createElement("div");
    meta.className = "backup-meta";
    const title = document.createElement("div");
    title.className = "backup-title";
    const badge = document.createElement("span");
    badge.className = item.kind === "manual" ? "badge-accent" : "badge-ok";
    badge.textContent = item.kind === "manual" ? "手动快照" : "自动留档";
    const timeText = document.createElement("span");
    timeText.textContent = fmtBackupNameTime(item.name);
    title.append(badge, timeText);

    const sub = document.createElement("div");
    sub.className = "backup-sub";
    sub.textContent = [item.name, fmtSize(item.size)].filter(Boolean).join(" · ");
    meta.append(title, sub);

    const actions = document.createElement("div");
    actions.className = "row";
    const btnRestore = document.createElement("button");
    btnRestore.className = "btn btn-mini btn-primary";
    btnRestore.textContent = "恢复";
    btnRestore.addEventListener("click", async () => {
      if (!confirm(`确定从云端快照 ${item.name} 恢复配置吗？这会覆盖当前本地设置。`)) return;
      btnRestore.disabled = true;
      $("#cloudBackupMsg").textContent = `正在从 ${item.name} 恢复…`;
      const res = await ask("SYNC_BACKUP_RESTORE", { name: item.name });
      btnRestore.disabled = false;
      if (res?.ok) {
        settings = await readSettings();
        renderAll();
        $("#cloudBackupMsg").textContent = `已从 ${item.name} 恢复（共 ${res.rulesCount} 条规则）。`;
      } else {
        $("#cloudBackupMsg").textContent = `恢复失败：${res?.error || "未知错误"}`;
      }
    });

    const btnDel = document.createElement("button");
    btnDel.className = "btn btn-mini btn-danger";
    btnDel.textContent = "删除";
    btnDel.addEventListener("click", async () => {
      if (!confirm(`确定删除云端快照 ${item.name} 吗？`)) return;
      btnDel.disabled = true;
      const res = await ask("SYNC_BACKUP_DELETE", { name: item.name });
      if (res?.ok) {
        $("#cloudBackupMsg").textContent = `已删除 ${item.name}`;
        await refreshCloudBackups();
      } else {
        btnDel.disabled = false;
        $("#cloudBackupMsg").textContent = `删除失败：${res?.error || "未知错误"}`;
      }
    });

    actions.append(btnRestore, btnDel);
    row.append(meta, actions);
    listEl.appendChild(row);
  }
}

async function refreshCloudBackups() {
  const msgEl = $("#cloudBackupMsg");
  if (msgEl) msgEl.textContent = "正在读取云端快照列表…";
  const res = await ask("SYNC_BACKUP_LIST");
  if (!res?.ok) {
    if (msgEl) msgEl.textContent = `读取失败：${res?.error || "未知错误"}`;
    return;
  }
  if (msgEl) msgEl.textContent = `当前协议：${res.provider === "s3" ? "S3" : "WebDAV"}，共 ${res.backups.length} 份快照。`;
  renderCloudBackups(res.backups);
}

async function initSync() {
  syncConfig = await readSyncConfigUI();
  syncFieldsFromConfig(syncConfig);
  renderSyncStatus();

  for (const btn of $$("#syncProviderSeg .seg-btn")) {
    btn.addEventListener("click", () => {
      setProviderUI(btn.dataset.provider);
    });
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes["brf_sync"]) return;
      syncConfig = changes["brf_sync"].newValue || null;
      renderSyncStatus();
    });
  } catch {
    /* 忽略 */
  }

  $("#btnSyncSave").addEventListener("click", async () => {
    const form = collectSyncForm();
    const btn = $("#btnSyncSave");
    btn.disabled = true;
    renderSyncStatus("正在检查权限与配置…");
    try {
      const pattern = form.provider === "s3" ? s3OriginPattern(form.s3) : originPatternOf(form.url);
      const perm = await ensureSyncPermission(pattern);
      if (!perm.ok) {
        renderSyncStatus(perm.message);
        return;
      }
      const saved = await ask("SYNC_SAVE", form);
      if (!saved?.ok) {
        renderSyncStatus(saved?.error || "保存失败");
        return;
      }
      syncConfig = saved.config;
      renderSyncStatus("正在测试连接…");
      const test = await ask("SYNC_TEST");
      if (!test?.ok) {
        renderSyncStatus(`连接失败：${test?.message || test?.error || "未知错误"}`);
        return;
      }
      renderSyncStatus(`${test.message}${test.remoteRev ? `（云端版本 ${test.remoteRev}）` : ""}`);
      if (form.enabled) {
        const res = await ask("SYNC_NOW", { reason: "save" });
        if (res?.ok) {
          syncConfig = await readSyncConfigUI();
          renderSyncStatus(`已同步（云端版本 ${res.rev}）${res.appliedRemote ? "，并应用了云端改动" : ""}`);
        } else {
          renderSyncStatus(`同步失败：${res?.error || res?.skipped || "未知错误"}`);
        }
      }
    } finally {
      btn.disabled = false;
    }
  });

  $("#btnSyncNow").addEventListener("click", async () => {
    const btn = $("#btnSyncNow");
    btn.disabled = true;
    renderSyncStatus("正在同步…");
    try {
      const res = await ask("SYNC_NOW", { reason: "manual" });
      syncConfig = await readSyncConfigUI();
      if (res?.ok) {
        renderSyncStatus(`已同步（云端版本 ${res.rev}）${res.appliedRemote ? "，并应用了云端改动" : ""}`);
      } else {
        renderSyncStatus(`同步失败：${res?.error || res?.skipped || "未知错误"}`);
      }
    } finally {
      btn.disabled = false;
    }
  });

  $("#btnSyncReset").addEventListener("click", async () => {
    const ok = confirm("重置本机的同步基线？\n\n只会清掉「上次同步到了什么」的记录，下一次同步会把云端和本机重新合并一次，不会删除数据。");
    if (!ok) return;
    await ask("SYNC_RESET");
    syncConfig = await readSyncConfigUI();
    renderSyncStatus("基线已重置，下次同步会重新合并。");
  });

  $("#btnCloudBackupRefresh")?.addEventListener("click", refreshCloudBackups);
  $("#btnCloudBackupNow")?.addEventListener("click", async () => {
    const btn = $("#btnCloudBackupNow");
    btn.disabled = true;
    $("#cloudBackupMsg").textContent = "正在创建云端快照…";
    try {
      const res = await ask("SYNC_BACKUP_NOW");
      if (res?.ok) {
        $("#cloudBackupMsg").textContent = `已备份快照：${res.name}`;
        await refreshCloudBackups();
      } else {
        $("#cloudBackupMsg").textContent = `备份失败：${res?.error || "未知错误"}`;
      }
    } finally {
      btn.disabled = false;
    }
  });
}

// ------------------------------------------------------------------ 版本与更新
let latestUpdateInfo = null;

function formatCheckTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return "尚未检查";
  const d = new Date(n);
  const pad = (x) => String(x).padStart(2, "0");
  return `上次检查：${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatPublishDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (x) => String(x).padStart(2, "0");
  return `发布于 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function renderUpdateInfo(info) {
  latestUpdateInfo = info || null;
  const curEl = $("#updateCurrentVer");
  const badge = $("#updateStatusBadge");
  const lastEl = $("#updateLastCheck");
  const msgEl = $("#updateMsg");
  const box = $("#updateReleaseBox");
  const verEl = $("#updateLatestVer");
  const pubEl = $("#updatePublishedAt");
  const ignTag = $("#updateIgnoredTag");
  const notesEl = $("#updateNotes");
  const dlBtn = $("#btnUpdateDownload");
  const pageBtn = $("#btnUpdatePage");
  const ignBtn = $("#btnUpdateIgnore");

  let fallbackVer = "–";
  try {
    fallbackVer = chrome.runtime?.getManifest?.()?.version || "–";
  } catch {
    /* 忽略 */
  }
  const curVer = info?.currentVersion || fallbackVer;
  if (curEl) curEl.textContent = curVer && curVer !== "–" ? `v${curVer}` : "–";

  const st = info?.state || {};
  if (lastEl) lastEl.textContent = formatCheckTime(st.lastCheckedAt);

  if (badge) {
    badge.className = "update-pill";
    if (info?.hasUpdate) {
      badge.textContent = `发现新版本 v${st.latestVersion}`;
      badge.classList.add("is-new");
    } else if (info?.isNewer && info?.isIgnored) {
      badge.textContent = `有新版本（已忽略）`;
      badge.classList.add("is-new");
    } else if (st.lastError) {
      badge.textContent = "检查失败";
      badge.classList.add("is-err");
    } else if (st.lastCheckedAt) {
      badge.textContent = "已是最新版本";
      badge.classList.add("is-ok");
    } else {
      badge.textContent = "未检查";
    }
  }

  if (msgEl) {
    if (st.lastError) {
      msgEl.textContent = st.lastError;
    } else if (info?.empty) {
      msgEl.textContent = "仓库当前暂无正式 Release。";
    } else if (info?.notModified) {
      msgEl.textContent = "云端无变更（304 命中缓存）。";
    } else {
      msgEl.textContent = "";
    }
  }

  if (box) {
    const showBox = !!info?.isNewer && !!st.latestVersion;
    box.hidden = !showBox;
    if (showBox) {
      if (verEl) verEl.textContent = `最新版本 v${st.latestVersion}`;
      if (pubEl) pubEl.textContent = formatPublishDate(st.publishedAt);
      if (ignTag) ignTag.hidden = !info.isIgnored;
      if (notesEl) notesEl.textContent = st.releaseNotes || "（此版本未填写更新说明）";
      if (dlBtn) dlBtn.href = st.downloadUrl || st.htmlUrl || "https://github.com/Purestblues/bilibili-filter/releases";
      if (pageBtn) pageBtn.href = st.htmlUrl || "https://github.com/Purestblues/bilibili-filter/releases";
      if (ignBtn) ignBtn.textContent = info.isIgnored ? "恢复提醒" : "忽略此版本";
    }
  }
}

async function refreshUpdateInfo() {
  const info = await ask("UPDATE_GET");
  if (info) renderUpdateInfo(info);
}

async function initUpdate() {
  await refreshUpdateInfo();

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes["brf_update"]) return;
      refreshUpdateInfo();
    });
  } catch {
    /* 忽略 */
  }

  $("#btnCheckUpdate")?.addEventListener("click", async () => {
    const btn = $("#btnCheckUpdate");
    const msgEl = $("#updateMsg");
    if (btn) btn.disabled = true;
    if (msgEl) msgEl.textContent = "正在检查 GitHub 最新版本…";
    try {
      const res = await ask("UPDATE_CHECK");
      if (res) {
        renderUpdateInfo(res);
      } else if (msgEl) {
        msgEl.textContent = "无法联系后台服务，请刷新设置页后重试。";
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("#btnUpdateIgnore")?.addEventListener("click", async () => {
    const btn = $("#btnUpdateIgnore");
    const ver = latestUpdateInfo?.state?.latestVersion || "";
    if (!ver) return;
    if (btn) btn.disabled = true;
    try {
      const res = latestUpdateInfo?.isIgnored
        ? await ask("UPDATE_UNIGNORE")
        : await ask("UPDATE_IGNORE", { version: ver });
      if (res) renderUpdateInfo(res);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

async function init() {
  settings = await readSettings();
  applyTheme(settings.theme || "auto");
  initTabs();
  initSubTabs();
  initTheme();
  initKeywords();
  initLists();
  initAdvanced();
  initVideo();
  initHome();
  initSearch();
  initLog();
  await initSync();
  await initUpdate();
  initExternalSync();
  initSaveButton();
  renderPresets();
  renderAll();
  updateSaveUI();

  $("#addRule").addEventListener("click", () => {
    settings.rules.push({
      id: `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      enabled: true,
      metric: "duration",
      op: "lt",
      value: 60,
      value2: "",
      note: "",
      presetId: null,
    });
    scheduleSave();
    renderRules();
  });
}

init();
