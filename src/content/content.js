// content script：定位右侧推荐卡片、关联元数据、判定、摘除、快捷操作。
// 设计要点见 AGENTS.md：用 related 接口返回的 bvid 集合反查 DOM，不依赖任何 B 站 class 名。

(() => {
  "use strict";

  const CHANNEL = "__BRF__";
  const TAG = "[BRF]";
  const VIDEO_HREF_RE = /\/video\/(BV[0-9A-Za-z]{8,14})/;

  // 只有这些容器内的卡片才算「右侧推荐区」（hook 与接口都失败时的兜底）
  const RECO_ROOTS = [
    "#reco_list",
    ".recommend-list-v1",
    ".recommend-list",
    ".rec-list",
    // /list/* 系列页面（稍后再看、合集、系列）的右侧列表
    "[class*='playlist']",
    "[class*='watch-later']",
    "[class*='watchlater']",
    ".right-container .video-page-card-small",
    "[class*='recommend-list']",
  ];

  // 主站首页。B 站会在客户端把地址改写成 /index.html（实测滚动后会做一次导航），
  // 所以三种形态都算首页；必须限定 hostname，否则 search.bilibili.com/ 根路径会被误判成首页。
  const isHomePage = () => {
    if (location.hostname !== "www.bilibili.com") return false;
    const p = location.pathname;
    return p === "/" || p === "" || p === "/index.html" || p === "/index.html/";
  };

  const isSearchPage = () => location.hostname === "search.bilibili.com";

  const state = {
    settings: null,
    // 设置代际：每次设置变更就 +1。正在判定中的卡片发现代际变了就丢弃本次结果并重判，
    // 否则「旧设置算到一半 → 新设置到达 → 卡片被标记已完成 → 永不重判」
    gen: 0,
    pageBvid: "",
    // 当前播放视频的 UP（「当前 UP 豁免」用）。mid 优先来自 inject.js 读到的 SSR 状态，
    // 拿不到时由 pageOwner() 从页面 DOM 里抠。见 rules.js 的 exemptCurrentOwner()。
    pageOwner: { mid: "", name: "", from: "" },
    // 被豁免的 bvid（只用来在 popup 里报个数，不参与判定）
    exempted: new Set(),
    related: new Map(), // bvid -> Item
    relatedAt: 0,
    // 元数据晚到时要重判的 bvid。见 applyPendingRejudge()：
    // 卡片先用 DOM 兜底判过一次（没有 mid），之后接口/SSR 数据补齐就必须重判，
    // 否则「屏蔽的 UP 刷新后还在，点重新扫描才消失」
    rejudge: new Set(),
    remoteCache: new Map(), // `tag:${bvid}` / `up:${mid}` -> {status, value}
    inflight: new Set(),
    removed: new Map(), // bvid -> {node, parent, next}
    filtered: new Map(), // bvid -> reason
    scanned: 0,
    paused: false,
    fingerprintSent: false,
    engine: null, // rules.js 模块，init 时预加载，兜底解析要用
    catCount: 0, // 主站类别开关当前藏掉了几张非视频卡
    catHidden: new Set(), // 被类别开关藏掉的节点（没有 bvid，不在 removed 里）
    promoHidden: new Map(), // 播放页侧栏推广卡：节点 -> {reason}
    promoCount: 0, // 当前藏掉了几张推广卡
    promo: null, // promo.js 模块（init 时预加载）
    deferredRemote: 0, // 主站因为不在视口内而推迟远程判定的卡片数
  };

  const newPageToken = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  let pageToken = newPageToken();

  /** 当前页面是否真的应该执行过滤：首页或搜索页开关关闭时对应页面完全不接管 */
  function isActiveOnPage() {
    const s = state.settings;
    if (!s || !s.enabled || state.paused) return false;
    if (isHomePage() && s.home?.enabled === false) return false;
    if (isSearchPage() && s.search?.enabled === false) return false;
    return true;
  }

  /** 用 TreeWalker 按节点间距拼接文本，避免 innerText 强制触发同步布局重排 */
  function cardText(el) {
    if (!el) return "";
    try {
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const parts = [];
      let n;
      while ((n = tw.nextNode())) {
        const s = n.nodeValue ? n.nodeValue.trim() : "";
        if (s) parts.push(s);
      }
      return parts.join(" ");
    } catch {
      return String(el.textContent || "").replace(/\s+/g, " ").trim();
    }
  }

  // ---------------------------------------------------------------- 工具

  const log = (...a) => console.log(TAG, ...a);

  function extractBvid(href) {
    if (!href) return "";
    const m = String(href).match(VIDEO_HREF_RE);
    return m ? m[1] : "";
  }

  /**
   * 当前正在播放的是哪个视频。
   *
   * /video/BVxxx 页直接从路径拿。但 /list/* 系列页面（稍后再看、合集、系列）
   * 地址长这样：/list/watchlater?bvid=BV1Mb5u6jEaB&oid=...，路径里根本没有 bvid，
   * 以前这里返回空串，导致「悬停当前视频标题」的 bvid !== pageBvid 判断失效，
   * 于是在自己正在看的视频上冒出了「屏蔽此UP」的浮窗。
   */
  function currentPageBvid() {
    const m = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    if (m) return m[1];
    try {
      const q = new URLSearchParams(location.search).get("bvid");
      if (q && /^BV[0-9A-Za-z]{8,14}$/.test(q)) return q;
    } catch {
      /* 拿不到就算了 */
    }
    return "";
  }

  /** 播放/列表页。当前 UP 豁免只在这两类页面上生效，首页与搜索页不参与 */
  function isPlaybackPage() {
    if (location.hostname !== "www.bilibili.com") return false;
    const p = location.pathname;
    return p.startsWith("/video/") || p.startsWith("/list/");
  }

  /**
   * 从 DOM 里抠当前 UP。
   *
   * 实测（2026-11）播放页的 UP 落在 `.up-detail-top a.up-name`（文字是 UP 名）和
   * `.up-info--left a.up-avatar`（只有链接），祖先链里都带 up-info / up-detail。
   * 但右侧每张推荐卡里的 UP 链接结构一模一样（实测 `div.upname > a`），所以必须把落在
   * 卡片 / 评论区里的链接排掉，否则会把「某张推荐卡的 UP」当成正在看的 UP，豁免一大片。
   */
  const PAGE_OWNER_SELECTORS = [
    ".up-detail-top a[href*='space.bilibili.com']",
    "[class*='up-info'] a[href*='space.bilibili.com']",
    "[class*='upinfo'] a[href*='space.bilibili.com']",
    "a.up-name[href*='space.bilibili.com']",
    "#v_upinfo a[href*='space.bilibili.com']",
  ];
  const NOT_PAGE_OWNER_SEL =
    '[class*="video-page-card"], [class*="card-box"], [class*="rec-list"], [class*="bili-video-card"], [class*="feed-card"], #comment, [class*="reply"]';

  function readPageOwnerFromDom() {
    for (const sel of PAGE_OWNER_SELECTORS) {
      let els;
      try {
        els = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of els) {
        if (el.closest && el.closest(NOT_PAGE_OWNER_SEL)) continue;
        const m = String(el.getAttribute("href") || "").match(/space\.bilibili\.com\/(\d+)/);
        if (!m) continue;
        const name = (el.textContent || "").trim().slice(0, 60);
        return { mid: m[1], name, from: "dom" };
      }
    }
    return null;
  }

  /**
   * 当前 UP：SSR 里的 mid 优先，DOM 只补它缺的部分（/list 页的 SSR 常常是空的）。
   *
   * 性能红线：这个函数会被每张候选卡调一次（一页 40 张）。所以有 mid 就直接返回，
   * 不再碰 DOM；只有连 mid 都没有时才会去查，而且失败也要节流——否则一次扫描
   * 就是 40 次 × 最多 5 个选择器，会直接把单次扫描耗时撞上 60ms 的告警线。
   */
  let ownerDomAt = 0;
  function pageOwner() {
    if (!isPlaybackPage()) return null;
    const cur = state.pageOwner || {};
    if (cur.mid) return cur;
    const now = Date.now();
    if (now - ownerDomAt < 800) return null;
    ownerDomAt = now;
    const dom = readPageOwnerFromDom();
    if (!dom) return null;
    state.pageOwner = { mid: dom.mid, name: cur.name || dom.name, from: cur.from || dom.from };
    return state.pageOwner;
  }

  // 8 秒硬超时：SW 无响应时绝不让卡片永远卡在 pending 隐藏态
  function ask(type, payload) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const timer = setTimeout(() => done(null), 8000);
      try {
        chrome.runtime.sendMessage({ type, ...(payload || {}) }, (res) => {
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            done(null);
            return;
          }
          done(res ?? null);
        });
      } catch {
        clearTimeout(timer);
        done(null);
      }
    });
  }

  // ---------------------------------------------------- 设备指纹（dm_img_*）

  // wbi 接口的风控要求带 WebGL 指纹。真实浏览器里用真实值最安全，失败再用已验证的静态值。
  function buildFingerprint() {
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
      if (!gl) return null;
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      const version = String(gl.getParameter(gl.VERSION) || "");
      const renderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "") : "";
      const vendor = dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || "") : "";
      // 读完指纹立即释放临时 WebGL 上下文，避免占用显卡/内存资源
      try {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        /* 忽略 */
      }
      if (!version && !renderer) return null;
      const b64 = (s) => {
        try {
          return btoa(unescape(encodeURIComponent(s))).replace(/=+$/, "");
        } catch {
          return "";
        }
      };
      return {
        dm_img_list: "[]",
        dm_img_str: b64(version),
        dm_cover_img_str: b64(`${renderer} ${vendor}`.trim() || "unknown"),
        dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
      };
    } catch {
      return null;
    }
  }

  function sendFingerprintOnce() {
    if (state.fingerprintSent) return;
    const s = state.settings;
    if (!s || !s.remoteEnabled) return;
    if (isHomePage() && s.home?.remote !== true) return;
    if (isSearchPage() && s.search?.remote !== true) return;
    state.fingerprintSent = true;
    const fp = buildFingerprint();
    if (fp) ask("SET_FINGERPRINT", { value: fp });
  }

  // ---------------------------------------------------------- DOM 定位

  /** 某个节点内出现的不重复 bvid 集合 */
  function bvidsIn(node) {
    const set = new Set();
    if (!node || !node.querySelectorAll) return set;
    for (const a of node.querySelectorAll('a[href*="/video/BV"]')) {
      const b = extractBvid(a.getAttribute("href"));
      if (b) set.add(b);
    }
    return set;
  }

  // anchor → 卡片元素。这个缓存很关键：每次扫描都重新爬祖先会把主线程拖死
  const cardCache = new WeakMap();

  // 推荐列表的容器（所有卡片元素的共同父节点）。一旦确定就记下来，
  // 这样即使卡片被逐个摘掉、父节点里只剩一个 bvid，也不会往上爬过头。
  let listRoot = null;

  const CARD_MAX_HEIGHT = 420; // 推荐卡片高度量级 80~200px，超过就不是卡片

  // class 名里带这些词的祖先，很可能就是卡片容器。
  // 这不是「依赖 class 名」——只是加分项：B 站改 class 时下面的结构算法会兜底。
  const CARD_CLASS_RE = /(^|[-_\s])(card|video-card|recommend-item|video-item|list-item)($|[-_\s])/i;

  /** 站点头部（logo / 导航 / 菜单栏）。它里面永远不可能有推荐卡。 */
  const HEADER_SEL = 'header, nav, .bili-header, #bilibili-header, [class*="bili-header"]';

  /**
   * 这个元素像不像一张推荐卡片？
   * 这是最后一道防线：宁可漏杀，也绝不能把导航栏/播放器/整个列表当卡片摘掉。
   */
  function plausibleCard(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el === listRoot) return false;
    // 头部导航里的任何元素都不算卡片。
    // 为什么必须显式写：导航里有个活动入口（实测是 /festival/S16），它带推广信号，
    // 一旦推广卡扫描范围算大了，promoCardOf() 就会从那个链接一路爬到 .left-entry，
    // 把 logo + 菜单整块藏掉（用户实测：刷页面后顶部导航左半边消失）。
    // 注意查的是「祖先」，不只是后代：.left-entry 自己没包 header，它在 header 里。
    if (el.closest && el.closest(HEADER_SEL)) return false;
    if (el.querySelector && el.querySelector(`#bilibili-player, video, ${HEADER_SEL}`)) return false;
    let r;
    try {
      r = el.getBoundingClientRect();
    } catch {
      return false;
    }
    if (r.height > CARD_MAX_HEIGHT) return false;
    if (r.width > window.innerWidth * 0.62) return false;
    return true;
  }

  /**
   * 这个元素是不是「一列」（右侧栏那种窄条），而不是整页 / 主内容区？
   * 判断依据只有宽度：B 站任何页面形态下，右侧推荐栏都远窄于视口。
   * 扫描范围一旦算成整页，就会把导航、页脚当成卡片处理（真实踩过）。
   */
  function isColumn(el) {
    if (!el || !el.getBoundingClientRect) return false;
    try {
      const r = el.getBoundingClientRect();
      return r.width <= window.innerWidth * 0.62;
    } catch {
      return false;
    }
  }

  /** 从 node 向上找，返回 parent 的那个直接子元素 */
  function childUnder(node, parent) {
    let cur = node;
    while (cur && cur.parentElement && cur.parentElement !== parent) cur = cur.parentElement;
    return cur && cur.parentElement === parent ? cur : null;
  }

  /** 在 container 内部、沿 anchor 的祖先链，找最深的那个「像卡片」的元素 */
  function deepestCardish(anchor, container) {
    let best = null;
    let node = anchor;
    while (node && node !== container) {
      if (CARD_CLASS_RE.test(String(node.className || "")) && plausibleCard(node)) best = node;
      node = node.parentElement;
    }
    return best;
  }

  /**
   * 候选的扫描范围：列表容器本身，或者再往上包着它的那一层。
   *
   * 为什么需要扩大一层：B 站把右侧推荐的**第一张卡**单独包在 `.next-play` 里，
   * 和「接下来播放」标题、以及真正装其余卡片的 `.rec-list` 同级（实测结构
   * `.recommend-list-v1 > [.next-play, .rec-list, .rec-footer]`）。
   * learnListRoot() 学到的是 `.rec-list`，于是第一张卡永远进不了候选集合——
   * 表现就是「这个 UP 明明已经在黑名单里，第一张卡却始终过滤不掉」（用户实测踩到）。
   *
   * 只往上爬一层，而且必须仍然是侧栏那一列（宽度 ≤ 视口 62%），否则会爬到主内容区，
   * 把播放器下面的相关推荐、甚至整页其它视频链接都吸进来。
   */
  let cachedRecScope = null;
  function recScope(root) {
    if (!root || !root.isConnected) return root;
    const now = Date.now();
    if (
      cachedRecScope &&
      cachedRecScope.root === root &&
      cachedRecScope.scope &&
      cachedRecScope.scope.isConnected &&
      now - cachedRecScope.at < 3000
    ) {
      return cachedRecScope.scope;
    }
    const p = root.parentElement;
    let pick = root;
    if (p && p !== document.body && p !== document.documentElement) {
      if (bvidsIn(p).size > bvidsIn(root).size && isColumn(p)) pick = p;
    }
    cachedRecScope = { root, scope: pick, at: now };
    return pick;
  }

  /**
   * 从某个视频链接往上爬，找出「这张卡片」的容器。
   *
   * 为什么要这么麻烦：B 站把右侧列表的**第一张卡片**单独包在 `.next-play` 里
   * （跟「接下来播放」标题同级），其余卡片才是列表容器的直接子元素。
   * 所以「父节点里出现了第二个 bvid 就停」这个纯结构判据在第一张卡片上会失效，
   * 一旦失效就会继续往上爬，把 `.next-play` 甚至更大的容器当卡片摘掉。
   * 因此改成：class 线索优先定位真正的卡片层，结构算法兜底，plausibleCard 最后把关。
   *
   * 性能注意：不能做 querySelectorAll("*") 全子树遍历，B 站页面元素上万。
   */
  /** 从 el 往上收集祖先链（远 → 近），用来求公共祖先 */
  function ancestorChain(el, max = 10) {
    const chain = [];
    let n = el;
    for (let i = 0; i < max && n && n !== document.body && n !== document.documentElement; i++) {
      chain.push(n);
      n = n.parentElement;
    }
    return chain.reverse();
  }

  /** 祖先链签名：每层只取标签名 + 首个 class。同一列表里的卡片签名相同。 */
  function chainSig(el) {
    const parts = [];
    let n = el;
    for (let i = 0; i < 6 && n && n !== document.body; i++) {
      parts.push(`${n.tagName}.${String(n.className || "").trim().split(/\s+/)[0] || ""}`);
      n = n.parentElement;
    }
    return parts.join(">");
  }

  /**
   * 网格页（主站首页 / 搜索页）的列表容器。
   *
   * 不能用 class 名认（播放页那套 RECO_ROOTS 在首页一个都不匹配，B 站改版后更不可靠），
   * 改用结构事实：同一列表里的卡片，向上一路长得一模一样。按祖先链签名分组 →
   * 取最大的一组 → 求这组 anchor 的最深公共祖先，就是列表容器。
   *
   * 代价控制：每个 anchor 只读 6 层标签和 class，不做子树遍历。
   * （全页 querySelectorAll 在这台机器上能直接把主线程卡死，见 AGENTS.md 性能红线。）
   */
  function learnGridRoot(minCount = 3) {
    if (listRoot && listRoot.isConnected && bvidsIn(listRoot).size >= minCount) return listRoot;
    const anchors = [...document.querySelectorAll('a[href*="/video/BV"]')].slice(0, 300);
    if (anchors.length < Math.max(2, minCount)) return null;
    const groups = new Map();
    for (const a of anchors) {
      const s = chainSig(a);
      if (!groups.has(s)) groups.set(s, []);
      groups.get(s).push(a);
    }
    let best = null;
    for (const arr of groups.values()) if (!best || arr.length > best.length) best = arr;
    if (!best || best.length < minCount) return null;

    let common = ancestorChain(best[0]);
    for (const a of best.slice(1, 10)) {
      const chain = ancestorChain(a);
      let i = 0;
      while (i < common.length && i < chain.length && common[i] === chain[i]) i++;
      common = common.slice(0, i);
      if (!common.length) break;
    }
    const root = common[common.length - 1];
    if (!root || root === document.body || root === document.documentElement) return null;
    if (root.querySelectorAll('a[href*="/video/BV"]').length < minCount) return null;
    return root;
  }

  const learnHomeRoot = () => learnGridRoot(3);

  /**
   * 命中之后到底藏哪个节点。
   *
   * 首页每张卡外面还包着一层等高 wrapper（实测是卡片 > wrapper > 行容器三层）。
   * 只藏卡片本体的话，网格会保留那一格的高度：把一行里的卡片全藏掉，下面所有行原地不动，
   * 留下 210px 空洞；藏掉 wrapper 那一行才会真正收起来（下一行上移 270px）。
   * 播放页的卡片直接挂在列表容器下，循环第一次就退出，行为不变。
   */
  function collapseTarget(card) {
    let target = card;
    for (let i = 0; i < 2; i++) {
      const p = target.parentElement;
      if (!p || p === document.body || p === document.documentElement) break;
      if (listRoot && (p === listRoot || p.contains(listRoot))) break;
      if (p.children.length > 8) break;
      const pr = p.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      if (Math.abs(pr.height - tr.height) > 6) break;
      if (pr.width < tr.width - 6) break;
      if (bvidsIn(p).size !== 1) break;
      target = p;
    }
    return target;
  }

  function findCardRoot(anchor) {
    const cached = cardCache.get(anchor);
    if (cached && cached.isConnected && cached.contains(anchor)) return cached;

    // 主路径：已知列表容器 → 先拿到它在列表里的直接子元素，再下钻到卡片层
    if (listRoot && listRoot.isConnected && listRoot.contains(anchor)) {
      const child = childUnder(anchor, listRoot);
      if (child && plausibleCard(child)) {
        const pick = deepestCardish(anchor, child) || child;
        cardCache.set(anchor, pick);
        return pick;
      }
    }

    // 兜底：爬祖先，把「只含这一个候选 bvid」的层级都收集起来
    const chain = [];
    let node = anchor;
    for (let i = 0; i < 12; i++) {
      const parent = node.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) break;
      if (parent.children.length > 40) break; // 便宜的体量防御
      if (bvidsIn(parent).size > 1) break; // 到列表层了
      chain.push(parent);
      node = parent;
    }

    // chain 是从近到远，所以最后匹配的就是最深的那一层
    let pick = null;
    for (const el of chain) {
      if (CARD_CLASS_RE.test(String(el.className || "")) && plausibleCard(el)) pick = el;
    }
    if (!pick) pick = chain.length ? chain[chain.length - 1] : anchor;
    if (!plausibleCard(pick)) pick = anchor; // 爬到不可信的大容器 → 宁可不摘也不摘错

    cardCache.set(anchor, pick);
    return pick;
  }

  /** 从一批候选卡片里推断出列表容器：出现次数最多的父节点 */
  function learnListRoot(cards) {
    if (listRoot && listRoot.isConnected) return;
    const counter = new Map();
    for (const c of cards) {
      const p = c.card && c.card.parentElement;
      if (!p || p === document.body) continue;
      counter.set(p, (counter.get(p) || 0) + 1);
    }
    let best = null;
    let bestN = 1; // 至少两张卡片共享同一个父节点才可信
    for (const [p, n] of counter) {
      if (n > bestN) {
        best = p;
        bestN = n;
      }
    }
    if (best) listRoot = best;
  }

  /**
   * 兜底：从 DOM 文本里抠出时长 / 播放量 / UP 名（SSR 与接口都拿不到时才走这里）。
   *
   * 铁律：解析不出来就给 null，绝不用 0 兵底。
   * 「未知」和「真的是 0 播放」在规则引擎里是两回事：前者跳过判定，后者才是一个有效值。
   * 用 0 兵底会把整页推荐的播放量判成 0，然后把它们全部误杀（这个 bug 真实发生过）。
   *
   * 解析逻辑本身放在 rules.js 里（extractViewFromText / extractDurationFromText），
   * 这样能在单测里覆盖各种文本格式。
   */
  function readCardFallback(card, bvid) {
    const engine = state.engine;
    const text = cardText(card);

    // 优先 info--author（搜索页 info--owner 会把「UP名 · 2024年8月22日」日期拼进来）
    const nameEl = card.querySelector(
      '[class*="info--author"], [class*="up-name"] [class*="name"], [class*="upname"] [class*="name"], .name, [class*="author"]',
    );
    const ownerName = (nameEl?.textContent || "").trim().slice(0, 60);

    let ownerMid = "";
    const spaceLink = card.querySelector('a[href*="space.bilibili.com/"]');
    if (spaceLink) {
      const m = String(spaceLink.getAttribute("href") || "").match(/space\.bilibili\.com\/(\d+)/);
      if (m) ownerMid = m[1];
    }

    // 标题不能照搬播放页的 querySelector('[class*="title"]')。
    // 主站首页的卡片里，第一个「class 带 title」的元素是 span.no-interest-title，
    // 内容就是按钮文案「不感兴趣」——照搬过来会把四字按钮当标题，标题关键词规则全部失效。
    // 所以按可靠度排序逐个试，并排掉装饰性元素（遮罩/悬浮框/骨架）。
    const NOISE_CLS = /no-interest|mask|tooltip|hover|skeleton|placeholder/i;
    let title = "";
    for (const sel of [
      'h3[class*="tit"]',
      '[class*="info--tit"]',
      "h3",
      'a[href*="/video/BV"][title]',
      '[class*="title"]',
      'a[href*="/video/BV"]',
    ]) {
      for (const el of card.querySelectorAll(sel)) {
        if (NOISE_CLS.test(String(el.className || ""))) continue;
        const t = (el.getAttribute("title") || el.textContent || "").trim();
        if (t.length >= 2 && !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(t)) {
          title = t.slice(0, 200);
          break;
        }
      }
      if (title) break;
    }

    return {
      bvid,
      title,
      duration: engine?.extractDurationFromText ? engine.extractDurationFromText(text) : null,
      view: engine?.extractViewFromText ? engine.extractViewFromText(text) : null,
      like: null,
      coin: null,
      favorite: null,
      reply: null,
      pubdate: null,
      ownerName,
      ownerMid,
      tname: "",
      tags: null,
      source: "dom",
    };
  }

  // ------------------------------------------------------- 采集候选卡片

  /**
   * 采集右侧推荐区里的卡片。
   *
   * 关键原则：**候选卡片以 DOM 为准，元数据只用来补充字段**。
   * 之前只要 bvid 不在元数据集合里就直接跳过，结果是元数据没覆盖到的卡片永远不会被判定，
   * 表现为「明明加了关键词却不过滤」。现在改成按列表容器圈定卡片，匹配不上元数据的
   * 用 readCardFallback() 从 DOM 抠标题/时长/播放量——拿不到的字段是 null，会安全跳过判定。
   */
  function collectCandidates() {
    const out = [];
    const pageBvid = state.pageBvid;

    const pushAnchors = (root) => {
      if (!root || !root.querySelectorAll) return 0;
      let n = 0;
      for (const a of root.querySelectorAll('a[href*="/video/BV"]')) {
        const bvid = extractBvid(a.getAttribute("href"));
        if (!bvid || bvid === pageBvid) continue;
        // 广告位不是推荐内容，且没有可靠元数据，直接排除
        if (a.closest && a.closest('[class*="ad-report"], [class*="ad-floor"], [class*="advert"]')) continue;
        out.push({ bvid, anchor: a });
        n++;
      }
      return n;
    };

    // 1) 已知列表容器：它就是权威的卡片集合（页头广告等不在其中，自动排除）。
    //    首页和搜索页不走 recScope（网格外面还有别的模块），播放页要往上带一层，
    //    否则包在 .next-play 里的第一张卡永远不进候选。
    if (listRoot && listRoot.isConnected) {
      const scope = isHomePage() || isSearchPage() ? listRoot : recScope(listRoot);
      if (pushAnchors(scope) > 0) {
        const list = dedupeByCard(out);
        learnListRoot(list);
        return list;
      }
    }

    // 2) 知道推荐区容器：直接用（仅播放页，搜索页与首页走网格探测）
    if (!isSearchPage()) {
      for (const sel of RECO_ROOTS) {
        let roots;
        try {
          roots = document.querySelectorAll(sel);
        } catch {
          continue;
        }
        for (const root of roots) pushAnchors(root);
        if (out.length) {
          const list = dedupeByCard(out);
          learnListRoot(list);
          return list;
        }
      }
    }

    // 3) 主站首页 / 搜索页：列表容器靠结构推出来（卡片长得一样），不依赖 class 名
    if (isHomePage() || isSearchPage()) {
      let root = learnGridRoot(isSearchPage() ? 2 : 3);
      if (!root && isSearchPage()) root = document.querySelector(".video-list, .search-all-list");
      if (root) {
        if (!listRoot || !listRoot.isConnected) listRoot = root;
        if (pushAnchors(root) > 0) {
          const list = dedupeByCard(out);
          learnListRoot(list);
          return list;
        }
      }
    }

    // 4) 最后兜底：扫全页，只认有元数据的那批（至少能把推荐过滤掉）
    if (state.related.size > 0) {
      for (const a of document.querySelectorAll('a[href*="/video/BV"]')) {
        const bvid = extractBvid(a.getAttribute("href"));
        if (!bvid || bvid === pageBvid) continue;
        if (!state.related.has(bvid)) continue;
        out.push({ bvid, anchor: a });
      }
    }
    const list = dedupeByCard(out);
    learnListRoot(list);
    return list;
  }

  function dedupeByCard(list) {
    const seenCard = new WeakSet();
    const seenBvid = new Set();
    const out = [];
    for (const c of list) {
      if (seenBvid.has(c.bvid)) continue;
      const card = findCardRoot(c.anchor);
      if (!card) continue;
      // 骨架卡：主站首页的卡片先占位再填内容，这时候没有标题、没有时长。
      // 当作候选会让它被判成「通过」并打上 done 标记，真实数据到了也不再重判（标题词就永远不会生效）。
      // 已完成判定的卡片不再重复检查；未完成且无元数据的先看 textContent，再兜底 innerText 排除 display:none 占位。
      if (card.dataset?.brfDone !== "1" && !state.related.has(c.bvid)) {
        if (String(card.textContent || "").trim().length < 2) continue;
        if (String(card.innerText || "").trim().length < 2) continue;
      }
      if (seenCard.has(card)) continue;
      seenCard.add(card);
      seenBvid.add(c.bvid);
      out.push({ bvid: c.bvid, card });
    }
    return out;
  }

  // ------------------------------------------------------------ 远程指标

  function needsOf(rules) {
    const out = { tags: false, up: false };
    for (const r of rules || []) {
      if (r.enabled === false) continue;
      if (r.metric === "tagKeyword") out.tags = true;
      if (r.metric === "upPost24h" || r.metric === "upPost7d" || r.metric === "upPostPerDay") out.up = true;
    }
    return out;
  }

  /**
   * 主站用可视区域懒取：远程指标（标签、UP 频率）只给视口附近或快进来的卡片发，
   * 滚到再算。首页滚动无上限，一次性给上百张卡发请求会把单页预算吃光，也招风控。
   */
  function nearViewport(card, pad = 300) {
    if (!card || !card.getBoundingClientRect) return true;
    const r = card.getBoundingClientRect();
    return r.bottom > -pad && r.top < window.innerHeight + pad;
  }

  function budgetLeft() {
    const max = state.settings?.maxRemotePerPage ?? 40;
    return Math.max(0, max - state.remoteUsed);
  }

  state.remoteUsed = 0;

  async function fetchRemote(item, needs) {
    const remote = {};
    const key = (kind, id) => `${kind}:${id}`;

    if (needs.tags) {
      const k = key("tag", item.bvid);
      if (Array.isArray(item.tags)) {
        // 搜索接口自带标签，零请求直接用
        remote.tags = { status: "ok", value: item.tags };
      } else if (state.remoteCache.has(k)) {
        remote.tags = state.remoteCache.get(k);
      } else if (budgetLeft() <= 0) {
        remote.tags = { status: "skip", reason: "本页远程请求预算已用完" };
      } else if (!state.inflight.has(k)) {
        state.inflight.add(k);
        state.remoteUsed++;
        const res = await ask("REMOTE_TAGS", { bvid: item.bvid, pageToken, timeoutMs: 7500 });
        state.inflight.delete(k);
        const val = res || { status: "fail", reason: "无响应" };
        state.remoteCache.set(k, val);
        remote.tags = val;
      } else {
        remote.tags = { status: "pending" };
      }
    }

    if (needs.up) {
      const id = item.ownerMid || item.ownerName;
      const k = key("up", id);
      if (!id) {
        remote.up = { status: "fail", reason: "无 UP 标识" };
      } else if (state.remoteCache.has(k)) {
        remote.up = state.remoteCache.get(k);
      } else if (budgetLeft() <= 0) {
        remote.up = { status: "skip", reason: "本页远程请求预算已用完" };
      } else if (!state.inflight.has(k)) {
        state.inflight.add(k);
        state.remoteUsed++;
        const res = await ask("REMOTE_UP", { mid: item.ownerMid, name: item.ownerName, pageToken, timeoutMs: 7500 });
        state.inflight.delete(k);
        const val = res || { status: "fail", reason: "无响应" };
        state.remoteCache.set(k, val);
        remote.up = val;
      } else {
        remote.up = { status: "pending" };
      }
    }

    return remote;
  }

  // -------------------------------------------------------------- 判定

  const preparedCtxCache = new WeakMap();
  function getPreparedCtx(settings, engine) {
    let cached = preparedCtxCache.get(settings);
    if (!cached) {
      const base = {
        rules: settings.rules,
        whitelist: settings.whitelist,
        blockedUps: settings.blockedUps,
        likeRateMinView: settings.likeRateMinView,
        remoteEnabled: settings.remoteEnabled,
      };
      const ctx = engine?.prepareContext ? engine.prepareContext(base) : base;
      cached = { ctx, needs: needsOf(settings.rules) };
      preparedCtxCache.set(settings, cached);
    }
    return cached;
  }

  async function processCard(card, bvid, exemptOwner) {
    if (!card || !card.isConnected) return;
    // Vue 翻页时会复用旧卡片 DOM 渲染新 bvid：立刻清掉旧的完成与隐藏标记，防止新视频被误藏
    if (card.dataset.brfBvid && card.dataset.brfBvid !== bvid) {
      card.dataset.brfDone = "0";
      card.classList.remove("brf-hidden", "brf-pending");
      const wrap = collapseTarget(card);
      if (wrap && wrap !== card) wrap.classList.remove("brf-hidden", "brf-pending");
    }
    if (card.dataset.brfBvid === bvid && card.dataset.brfDone === "1") return;
    // 并发护栏：MutationObserver 可能在判定途中反复触发 scan，同一张卡只能有一个判定在跑
    if (card.__brfBusy) return;
    card.dataset.brfBvid = bvid;

    const item = state.related.get(bvid) || readCardFallback(card, bvid);
    const settings = state.settings;
    if (!settings) return;

    // 已被判定过的卡片，重新出现就直接再摘一次（B 站可能重渲染）
    if (state.removed.has(bvid)) {
      removeCard(card, bvid);
      return;
    }

    card.__brfBusy = true;
    const gen = state.gen;
    try {
      await decideAndApply(card, bvid, item, settings, gen, exemptOwner);
    } finally {
      card.__brfBusy = false;
    }
  }

  async function decideAndApply(card, bvid, item, settings, gen, exemptOwnerInput) {
    const engine = state.engine || (await loadEngine());
    if (gen !== state.gen) return; // 设置已经变了，本次结果作废

    // 当前 UP 豁免：用户在看这位 UP 的视频，就地说明他此刻想看这位 UP，右侧推荐同一 UP 的
    // 其他稿件不该被自己的规则拦掉（黑名单、标题词、播放量… 一律跳过）。放在最前面有两个原因：
    // ① 它是「豁免」，必须比任何规则优先级高（包括黑名单）；
    // ② 它不需要远程数据，提前短路能省下本页有限的远程请求预算。
    const exemptOwner = exemptOwnerInput !== undefined ? exemptOwnerInput : pageOwner();
    const exempt =
      settings.video?.exemptCurrentUp === false
        ? null
        : engine.exemptCurrentOwner?.(item, exemptOwner, { enabled: true });
    if (exempt) {
      // 之前被藏过（例如先识别错了 UP，或刚改了设置）就先放回去，再打上完成标记
      const rec = state.removed.get(bvid);
      if (rec) restoreNode(rec);
      state.removed.delete(bvid);
      state.filtered.delete(bvid);
      card.dataset.brfDone = "1";
      card.classList.remove("brf-pending");
      state.exempted.add(bvid);
      return;
    }

    const { ctx: preparedCtx, needs } = getPreparedCtx(settings, engine);
    // 主站与搜索页的远程指标默认关（home.remote / search.remote），要用得自己打开；播放页行为不变
    const homeNow = isHomePage();
    const searchNow = isSearchPage();
    const remoteAllowed =
      settings.remoteEnabled &&
      (!homeNow || settings.home?.remote === true) &&
      (!searchNow || settings.search?.remote === true);
    const useRemote = remoteAllowed && (needs.tags || needs.up);
    const evalCtx = { ...preparedCtx, remoteEnabled: remoteAllowed, now: Date.now(), remote: {} };
    let res = engine.evaluate(item, evalCtx);

    // 本地规则已经能定案 → 不发任何远程请求
    if (res.decision === "block") {
      applyBlock(card, item, res);
      return;
    }

    if (res.decision === "pending" && useRemote) {
      // 主站 / 搜索页：不在视口附近就先不算，也不标成已完成，滚到时再扫一次
      if ((homeNow || searchNow) && !nearViewport(card)) {
        state.deferredRemote++;
        return;
      }
      card.classList.add("brf-pending");
      const remote = await fetchRemote(item, needs);
      if (gen !== state.gen) {
        card.classList.remove("brf-pending");
        return;
      }
      res = engine.evaluate(item, { ...preparedCtx, remoteEnabled: remoteAllowed, now: Date.now(), remote });
      card.classList.remove("brf-pending");
    }

    if (gen !== state.gen) return;
    card.dataset.brfDone = "1";

    if (res.decision === "block") {
      applyBlock(card, item, res);
    } else if (res.decision === "pending") {
      // 远程数据拿不到（超时/风控）→ 放行，绝不误杀
      card.classList.remove("brf-pending");
    }
  }

  // 规则引擎以 ES module 形式复用（web_accessible_resources 里已声明）。
  // 加载失败时退化为「不判定」，宁可不过滤也不要把页面搞坏。
  let enginePromise = null;
  function loadEngine() {
    if (!enginePromise) {
      enginePromise = import(chrome.runtime.getURL("src/lib/rules.js")).catch((e) => {
        log("规则引擎加载失败", e);
        return {
          evaluate: () => ({ decision: "pass", hits: [], pending: [], reason: null }),
        };
      });
    }
    return enginePromise;
  }

  // 推广卡判据同样是 ES module（web_accessible_resources 里已声明）。
  // 加载失败就退化为「不做推广卡过滤」，宁可漏杀也不能报错。
  let promoPromise = null;
  function loadPromo() {
    if (!promoPromise) {
      promoPromise = import(chrome.runtime.getURL("src/lib/promo.js")).catch((e) => {
        log("推广判据加载失败", e);
        return null;
      });
    }
    return promoPromise;
  }

  function applyBlock(card, item, res) {
    // 先打上完成标记，否则 hide 模式下每轮扫描都会重复记一条日志
    card.dataset.brfDone = "1";
    state.filtered.set(item.bvid, res.reason || "命中规则");
    // 已经被摘过一次就保留原来那条恢复记录（里面存着正确的父节点和位置）
    if (!state.removed.has(item.bvid)) {
      state.removed.set(item.bvid, {
        node: card,
        parent: card.parentElement,
        next: card.nextElementSibling,
        at: Date.now(),
      });
    }
    // 控制内存：只留最近 120 个可恢复节点
    if (state.removed.size > 120) {
      const oldest = [...state.removed.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) state.removed.delete(oldest[0]);
    }
    removeCard(card, item.bvid);
    ask("LOG_HIT", {
      entry: {
        bvid: item.bvid,
        title: item.title,
        ownerName: item.ownerName,
        reason: res.reason,
        ruleIds: (res.hits || []).map((h) => h.ruleId),
        pageBvid: state.pageBvid,
        ts: Date.now(),
      },
    });
  }

  // 诊断用：记录每次摘掉的节点长什么样，方便排查「摘错东西」
  function noteRemove(card, bvid) {
    const r = card.getBoundingClientRect ? card.getBoundingClientRect() : { width: 0, height: 0 };
    const rec = {
      bvid,
      tag: card.tagName,
      cls: String(card.className || "").slice(0, 60),
      w: Math.round(r.width),
      h: Math.round(r.height),
      kids: card.querySelectorAll ? card.querySelectorAll("*").length : 0,
      at: Date.now(),
    };
    if (!state.removeLog) state.removeLog = [];
    state.removeLog.unshift(rec);
    if (state.removeLog.length > 60) state.removeLog.pop();
  }

  // 批量写入隐藏/移除操作，防止多张卡片连续命中时「读布局 → 改样式 → 强制重排」交替发生
  let pendingHideOps = [];
  let hideFlushScheduled = false;

  function flushHideOps() {
    hideFlushScheduled = false;
    if (!pendingHideOps.length) return;
    const ops = pendingHideOps;
    pendingHideOps = [];
    const s = state.settings;
    const hideMode = s && s.action === "hide";
    for (const op of ops) {
      if (op.gen !== state.gen || !op.target || !op.target.isConnected) continue;
      if (hideMode) {
        op.target.classList.add("brf-hidden");
      } else {
        op.target.remove();
      }
    }
  }

  function removeCard(card, bvid) {
    // 主站需要连外层 wrapper 一起藏，否则整行被过滤后会在网格里留下空洞
    const target = collapseTarget(card);
    noteRemove(target, bvid);
    const rec = state.removed.get(bvid);
    if (rec) rec.node = target;
    if (!rec) {
      state.removed.set(bvid, {
        node: target,
        parent: target.parentElement,
        next: target.nextElementSibling,
        at: Date.now(),
      });
    }
    pendingHideOps.push({ target, gen: state.gen });
    if (!hideFlushScheduled) {
      hideFlushScheduled = true;
      queueMicrotask(flushHideOps);
    }
  }

  /** 把一张被藏/被摘掉的卡片放回原位，并清掉判定标记（两处恢复都要用，故单独抽出来） */
  function restoreNode(rec) {
    const node = rec?.node;
    if (!node) return;
    // hide 模式下节点一直在 DOM 里，只是加了隐藏类，直接去类就行，别乱挪位置
    if (!node.isConnected && rec.parent && rec.parent.isConnected) {
      try {
        rec.parent.insertBefore(node, rec.next && rec.next.isConnected ? rec.next : null);
      } catch {
        /* 原位置没了就算了 */
      }
    }
    if (node.dataset) node.dataset.brfDone = "0";
    node.classList.remove("brf-hidden", "brf-pending");
  }

  /** 设置变了：把摘掉的卡片放回去重新判定 */
  function restoreAll() {
    pendingHideOps.length = 0;
    for (const [, rec] of state.removed) restoreNode(rec);
    state.removed.clear();
    state.filtered.clear();
    // 类别开关藏掉的是没有 bvid 的非视频卡，不在 removed 里，单独恢复
    for (const el of state.catHidden) {
      if (el && el.isConnected) {
        el.classList.remove("brf-hidden");
        delete el.dataset.brfCat;
      }
    }
    state.catHidden.clear();
    state.catCount = 0;
    // 播放页侧栏推广卡（同样没有 bvid，不在 removed 里）
    for (const el of state.promoHidden.keys()) {
      if (el && el.isConnected) {
        el.classList.remove("brf-hidden");
        if (el.dataset) delete el.dataset.brfPromo;
      }
    }
    state.promoHidden.clear();
    state.promoCount = 0;
    state.exempted.clear();
    for (const el of document.querySelectorAll("[data-brf-done]")) {
      el.dataset.brfDone = "0";
    }
  }

  // ------------------------------------------------------ 主站类别开关

  // 卡面角标文案 → 类别。
  //
  // 为什么需要它：漫画/赛事/电影 这几类卡片其实都是普通视频卡或 floor 卡，链接可能是
  // 普通视频页（实测赛事卡指向 https://www.bilibili.com/video/BV…），光看链接分不出来。
  // 首页 bundle 里这类卡的结构是 `.badge > .floor-title`，文字来自数据；但按项目规矩
  // 不依赖 class 名，所以改成「在卡片内找叶子节点、文本恰好等于下表里的词」。
  // 只认固定词表，所以数字（播放量、时长）不会被误认。
  const BADGE_LABELS = {
    漫画: "manga",
    赛事: "esports",
    电影: "movie",
    影视: "movie",
    纪录片: "movie",
    片单: "movie",
    番剧: "bangumi",
    国创: "bangumi",
    课堂: "course",
    课程: "course",
    直播: "live",
    广告: "ad",
    推广: "promo",
    赞助: "promo",
  };

  /** 从卡面角标认类别。只扫有限数量的叶子节点，守住扫描耗时。 */
  function badgeKind(unit) {
    let n = 0;
    for (const el of unit.querySelectorAll("span, div, i, em")) {
      if (++n > 40) break;
      if (el.children.length > 0) continue; // 只看叶子节点，标题/UP 名这类容器直接跳
      const t = (el.textContent || "").trim();
      if (!t || t.length > 4) continue;
      const kind = BADGE_LABELS[t];
      if (kind) return kind;
    }
    return "";
  }

  /**
   * 类别判定：先看卡面角标（覆盖漫画/赛事/电影这类「挂角标的视频卡」），再看链接指向，
   * 最后才看广告标记。
   *
   * 番剧和影视的链接形状一样（/bangumi/play/），没有角标时靠卡面文案区分。
   */
  function classifyCard(unit) {
    if (!unit || !unit.querySelector) return "video";
    const byBadge = badgeKind(unit);
    if (byBadge) return byBadge;
    // 商业推广卡：B 站用它自己的打点域 cm.bilibili.com 做曝光/点击上报，
    // 卡片里的链接或 data-* 属性会指向 https://cm.bilibili.com/cm/api/fees/pc/sync…
    // 这是用户实测给的判据，比 class 名稳。
    if (
      unit.querySelector(
        '[href*="cm.bilibili.com"], [data-href*="cm.bilibili.com"], [data-url*="cm.bilibili.com"], [data-click-url*="cm.bilibili.com"], img[alt*="推广"], [title*="推广"]',
      )
    ) {
      return "promo";
    }
    if (unit.querySelector('a[href*="manga.bilibili.com"]')) return "manga";
    if (unit.querySelector('a[href*="live.bilibili.com"]')) return "live";
    if (unit.querySelector('a[href*="/cheese/play/"]')) return "course";
    if (unit.querySelector('a[href*="/v/game/match"], a[href*="/v/esports"]')) return "esports";
    if (unit.querySelector('a[href*="/bangumi/play/"]')) {
      const t = cardText(unit).slice(0, 120);
      return /电影|影视|纪录片|片单/.test(t) ? "movie" : "bangumi";
    }
    if (unit.querySelector('[class*="ad-report"], [class*="ad-floor"], [class*="advert"]')) return "ad";
    const txt = cardText(unit).slice(0, 80);
    if (/(^|\s)广告(\s|$)/.test(txt)) return "ad";
    return "video";
  }

  /** 把列表容器展开成一张张卡（行容器里放多张卡时往下一层） */
  function cardUnits(root) {
    const units = [];
    const walk = (node, depth) => {
      for (const child of node.children) {
        if (bvidsIn(child).size > 1) {
          if (depth < 3) walk(child, depth + 1);
          continue;
        }
        units.push(child);
      }
    };
    walk(root, 0);
    return units;
  }

  const catKindCache = new WeakMap();

  /**
   * 非视频卡走不了规则引擎（没有 bvid，也没有 stat），所以只能按类别整类隐藏。
   * 开关是「打开 = 不显示」，默认全关。开关变化会走 restoreAndRescan，这里只负责按当前设置对齐状态。
   */
  function applyCategoryToggles() {
    const home = state.settings && state.settings.home;
    if (!isHomePage() || !home || home.enabled === false) return 0;
    const root = listRoot && listRoot.isConnected ? listRoot : learnHomeRoot();
    if (!root) return 0;
    const off = home.hide || {};
    const anyHide = Object.values(off).some(Boolean);
    if (!anyHide && !state.catHidden.size) {
      state.catCount = 0;
      return 0;
    }
    let hidden = 0;
    for (const unit of cardUnits(root)) {
      const cached = catKindCache.get(unit);
      const kids = unit.children ? unit.children.length : 0;
      let kind;
      if (cached && cached.kids === kids) {
        kind = cached.kind;
      } else {
        kind = classifyCard(unit);
        catKindCache.set(unit, { kind, kids });
      }
      if (kind === "video") continue;
      const want = off[kind] === true;
      const isHidden = state.catHidden.has(unit);
      if (want && !isHidden) {
        unit.dataset.brfCat = kind;
        unit.classList.add("brf-hidden");
        state.catHidden.add(unit);
        hidden++;
      } else if (!want && isHidden) {
        unit.classList.remove("brf-hidden");
        delete unit.dataset.brfCat;
        state.catHidden.delete(unit);
      } else if (want) {
        // 已记录过但类可能被框架 patch 冲掉，补回
        unit.classList.add("brf-hidden");
        hidden++;
      }
    }
    state.catCount = hidden;
    return hidden;
  }

  // -------------------------------------------------- 播放页侧栏推广卡
  //
  // 右侧推荐区偶尔会在第一个位置插一张运营推广卡（指向 /toy/、/blackboard/ 活动页，
  // 或带 spm_id_from=333.788.specialRecommendByOp），底部还有 ad-report 广告横幅。
  // 这些卡没有 bvid、没有 stat，进不了规则引擎，只能按推广信号整卡隐藏。
  // 判据在 src/lib/promo.js（纯逻辑，有单测）；这里只负责找卡片容器、加隐藏类、能恢复。

  const PROMO_SCOPE_SEL =
    '[class*="right-container"], [class*="rcmd"], [class*="recommend"], #reco_list, [class*="reco_"], [class*="playlist"], [class*="watch-later"], [class*="watchlater"]';
  const AD_SELECTOR = '[class*="ad-report"], [class*="ad-floor"], [class*="advert"]';

  /**
   * 推广卡的扫描范围：从列表容器往上爬到「整个右侧栏」。
   * 必须比 listRoot 大一层：运营推广卡可能被塞在 .next-play 里（和第一张视频卡同级），
   * 底部广告横幅则是 .recommend-list-v1 的兄弟节点，只在 listRoot 里扫会漏掉。
   *
   * 但范围必须仍然是「侧栏那一列」。踩过的坑：/list/watchlater 这类页面上
   * RECO_ROOTS 里 `[class*='playlist']` 会匹到整个页面容器（实测 1559×1721），
   * 于是推广卡扫描变成了全页扫描——导航里那个活动入口（/festival/S16）被当成
   * 推广链接，promoCardOf() 往上爬到 .left-entry，把 logo + 菜单整块藏掉。
   * 所以这里每一层候选都要过 isColumn()，宽过视口 62% 的一律不当侧栏。
   */
  let cachedPromoScope = null;
  function promoScope() {
    const now = Date.now();
    if (
      cachedPromoScope &&
      cachedPromoScope.root === listRoot &&
      cachedPromoScope.scope &&
      cachedPromoScope.scope.isConnected &&
      now - cachedPromoScope.at < 4000
    ) {
      return cachedPromoScope.scope;
    }
    let base = null;
    if (listRoot && listRoot.isConnected && isColumn(listRoot)) base = listRoot;
    if (!base) {
      for (const sel of RECO_ROOTS) {
        let cand = null;
        try {
          cand = document.querySelector(sel);
        } catch {
          cand = null;
        }
        if (cand && isColumn(cand)) {
          base = cand;
          break;
        }
      }
    }
    if (!base) return null; // 找不到可信的侧栏就不做推广卡过滤（宁可漏杀）
    let pick = null;
    let n = base;
    for (let i = 0; i < 4 && n && n !== document.body && n !== document.documentElement; i++) {
      try {
        if (n.matches && n.matches(PROMO_SCOPE_SEL) && isColumn(n)) pick = n;
      } catch {
        /* 选择器不兼容就算了 */
      }
      n = n.parentElement;
    }
    const scope = pick || base;
    cachedPromoScope = { root: listRoot, scope, at: now };
    return scope;
  }

  /**
   * 从推广链接往上找卡片容器。
   *
   * 与 findCardRoot 的区别：目标卡里**没有 bvid**，所以「父节点里出现 bvid 就停」
   * 就是唯一的边界信号——再往上就是真正的推荐列表层，不能摘。
   * 全程用 plausibleCard 把关（高度/宽度/不含导航与播放器），宁可漏杀不可摘错。
   */
  function promoCardOf(anchor, scope) {
    if (!anchor) return null;
    // 导航里的活动入口（/festival/…）带推广信号，但它不是卡片，绝不能往上爬到导航块
    if (anchor.closest && anchor.closest(HEADER_SEL)) return null;
    let pick = null;
    let node = anchor;
    for (let i = 0; i < 10; i++) {
      const p = node.parentElement;
      if (!p || p === scope || p === document.body || p === document.documentElement) break;
      if (p === listRoot || (listRoot && p.contains(listRoot))) break;
      if (p.children.length > 40) break;
      if (bvidsIn(p).size !== 0) break; // 进列表层了
      if (!plausibleCard(p)) break;
      pick = p;
      node = p;
    }
    if (pick) return pick;
    return plausibleCard(anchor) ? anchor : null;
  }

  /** 广告位容器：从内层往上合并到最外层的 ad-report / ad-floor 盒子 */
  function promoAdBlock(el, scope) {
    const promo = state.promo;
    if (!promo || !el) return null;
    let pick = el;
    for (let i = 0; i < 4; i++) {
      const p = pick.parentElement;
      if (!p || p === scope || p === document.body || p === document.documentElement) break;
      if (p === listRoot || (listRoot && p.contains(listRoot))) break;
      if (!promo.isAdClass(p.className)) break;
      if (!plausibleCard(p)) break;
      pick = p;
    }
    return plausibleCard(pick) ? pick : null;
  }

  /** 本轮应该藏哪些节点。返回 Map<元素, 原因> */
  function promoCardTargets() {
    const promo = state.promo;
    const scope = promoScope();
    if (!promo || !scope) return new Map();
    const found = new Map();

    // 1) 推广链接：活动页 / 运营推荐位 / 打点域
    for (const a of scope.querySelectorAll("a[href]")) {
      const sig = promo.promoLinkSignal(a.getAttribute("href"));
      if (!sig) continue;
      const card = promoCardOf(a, scope);
      if (card && !found.has(card)) found.set(card, sig);
    }

    // 2) 广告位 class：右侧底部那种没有可识别链接的横幅
    for (const el of scope.querySelectorAll(AD_SELECTOR)) {
      const block = promoAdBlock(el, scope);
      if (block && !found.has(block)) found.set(block, promo.adReason(block.className));
    }

    // 只留最外层：广告位里层往往还嵌着 ad-report-inner 之类的节点
    const list = [...found.entries()];
    return new Map(list.filter(([el]) => !list.some(([other]) => other !== el && other.contains(el))));
  }

  let promoDirty = true;
  let lastPromoWant = null;

  /**
   * 按设置对齐推广卡：该藏的藏、该恢复的恢复（关掉开关不用刷新页面）。
   * 只在播放页 / 列表页跑：首页有自己的类别开关（applyCategoryToggles），搜索页走 applySearchPromoFilter。
   */
  function applyPromoFilter() {
    const s = state.settings;
    if (!s || s.enabled === false) return 0;
    if (!isPlaybackPage()) return 0;
    const want = !s.video || s.video.hidePromo !== false;

    if (!promoDirty && lastPromoWant === want) {
      let allAlive = true;
      for (const el of state.promoHidden.keys()) {
        if (!el || !el.isConnected) {
          allAlive = false;
          break;
        }
        if (!el.classList.contains("brf-hidden")) el.classList.add("brf-hidden");
      }
      if (allAlive) return state.promoCount;
    }

    const scope = want ? promoScope() : null;
    if (want && !scope) return state.promoCount;
    const targets = want ? promoCardTargets() : new Map();

    for (const el of [...state.promoHidden.keys()]) {
      if (!targets.has(el) || !el.isConnected) {
        if (el && el.classList) {
          el.classList.remove("brf-hidden");
          if (el.dataset) delete el.dataset.brfPromo;
        }
        state.promoHidden.delete(el);
      }
    }

    let n = 0;
    for (const [el, reason] of targets) {
      if (!el || !el.isConnected) continue;
      if (!state.promoHidden.has(el)) {
        if (el.dataset) el.dataset.brfPromo = "1";
        state.promoHidden.set(el, { reason });
        log("隐藏推广卡", reason, String(el.className || "").slice(0, 40));
      }
      // 无论是新藏还是已记录，都补一次类（框架 patch 可能把 class 重写掉）
      el.classList.add("brf-hidden");
      n++;
    }
    promoDirty = false;
    lastPromoWant = want;
    state.promoCount = n;
    return n;
  }

  // ------------------------------------------------ 搜索页商业推广与广告
  //
  // 实测（2026-12）search.bilibili.com/all?keyword=python：
  //   1) 网格里的推广卡：在 div.video-list.row 里与普通视频卡同级，无 /video/BV 链接，
  //      链接指向 //cm.bilibili.com/cm/api/fees/pc/sync/v2?...，带 .bili-video-card__stats--ad
  //      和 .ad-feedback-entry。
  //   2) 顶部品牌广告与活动/课程推广横幅：.brand-ad-list、.activity-game-list。
  // 护栏：包含普通视频、番剧、分页器或位于导航栏内的节点一律不碰。

  const SEARCH_GRID_AD_SEL =
    '[href*="cm.bilibili.com"], [data-href*="cm.bilibili.com"], [data-url*="cm.bilibili.com"], [data-click-url*="cm.bilibili.com"], .bili-video-card__stats--ad, .ad-feedback-entry, [class*="ad-report"], [class*="ad-floor"], [class*="advert"]';
  const SEARCH_BANNER_SEL =
    '.brand-ad-list, .activity-game-list, [class*="brand-ad"], [class*="ad-report"], [class*="ad-floor"], [class*="advert"]';

  function searchPromoTargets() {
    const found = new Map();
    const promo = state.promo;

    // 1) 视频网格内混入的无 bvid 商业推广卡
    const gridRoot = listRoot && listRoot.isConnected ? listRoot : document.querySelector(".video-list");
    if (gridRoot && gridRoot.isConnected) {
      for (const unit of cardUnits(gridRoot)) {
        if (!unit || !unit.isConnected) continue;
        if (unit.closest && unit.closest(HEADER_SEL)) continue;
        if (unit.querySelector('a[href*="/video/BV"]')) continue;
        let reason = "";
        if (unit.querySelector(SEARCH_GRID_AD_SEL)) {
          reason = "搜索网格商业推广卡";
        } else {
          const bk = badgeKind(unit);
          if (bk === "ad" || bk === "promo") reason = bk === "ad" ? "搜索网格广告卡" : "搜索网格推广卡";
        }
        if (reason && !found.has(unit)) found.set(unit, reason);
      }
    }

    // 2) 顶部品牌广告与活动/课程推广横幅
    const pageRoot =
      document.querySelector(".search-page-wrapper, .search-page, #i_cecream") || document.body;
    if (pageRoot) {
      const hasRealContent = (el) => {
        if (state.promoHidden.has(el)) return true;
        if (el.children.length === 0 && !String(el.textContent || "").trim()) return false;
        try {
          const r = el.getBoundingClientRect();
          if (r.height > 0) return true;
        } catch {
          /* ignore */
        }
        return String(el.textContent || "").trim().length > 0;
      };
      const isProtectedBanner = (el, explicitAd) => {
        if (!el || el === document.body || el === document.documentElement) return true;
        if (el.closest && el.closest(HEADER_SEL)) return true;
        if (el.querySelector(HEADER_SEL)) return true;
        if (el.querySelector('a[href*="/video/BV"], a[href*="/bangumi/play/"]')) return true;
        if (el.querySelector('.vui_pagenation, .pagenation, [class*="pagenation"], [class*="pagination"]')) return true;
        if (!explicitAd && el.querySelector('a[href*="space.bilibili.com"], .user-list, .media-list')) return true;
        return false;
      };

      for (const el of pageRoot.querySelectorAll(SEARCH_BANNER_SEL)) {
        if (!el.isConnected) continue;
        // 若已经在某个视频网格卡片内，交给上面的网格分支处理
        if (gridRoot && gridRoot.contains(el)) continue;
        if (isProtectedBanner(el, true)) continue;
        if (!hasRealContent(el)) continue;
        if (!found.has(el)) found.set(el, "搜索页广告/推广横幅");
      }

      for (const el of pageRoot.querySelectorAll(".search-all-list")) {
        if (!el.isConnected || found.has(el)) continue;
        if (gridRoot && (el === gridRoot || el.contains(gridRoot) || gridRoot.contains(el))) continue;
        if (isProtectedBanner(el, false)) continue;
        if (!hasRealContent(el)) continue;
        let reason = "";
        if (el.querySelector('[href*="cm.bilibili.com"], [data-href*="cm.bilibili.com"]')) {
          reason = "搜索页商业推广块";
        } else if (promo) {
          for (const a of el.querySelectorAll("a[href]")) {
            const sig = promo.promoLinkSignal(a.getAttribute("href"));
            if (sig) {
              reason = sig;
              break;
            }
          }
        }
        if (reason) found.set(el, reason);
      }
    }

    const list = [...found.entries()];
    return new Map(list.filter(([el]) => !list.some(([other]) => other !== el && other.contains(el))));
  }

  function applySearchPromoFilter() {
    const s = state.settings;
    if (!s || s.enabled === false || !isSearchPage()) return 0;
    const want = !s.search || s.search.hidePromo !== false;

    if (!promoDirty && lastPromoWant === want) {
      let allAlive = true;
      for (const el of state.promoHidden.keys()) {
        if (!el || !el.isConnected) {
          allAlive = false;
          break;
        }
        if (!el.classList.contains("brf-hidden")) el.classList.add("brf-hidden");
      }
      if (allAlive) return state.promoCount;
    }

    const targets = want ? searchPromoTargets() : new Map();

    for (const el of [...state.promoHidden.keys()]) {
      if (!targets.has(el) || !el.isConnected) {
        if (el && el.classList) {
          el.classList.remove("brf-hidden");
          if (el.dataset) delete el.dataset.brfPromo;
        }
        state.promoHidden.delete(el);
      }
    }

    let n = 0;
    for (const [el, reason] of targets) {
      if (!el || !el.isConnected) continue;
      if (!state.promoHidden.has(el)) {
        if (el.dataset) el.dataset.brfPromo = "1";
        state.promoHidden.set(el, { reason });
        log("隐藏搜索推广", reason, String(el.className || "").slice(0, 40));
      }
      el.classList.add("brf-hidden");
      n++;
    }
    promoDirty = false;
    lastPromoWant = want;
    state.promoCount = n;
    return n;
  }

  // ------------------------------------------------------------ 扫描循环

  /**
   * 元数据晚到的卡片要重判。
   *
   * 坑：卡片可能在元数据到达之前就被判过一次。那时 item 来自 readCardFallback()，
   * ownerMid 是空、UP 名是从 DOM 抠的（可能被省略号截断），于是「已屏蔽的 UP」匹配不上，
   * 卡片被判成通过并打上 brf-done="1"。之后 SSR / related 接口补齐了 mid，
   * 但扫描循环看到 done="1" 就直接跳过——结果就是「刷新后屏蔽的 UP 又出来了，
   * 在 popup 里点一下重新扫描才又正常」（用户实测踩到）。
   *
   * ingestRelated() 把「新出现的」和「补齐了关键字段的」bvid 记进 state.rejudge，
   * 这里把它们退回未判状态：隐藏在先的先把节点复原，再交给 processCard 重判。
   */
  function applyPendingRejudge(candidates) {
    if (!state.rejudge.size) return;
    for (const { card, bvid } of candidates) {
      if (!card || !state.rejudge.has(bvid)) continue;
      if (card.__brfBusy) continue; // 正在判，下一轮再处理
      const rec = state.removed.get(bvid);
      if (rec) {
        restoreNode(rec);
        state.removed.delete(bvid);
      }
      state.filtered.delete(bvid);
      card.dataset.brfDone = "0";
      state.rejudge.delete(bvid);
    }
  }

  let scanTimer = null;

  function scheduleScan(delay = 120) {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      const t0 = performance.now();
      scan();
      const cost = performance.now() - t0;
      state.lastScanCost = Math.round(cost);
      if (cost > 60) log("扫描偏慢", Math.round(cost), "ms");
    }, delay);
  }

  function scan() {
    if (!isActiveOnPage()) return;
    if (document.hidden) return; // 后台标签页不干活
    state.pageBvid = currentPageBvid();
    state.deferredRemote = 0;
    // 先把非视频卡（番剧/影视/课程/直播/广告）按开关对齐，它们没有 bvid，不进候选
    if (isHomePage()) applyCategoryToggles();
    // 自愈：B 站框架 patch 时可能把卡片 class 整个重写，brf-hidden 会被冲掉（节点还在）。
    // 每轮扫描顺手补回，代价只是遍历最多 120 条记录；remove 模式的节点已不在 DOM，自然跳过。
    for (const rec of state.removed.values()) {
      const n = rec.node;
      if (n && n.isConnected && !n.classList.contains("brf-hidden")) n.classList.add("brf-hidden");
    }
    const candidates = collectCandidates();
    // 元数据补齐过的卡片退回未判状态（见 applyPendingRejudge）
    applyPendingRejudge(candidates);
    // 推广卡没有 bvid，不进候选；放在 collectCandidates 之后是为了用上刚学到的 listRoot
    if (isPlaybackPage()) applyPromoFilter();
    else if (isSearchPage()) applySearchPromoFilter();
    // 全部被摘掉后 candidates 会变 0，这时保留上一次的数值，避免 popup 显示「推荐条数 0」
    if (candidates.length) state.scanned = candidates.length;
    const exemptOwner = isPlaybackPage() ? pageOwner() : null;
    for (const { card, bvid } of candidates) {
      if (!card || !card.isConnected) continue;
      if (card.dataset.brfDone === "1" && card.dataset.brfBvid === bvid) continue;
      processCard(card, bvid, exemptOwner);
    }
    flushHideOps();
    syncObserverTarget();
  }

  // ------------------------------------------------------------ 快捷按钮

  let toolbar = null;
  let hoverCard = null;
  let hoverItem = null;

  function ensureToolbar() {
    if (toolbar) return toolbar;
    toolbar = document.createElement("div");
    toolbar.className = "brf-toolbar";
    toolbar.innerHTML = `
      <div class="brf-mini">
        <button class="brf-icon" data-brf-act="block-up" title="屏蔽此UP">⊘</button>
        <button class="brf-icon" data-brf-act="add-word" title="从标题里选词，组合成标题关键词">✎</button>
        <span class="brf-tip"></span>
      </div>
      <div class="brf-editor">
        <div class="brf-editor-head">
          <button class="brf-icon" data-brf-act="block-up" title="屏蔽此UP">⊘</button>
          <span class="brf-editor-label">从标题选词</span>
          <button class="brf-icon brf-icon--close" data-brf-act="close" title="关闭（Esc）">✕</button>
        </div>
        <div class="brf-title" data-brf-role="title"></div>
        <div class="brf-chars" data-brf-role="chars"></div>
        <div class="brf-inputwrap">
          <input class="brf-input" data-brf-role="input" placeholder="点上面的字，或直接输入；用 ，或 , 分隔多个词" />
        </div>
        <div class="brf-preview" data-brf-role="preview"></div>
      </div>
    `;
    toolbar.addEventListener("mousedown", (e) => e.stopPropagation());
    toolbar.addEventListener("click", onToolbarClick);
    toolbar.addEventListener("keydown", onToolbarKey);
    toolbar.addEventListener("input", (e) => {
      if (e.target && e.target.matches && e.target.matches('[data-brf-role="input"]')) updatePreview();
    });
    document.body.appendChild(toolbar);
    return toolbar;
  }

  function positionToolbar(card) {
    if (!card || !card.isConnected) return;
    const t = ensureToolbar();
    t.classList.add("brf-toolbar--on");

    const r = card.getBoundingClientRect();
    // 先摆上去再量尺寸，避免展开后超出视口
    t.style.top = "0px";
    t.style.left = "0px";
    const box = t.getBoundingClientRect();
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const open = t.classList.contains("brf-toolbar--open");

    let left;
    let top;
    if (open) {
      // 展开态：从卡片左上角铺开，盖住内容也无所谓（用完就关）
      left = r.left + 8;
      top = r.top + 4;
    } else {
      // 收起态：贴在卡片右下角，尽量不挡封面和标题
      left = r.right - box.width - 2;
      top = r.bottom - box.height - 2;
    }

    if (left + box.width > vw - 6) left = vw - box.width - 6;
    if (left < 6) left = 6;
    if (top + box.height > vh - 6) top = vh - box.height - 6;
    if (top < 6) top = 6;

    t.style.left = `${Math.round(left)}px`;
    t.style.top = `${Math.round(top)}px`;
  }

  function hideToolbar(force) {
    if (!toolbar || !toolbar.classList.contains("brf-toolbar--on")) return;
    // 用户正在输入时不隐藏，否则刚打的字就没了（滚动页面也会触发这里）
    if (!force) {
      const ae = document.activeElement;
      if (ae && ae.matches && ae.matches('[data-brf-role="input"]')) return;
    }
    toolbar.classList.remove("brf-toolbar--on");
    hoverCard = null;
    hoverItem = null;
  }

  function onMouseOver(e) {
    if (!isActiveOnPage() || !state.settings?.quickButtons) return;
    const target = e.target;
    if (!(target instanceof Element)) return;
    // 鼠标在工具栏自己身上时不要重新定位
    if (toolbar && toolbar.contains(target)) return;
    const anchor = target.closest('a[href*="/video/BV"]');
    if (!anchor) return;
    const bvid = extractBvid(anchor.getAttribute("href"));
    if (!bvid || bvid === state.pageBvid) return;
    const card = findCardRoot(anchor);
    if (!card || card === hoverCard) return;
    hoverCard = card;
    hoverItem = state.related.get(bvid) || readCardFallback(card, bvid);
    positionToolbar(card);
    // 换卡片时收起编辑器，避免上一个视频的拆字残留
    closeEditor();
  }

  // ------------------------------------------------------ 标题拆字编辑器

  function closeEditor() {
    if (!toolbar) return;
    if (!toolbar.classList.contains("brf-toolbar--open")) return;
    toolbar.classList.remove("brf-toolbar--open");
    positionToolbar(hoverCard); // 缩回去，重新贴到卡片右下角
  }

  function openEditor() {
    if (!hoverItem || !toolbar) return;
    toolbar.classList.add("brf-toolbar--open");
    renderTitleTokens(hoverItem.title || "");
    updatePreview();
    positionToolbar(hoverCard); // 尺寸变了，重新定位
    const input = toolbar.querySelector('[data-brf-role="input"]');
    if (input) input.focus();
  }

  function renderTitleTokens(title) {
    const titleEl = toolbar.querySelector('[data-brf-role="title"]');
    const chars = toolbar.querySelector('[data-brf-role="chars"]');
    if (!titleEl || !chars) return;
    titleEl.textContent = title || "（这个卡片没有标题）";
    chars.innerHTML = "";

    const engine = state.engine;
    const tokens = engine && engine.tokenizeTitle ? engine.tokenizeTitle(title) : [];
    if (!tokens.length) {
      chars.innerHTML = '<span class="brf-chars-empty">标题里没有可选的字符</span>';
      return;
    }
    for (const tk of tokens) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "brf-char";
      b.dataset.token = tk;
      if (/^\s+$/.test(tk)) {
        b.classList.add("brf-char--space");
        b.textContent = "␣";
        b.title = "空格";
      } else if (engine.hasPunct && engine.hasPunct(tk)) {
        b.classList.add("brf-char--punct");
        b.textContent = tk;
        b.title = "标点符号，加入后可能误伤较多视频";
      } else {
        b.textContent = tk;
      }
      chars.appendChild(b);
    }
  }

  function updatePreview() {
    const engine = state.engine;
    const input = toolbar.querySelector('[data-brf-role="input"]');
    const box = toolbar.querySelector('[data-brf-role="preview"]');
    if (!engine || !input || !box) return;

    const words = engine.splitKeywordInput(input.value);
    box.innerHTML = "";
    if (!words.length) {
      const hint = document.createElement("span");
      hint.className = "brf-preview-empty";
      hint.textContent = "用 ， 或 , 分隔多个词，回车提交";
      box.appendChild(hint);
      return;
    }
    for (const w of words) {
      const chip = document.createElement("span");
      chip.className = "brf-chip";
      chip.textContent = engine.displayKeyword(w);
      if (engine.hasSpace(w)) chip.classList.add("brf-chip--space");
      if (engine.hasPunct(w)) chip.classList.add("brf-chip--warn");
      box.appendChild(chip);
    }
    if (words.some((w) => engine.hasPunct(w))) {
      const warn = document.createElement("div");
      warn.className = "brf-warn";
      warn.textContent = "⚠ 含标点的词容易大范围误伤，确认后再提交";
      box.appendChild(warn);
    }
  }

  async function submitWords() {
    const engine = state.engine;
    const input = toolbar.querySelector('[data-brf-role="input"]');
    const words = engine.splitKeywordInput(input.value);
    if (!words.length) {
      flashToolbar("没有可提交的词");
      return;
    }
    const res = await ask("ADD_TITLE_KEYWORDS", { words });
    input.value = "";
    updatePreview();
    const added = res && res.added ? res.added : 0;
    flashToolbar(added ? `已加入 ${added} 个标题词` : "这些词已经在关键词库里了");
    restoreAndRescan();
    setTimeout(() => hideToolbar(true), 1600);
  }

  // ------------------------------------------------------ 工具栏事件

  async function onToolbarClick(e) {
    // 先处理拆字按钮：点字 → 追加到输入框
    const ch = e.target.closest(".brf-char");
    if (ch && toolbar.contains(ch)) {
      const input = toolbar.querySelector('[data-brf-role="input"]');
      input.value += ch.dataset.token || "";
      input.focus();
      updatePreview();
      return;
    }

    const btn = e.target.closest("[data-brf-act]");
    if (!btn) return;
    const act = btn.dataset.brfAct;

    if (act === "block-up") {
      if (!hoverItem) return;
      if (!hoverItem.ownerMid && !hoverItem.ownerName) {
        flashToolbar("拿不到 UP 信息");
        return;
      }
      const res = await ask("BLACKLIST_UP", { mid: hoverItem.ownerMid, name: hoverItem.ownerName });
      // 提示要留够时间让人看到，不能刷完就藏
      flashToolbar(res && res.changed === false ? "这个 UP 已在黑名单里" : "已屏蔽，可在扩展设置里管理");
      restoreAndRescan();
      setTimeout(() => hideToolbar(true), 1600);
    } else if (act === "add-word") {
      openEditor();
    } else if (act === "close") {
      closeEditor();
    }
  }

  async function onToolbarKey(e) {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || !input.matches('[data-brf-role="input"]')) return;
    if (e.key === "Escape") {
      input.value = "";
      updatePreview();
      closeEditor();
      return;
    }
    if (e.key !== "Enter") return;
    e.preventDefault();
    await submitWords();
  }

  let flashTimer = null;
  function flashToolbar(text) {
    if (!toolbar) return;
    let tip = toolbar.querySelector(".brf-tip");
    if (!tip) {
      tip = document.createElement("span");
      tip.className = "brf-tip";
      toolbar.querySelector(".brf-row").appendChild(tip);
    }
    tip.textContent = text;
    tip.classList.add("brf-tip--on");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => tip.classList.remove("brf-tip--on"), 1800);
  }

  const IGNORED_MUTATION_SEL =
    '#bilibili-player, .bpx-player-container, #danmukuBox, [class*="danmaku"], #comment, #commentapp, .reply-list, .brf-toolbar';
  let obs = null;
  let currentObserveTarget = null;

  function syncObserverTarget(force = false) {
    if (!obs) return;
    if (!isActiveOnPage()) {
      if (currentObserveTarget) {
        obs.disconnect();
        currentObserveTarget = null;
      }
      return;
    }
    let desired = null;
    if (isHomePage()) {
      desired = listRoot && listRoot.isConnected ? listRoot : document.documentElement;
    } else if (isSearchPage()) {
      // 搜索页翻页 / 切标签时 Vue 可能替换整个 .video-list，所以监听外层容器
      desired = document.querySelector(".search-page-wrapper, #i_cecream") || document.documentElement;
    } else {
      const ps = promoScope();
      if (ps && ps.isConnected) desired = ps;
      else if (listRoot && listRoot.isConnected) desired = recScope(listRoot);
      else desired = document.documentElement;
    }
    if (force || desired !== currentObserveTarget || !currentObserveTarget?.isConnected) {
      obs.disconnect();
      obs.observe(desired, { childList: true, subtree: true });
      currentObserveTarget = desired;
    }
  }

  function notifyPageLeave(token) {
    if (!token) return;
    try {
      chrome.runtime.sendMessage({ type: "PAGE_LEAVE", pageToken: token }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      /* 忽略 */
    }
  }

  function restoreAndRescan() {
    state.gen++;
    promoDirty = true;
    cachedRecScope = null;
    cachedPromoScope = null;
    restoreAll();
    syncObserverTarget(true);
    setTimeout(() => scan(), 60);
    // 双保险：B 站重渲染可能比我们慢一拍，0.9 秒后再扫一次
    setTimeout(() => scan(), 900);
  }

  // ---------------------------------------------------------------- 初始化

  /** 对一个 Item 来说「决定性」的字段：这些字段是空的时候判出来的结果不可信，补齐后必须重判 */
  const DECISIVE_FIELDS = [
    "ownerMid",
    "ownerName",
    "title",
    "duration",
    "view",
    "like",
    "coin",
    "favorite",
    "reply",
    "pubdate",
    "tname",
    "tags",
  ];

  /** 内联兜底：state.engine 尚未加载完时也能把搜索页标题与时长解析正确 */
  function fallbackCleanTitle(title, isSearchShape) {
    const s = String(title ?? "");
    if (!s) return "";
    if (!isSearchShape && !/<\/?em\b/i.test(s)) return s;
    return s
      .replace(/<\/?em(?:\s+[^>]*)?>/gi, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&amp;/g, "&");
  }

  function fallbackParseDuration(v) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const s = v.trim();
      if (!/^\d+:\d{2}(?::\d{2})?$/.test(s)) return null;
      const parts = s.split(":").map((p) => parseInt(p, 10));
      if (parts.some((n) => !Number.isFinite(n))) return null;
      return parts.reduce((acc, n) => acc * 60 + n, 0);
    }
    return null;
  }

  /**
   * 把一批原始条目并进 state.related。
   * 同一 bvid 可能来自多个数据源（SSR related / __pinia / 接口），
   * 各源字段完整度不同，所以是「合并」而不是「覆盖」：空字段不盖掉已有的值。
   */
  function ingestRelated(items, bvid) {
    if (!Array.isArray(items) || !items.length) return;
    const now = Date.now();
    const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    // 这批数据让哪些卡片「之前判过但现在有更好的依据」——它们必须重判
    const dirty = new Set();
    for (const raw of items) {
      if (!raw || !raw.bvid) continue;
      let incoming;
      if (state.engine?.itemFromRelated) {
        incoming = state.engine.itemFromRelated(raw);
      } else {
        const isSearchRaw = raw.type === "video" || typeof raw.play === "number" || typeof raw.arcurl === "string";
        let tags = null;
        if (Array.isArray(raw.tags)) {
          tags = raw.tags.map((t) => t.tag_name ?? t);
        } else if (typeof raw.tag === "string" && raw.tag.trim()) {
          const parsed = raw.tag
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
          tags = parsed.length ? parsed : null;
        }
        incoming = {
          bvid: raw.bvid,
          aid: raw.aid ?? null,
          title: fallbackCleanTitle(raw.title || "", isSearchRaw),
          duration: fallbackParseDuration(raw.duration),
          view: num(raw.stat?.view) ?? num(raw.play),
          like: num(raw.stat?.like) ?? num(raw.like),
          coin: num(raw.stat?.coin) ?? num(raw.coin),
          favorite: num(raw.stat?.favorite) ?? num(raw.favorites),
          reply: num(raw.stat?.reply) ?? num(raw.review),
          pubdate: num(raw.pubdate),
          ownerName: raw.owner?.name || raw.author || "",
          ownerMid: raw.owner?.mid ?? raw.mid ?? "",
          tname: raw.tname || raw.tnamev2 || raw.typename || "",
          tags,
          source: "api",
        };
      }
      if (!incoming) continue;
      incoming._at = now;
      const old = state.related.get(incoming.bvid);
      if (old) {
        // 合并：只补空值，不覆盖已有数据
        let filled = false;
        for (const k of Object.keys(incoming)) {
          if (k === "_at") continue;
          const cur = old[k];
          const empty = cur == null || cur === "" || (Array.isArray(cur) && !cur.length);
          if (empty && incoming[k] != null && incoming[k] !== "") {
            old[k] = incoming[k];
            if (DECISIVE_FIELDS.includes(k)) filled = true;
          }
        }
        old._at = now;
        if (filled) dirty.add(incoming.bvid);
      } else {
        state.related.set(incoming.bvid, incoming);
        // 这张卡可能已经被 DOM 兜底判过了（那时没有 mid），必须重判
        dirty.add(incoming.bvid);
      }
    }
    if (dirty.size) {
      state.relatedAt = now;
      for (const b of dirty) state.rejudge.add(b);
      // 数据一到就立刻重判，别让卡片先露脸
      scheduleScan(0);
    }
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d[CHANNEL] !== true) return;
    if (d.type === "related") ingestRelated(d.items, d.bvid);
    if (d.type === "page") {
      // 当前视频的 UP 到了。mid 可能和 DOM 兜底认出来的不一样（SPA 换视频、或第一次兜底认错了），
      // 那就把已判过的卡片全部退回未判重治，否则「木已成舟」的豁免/过滤不会再变。
      const prevMid = String(state.pageOwner?.mid || "");
      const nextMid = String(d.mid || "");
      state.pageOwner = { mid: nextMid, name: d.name || "", from: "ssr" };
      const alreadyWorked = state.filtered.size > 0 || state.exempted.size > 0 || state.removed.size > 0;
      if (prevMid !== nextMid && (prevMid || alreadyWorked)) {
        state.exempted.clear();
        restoreAndRescan();
      }
    }
  });

  // 兜底：SSR 状态没拿到（页面改版/被拦截）才自己请 SW 拉一次接口。
  // 故意等 2.5 秒，让 SSR 主路径先到位，避免每个页面白打一次接口。
  async function ensureRelated() {
    if (state.related.size > 0) return;
    const bvid = currentPageBvid();
    if (!bvid) return;
    const res = await ask("GET_RELATED", { bvid });
    if (res && Array.isArray(res.items) && res.items.length) {
      ingestRelated(res.items, bvid);
    }
  }

  async function init() {
    state.pageBvid = currentPageBvid();
    // 预加载规则引擎：兜底解析（extractViewFromText 等）需要它
    state.engine = await loadEngine();
    // 推广卡判据：侧栏推广卡没有 bvid，规则引擎用不上，靠它识别
    state.promo = await loadPromo();
    const s = await ask("GET_SETTINGS");
    state.settings = s || null;
    sendFingerprintOnce();

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes["brf_settings"]) return;
        ask("GET_SETTINGS").then((ns) => {
          if (!ns) return;
          const changed = JSON.stringify(ns) !== JSON.stringify(state.settings);
          state.settings = ns;
          sendFingerprintOnce();
          if (changed) restoreAndRescan();
        });
      });
    } catch {
      /* 老版本浏览器没有 storage.onChanged 时忽略 */
    }

    setTimeout(ensureRelated, 2500);
    setTimeout(ensureRelated, 6000);

    obs = new MutationObserver((records) => {
      if (!isActiveOnPage()) return;
      // 忽略播放器弹幕、评论区、工具栏自身的变化，避免看视频时高频唤醒
      let relevant = false;
      for (let i = 0; i < records.length; i++) {
        const t = records[i].target;
        if (!(t instanceof Element) || !t.closest(IGNORED_MUTATION_SEL)) {
          relevant = true;
          break;
        }
      }
      if (!relevant) return;
      promoDirty = true;
      scheduleScan(350);
    });
    syncObserverTarget(true);

    document.addEventListener("mouseover", onMouseOver, true);
    document.addEventListener("scroll", () => hideToolbar(), true);
    window.addEventListener("pagehide", () => notifyPageLeave(pageToken));
    window.addEventListener(
      "resize",
      () => {
        cachedRecScope = null;
        cachedPromoScope = null;
      },
      { passive: true },
    );
    // 主站卡片多，远程指标只给视口附近的卡发请求；滚到新的卡片时补一次扫描
    window.addEventListener(
      "scroll",
      () => {
        if (!state.deferredRemote || !isActiveOnPage()) return;
        scheduleScan(250);
      },
      { passive: true },
    );

    // 保底检查：仅在尚未锁定推荐容器、容器脱离 DOM 或仍有待处理项时才补扫，空闲播放时不空转
    setInterval(() => {
      if (!isActiveOnPage() || document.hidden) return;
      const needRecovery =
        !listRoot ||
        !listRoot.isConnected ||
        !currentObserveTarget ||
        !currentObserveTarget.isConnected ||
        currentObserveTarget === document.documentElement ||
        state.rejudge.size > 0 ||
        state.deferredRemote > 0 ||
        state.scanned === 0;
      if (needRecovery) {
        syncObserverTarget(false);
        scheduleScan(50);
      }
    }, 2500);

    // SPA 内部跳转（翻页、切标签、换视频）
    let lastHref = location.href;
    function onRouteChange() {
      if (location.href === lastHref) return;
      lastHref = location.href;
      notifyPageLeave(pageToken);
      pageToken = newPageToken();
      state.gen++;
      state.pageBvid = currentPageBvid();
      // 先恢复旧页节点，防止 Vue 复用旧卡片 / wrapper 时把新页内容留在隐藏态
      restoreAll();
      if (isSearchPage()) {
        // 搜索页点第 2 页时，新页接口可能在轮询检测到 href 变化之前就已返回，
        // 这里保留 5 秒内刚入库的条目，避免把刚到的第 2 页元数据误清空。
        const cutoff = Date.now() - 5000;
        const kept = new Map();
        for (const [b, item] of state.related) {
          if ((item._at || 0) >= cutoff) kept.set(b, item);
        }
        state.related = kept;
        state.rejudge.clear();
        for (const b of kept.keys()) state.rejudge.add(b);
      } else {
        state.related.clear();
        state.rejudge.clear();
      }
      state.remoteCache.clear();
      state.remoteUsed = 0;
      state.filtered.clear();
      state.removed.clear();
      pendingHideOps.length = 0;
      state.promoHidden.clear();
      state.promoCount = 0;
      promoDirty = true;
      cachedRecScope = null;
      cachedPromoScope = null;
      // 换页了：当前 UP 与豁免名单都作废，重新取（inject.js 会在新页面上再发一次）
      state.pageOwner = { mid: "", name: "", from: "" };
      ownerDomAt = 0;
      state.exempted.clear();
      listRoot = null; // 新页面的列表容器可能换了
      state.relatedAt = 0;
      hideToolbar(true); // 换页了，强制收起
      syncObserverTarget(true);
      ensureRelated();
      scheduleScan(300);
    }
    window.addEventListener("popstate", onRouteChange);
    setInterval(onRouteChange, 1000);

    // popup 询问当前页状态
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return;
      if (msg.type === "BRF_PAGE_STATE") {
        sendResponse({
          pageBvid: state.pageBvid,
          scanned: state.scanned,
          filtered: state.filtered.size,
          remoteUsed: state.remoteUsed,
          lastScanCost: state.lastScanCost ?? null,
          hasRelated: state.related.size > 0,
          isHome: isHomePage(),
          isSearch: isSearchPage(),
          categoriesHidden: state.catCount || 0,
          promoHidden: state.promoCount || 0,
          deferredRemote: state.deferredRemote || 0,
          // 当前 UP 豁免：popup 里要能看出「它确实在干活」，否则用户会以为规则失效了
          exempted: state.exempted.size,
          pageOwnerMid: state.pageOwner?.mid || "",
          pageOwnerName: state.pageOwner?.name || "",
          hits: [...state.filtered.entries()].slice(0, 30).map(([bvid, reason]) => ({
            bvid,
            reason,
            title: state.related.get(bvid)?.title || "",
          })),
        });
        return true;
      }
      if (msg.type === "BRF_RESCAN") {
        restoreAndRescan();
        sendResponse({ ok: true });
        return true;
      }
      if (msg.type === "BRF_EXPLAIN") {
        // 诊断用：对每张候选卡片跑一次完全相同的判定，把「为什么过/为什么拦」摊开
        const engine = state.engine;
        const settings = state.settings;
        if (!engine || !settings) {
          sendResponse({ error: "引擎或设置未就绪" });
          return true;
        }
        const remoteAllowed =
          settings.remoteEnabled &&
          (!isHomePage() || settings.home?.remote === true) &&
          (!isSearchPage() || settings.search?.remote === true);
        const baseCtx = {
          rules: settings.rules,
          whitelist: settings.whitelist,
          blockedUps: settings.blockedUps,
          likeRateMinView: settings.likeRateMinView,
          remoteEnabled: remoteAllowed,
          now: Date.now(),
        };
        const out = [];
        const explainOwner = pageOwner();
        for (const { bvid, card } of collectCandidates()) {
          const item = state.related.get(bvid) || readCardFallback(card, bvid);
          const res = engine.evaluate(item, { ...baseCtx, remote: {} });
          // 逐字比对：把每个标题关键词在标题里试一遍，看哪些没命中
          const kwRule = settings.rules.find(
            (r) => r.metric === "titleKeyword" && r.op === "contains" && r.enabled !== false,
          );
          const words = kwRule
            ? (Array.isArray(kwRule.value) ? kwRule.value : String(kwRule.value || "").split(/[\n,，、;；|]+/))
            : [];
          const hay = String(item.title || "").toLowerCase();
          const miss = words
            .filter((w) => w !== "")
            .filter((w) => !hay.includes(String(w).toLowerCase()))
            .map((w) => ({
              raw: String(w),
              codes: [...String(w)].map((c) => c.codePointAt(0).toString(16)),
            }));
          const exempt = settings.video?.exemptCurrentUp === false
            ? null
            : engine.exemptCurrentOwner?.(item, explainOwner, { enabled: true }) || null;
          out.push({
            bvid,
            title: item.title || "",
            titleLen: (item.title || "").length,
            source: item.source || "?",
            decision: res.decision,
            reason: res.reason,
            // 豁免是调用方在 evaluate 之前做的短路，所以 decision 仍然是规则引擎的原判（可能是 block）；
            // effective 才是用户实际看到的结果（exempt = 没被藏）。
            exempt,
            effective: exempt ? "exempt" : res.decision,
            hiddenByUs: card ? card.classList.contains("brf-hidden") : null,
            tagsCount: Array.isArray(item.tags) ? item.tags.length : null,
            titleCharCount: (item.title || "").length,
            kwRuleId: kwRule ? kwRule.id : null,
            kwCount: words.length,
            unmatchedSample: miss.slice(0, 6),
          });
        }
        sendResponse({
          enabled: settings.enabled,
          action: settings.action,
          ruleCount: (settings.rules || []).length,
          titleKeywordRules: (settings.rules || [])
            .filter((r) => r.metric === "titleKeyword")
            .map((r) => ({
              id: r.id,
              enabled: r.enabled !== false,
              count: (Array.isArray(r.value) ? r.value : []).length,
              firstCodes: (Array.isArray(r.value) ? r.value : [])
                .slice(0, 6)
                .map((w) => ({ raw: String(w), codes: [...String(w)].map((c) => c.codePointAt(0).toString(16)) })),
            })),
          cards: out,
        });
        return true;
      }

      if (msg.type === "BRF_DEBUG") {
        // 调试用：把每个 anchor 解析到的卡片元素标识出来，便于看 dedupe 是不是误合并了
        const describeEl = (el) => {
          if (!el) return "none";
          let r = null;
          try {
            const b = el.getBoundingClientRect();
            r = [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)];
          } catch {
            r = null;
          }
          return `${el.tagName.toLowerCase()}.${String(el.className || "").slice(0, 50)} rect=${JSON.stringify(r)}`;
        };
        const cardIds = new WeakMap();
        let nextId = 1;
        const sig = (el) => {
          if (!el) return "none";
          if (!cardIds.has(el)) cardIds.set(el, nextId++);
          return `#${cardIds.get(el)}<${el.tagName.toLowerCase()} class="${String(el.className || "").slice(0, 40)}" kids=${el.children.length}>`;
        };
        const rows = [];
        for (const a of document.querySelectorAll('a[href*="/video/BV"]')) {
          const bvid = extractBvid(a.getAttribute("href"));
          if (!bvid || bvid === state.pageBvid) continue;
          rows.push({
            bvid,
            inRelated: state.related.has(bvid),
            card: sig(findCardRoot(a)),
            anchorCls: String(a.className || "").slice(0, 40),
          });
        }
        sendResponse({
          relatedSize: state.related.size,
          scanned: state.scanned,
          lastScanCost: state.lastScanCost,
          filteredKeys: [...state.filtered.keys()],
          removedKeys: [...state.removed.keys()],
          removeLog: state.removeLog || [],
          // 推广卡扫描范围：它一旦算错成整页，就可能把导航栏当广告卡藏掉
          roots: {
            listRoot: describeEl(listRoot),
            promoScope: describeEl(isPlaybackPage() ? promoScope() : null),
            promoHidden: [...state.promoHidden.keys()].map(describeEl),
          },
          rows,
        });
        return true;
      }
    });

    log("初始化完成", state.pageBvid);
    scheduleScan(200);
  }

  init();
})();
