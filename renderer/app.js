/**
 * app.js —— 渲染层逻辑（ideaNote 风格 · Q助理灵感笔记桌面客户端）
 * 依赖：window.ideaNote（preload）、window.Tags、window.Md
 *
 * 视图状态机：
 *  未登录 -> 登录视图（扫码 + 轮询）
 *  已登录 -> 主视图（侧边栏统计/热力图/标签 + 主区笔记流，数据源 Q助理灵感笔记）
 */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const QR_POLL_MS = 3000;

  const state = {
    authed: false,
    user: null,
    memos: [],
    filter: 'all',
    tag: null,
    day: null,           // 按天筛选：'YYYY-MM-DD'，点击热力图格子设置
    search: '',
    view: 'notes',       // 主视图状态：'notes' 全部笔记 | 'trash' 回收站
    trash: [],           // 回收站列表（含 deletedAt 删除时间）
    trashFailed: false,  // 回收站拉取失败标志（用于空态文案区分）
    editingId: null,
    pendingDeleteId: null,
    roamStack: [],
    pollTimer: null,
    pollSceneId: null,
    composer: null,
    composerImages: [],  // 顶部输入框待发送图片：[{ key, imageId, fileName, status, error }]
    draftTimer: null     // 草稿保存防抖定时器（未发送内容本地保留）
  };
  // 凭证被平台判死但本地登录态仍保留（主界面继续可用，只提示重新授权）
  let authExpiredState = false;

  // @ 下拉里用户实际选中的账号：昵称小写 → uid。
  // 正文只保存「@昵称」文本，同名不同 Q助理账号时（用户实报：选的是「王晔（朋友）」，
  // 通知却发给了「王晔（陌生人）」），只有这份选择映射能判定该发给谁。
  const mentionPicks = {};

  const el = {
    loginView: $('#login-view'),
    appView: $('#app-view'),
    qrImage: $('#qr-image'),
    qrLoading: $('#qr-loading'),
    qrStatus: $('#qr-status'),
    qrExpire: $('#qr-expire'),
    qrRefresh: $('#qr-refresh'),
    qzLoginModal: $('#qz-login-modal'),
    qzLoginQr: $('#qz-login-qr'),
    qzLoginStatus: $('#qz-login-status'),
    qzLoginRefresh: $('#qz-login-refresh'),
    qzLoginCancel: $('#qz-login-cancel'),
    shareModal: $('#share-modal'),
    shareClose: $('#share-close'),
    shareSearch: $('#share-search'),
    shareList: $('#share-list'),
    shareStatus: $('#share-status'),
    userAvatar: $('#user-avatar'),
    userName: $('#user-name'),
    syncRefresh: $('#sync-refresh'),
    userMenu: $('#user-menu'),
    userMenuBtn: $('#user-menu-btn'),
    userMenuBackdrop: $('#user-menu-backdrop'),
    userDropdownLogout: $('#user-dropdown-logout'),
    statMemos: $('#stat-memos'),
    statTags: $('#stat-tags'),
    statDays: $('#stat-days'),
    hmMonths: $('#hm-months'),
    heatmapGrid: $('#heatmap-grid'),
    heatmapTip: $('#heatmap-tip'),
    navAll: $('#nav-all'),
    navDaily: $('#nav-daily'),
    tagList: $('#tag-list'),
    btnTrash: $('#btn-trash'),
    trashCount: $('#trash-count'),
    appTitle: $('#app-title'),
    composerZone: $('.composer-zone'),
    btnFeedTop: $('#feed-top'),
    openDataPath: $('#open-data-path'),
    searchInput: $('#search-input'),
    btnFilter: $('#btn-filter'),
    composer: $('#composer'),
    composerImages: $('#composer-images'),
    composerSend: $('#composer-send'),
    tbTag: $('#tb-tag'),
    tbImage: $('#tb-image'),
    tbFont: $('#tb-font'),
    tbUl: $('#tb-ul'),
    tbOl: $('#tb-ol'),
    tbAt: $('#tb-at'),
    memoList: $('#memo-list'),
    emptyState: $('#empty-state'),
    legacyBar: $('#legacy-bar'),
    legacyImport: $('#legacy-import'),
    roamMask: $('#roam-mask'),
    roamDate: $('#roam-date'),
    roamContent: $('#roam-content'),
    roamNext: $('#roam-next'),
    toast: $('#toast'),
    checkUpdate: $('#check-update'),
    checkUpdateLabel: $('#check-update-label'),
    checkUpdateX: $('#check-update-x'),
    footerVersion: $('#footer-version'),
    updateBar: $('#update-bar'),
    updateText: $('#update-text'),
    updateProgress: $('#update-progress'),
    updateAction: $('#update-action'),
    updateClose: $('#update-close'),
    authBar: $('#auth-bar'),
    authBarText: $('#auth-bar-text'),
    authBarAction: $('#auth-bar-action'),
    authBarClose: $('#auth-bar-close')
  };

  // ---------- 工具 ----------
  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function dayKey(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /** ideaNote 风格完整时间：2026-08-20 13:51:06 */
  function formatFullTime(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
      + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function formatTime(ts) {
    const d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function dayLabel(ts) {
    const d = new Date(ts);
    const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 · ' + week[d.getDay()];
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  let toastTimer = null;
  function showToast(msg, ms) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), ms || 2600);
  }

  // ---------- 视图切换 ----------
  function showLogin() {
    state.authed = false;
    el.appView.classList.add('hidden');
    el.loginView.classList.remove('hidden');
  }

  function showApp(user) {
    state.authed = true;
    state.user = user;
    el.loginView.classList.add('hidden');
    el.appView.classList.remove('hidden');
    el.userName.textContent = user.nickname || '用户';
    if (user.avatar) el.userAvatar.src = user.avatar;
    else el.userAvatar.removeAttribute('src');
  }

  // ---------- 登录过期：保持主界面，绝不把人踢回登录页 ----------
  // 平台 refresh_token 可能被判失效（过期/重放），此时本地登录态与缓存都还在。
  // 用户诉求是「永远不要退出登录」：能恢复就静默恢复，恢复不了也必须让笔记继续可读，
  // 只在顶部提示 + 打开授权窗口，扫码一下即恢复（不丢界面、不丢数据）。
  function showAuthBar(text) {
    if (!el.authBar) return;
    if (text) el.authBarText.textContent = text;
    el.authBar.classList.remove('hidden');
  }

  function hideAuthBar() {
    if (el.authBar) el.authBar.classList.add('hidden');
  }

  function enterAuthExpired(message) {
    if (authExpiredState) return;   // 只进入一次，避免反复 toast/开窗
    authExpiredState = true;
    cancelAuthRetry();              // 自动重试无意义（主进程已隔离，不再打接口）
    showAuthBar('登录已过期，本地笔记仍可查看 · 点「重新授权」扫码恢复');
    showToast(message || '登录已过期，本地笔记不受影响。请扫码重新授权恢复同步', 6000);
    startQr();                      // 直接打开授权窗口，扫码即恢复
  }

  function exitAuthExpired() {
    if (!authExpiredState) return;
    authExpiredState = false;
    hideAuthBar();
  }

  // ---------- 扫码登录（Q助理开放平台 OAuth，内嵌授权窗口） ----------
  // 轮询已移到主进程（app-core），渲染层只负责触发与展示状态
  function stopPolling() {
    state.pollTimer = null;
    state.pollSceneId = null;
  }

  function setLoginStatus(text, kind) {
    el.qrStatus.textContent = text || '';
    el.qrStatus.className = 'qr-status' + (kind ? ' ' + kind : '');
  }

  async function startQr() {
    stopPolling();
    if (el.qrImage) el.qrImage.style.display = 'none';
    el.qrLoading.classList.remove('hidden');
    el.qrLoading.textContent = '正在打开授权窗口…';
    setLoginStatus('');
    el.qrExpire.textContent = '';
    try {
      await window.ideaNote.auth.start();
      el.qrLoading.classList.add('hidden');
      setLoginStatus('已打开授权窗口，请用 Q助理 App 扫码确认');
      el.qrExpire.textContent = '扫码确认后会自动完成登录';
    } catch (err) {
      el.qrLoading.classList.add('hidden');
      setLoginStatus('打开授权窗口失败：' + ((err && err.message) || '请稍后重试'), 'error');
    }
  }

  // 登录结果由主进程推送（成功 / 取消 / 超时）
  window.ideaNote.auth.onEvent(async (ev) => {
    if (!ev || !ev.type) return;
    if (ev.type === 'success') {
      exitAuthExpired();   // 重新授权成功：收起「登录已过期」提示条
      setLoginStatus('登录成功！', 'success');
      const user = await window.ideaNote.auth.get();
      if (user) {
        showApp(user);
        showToast('登录成功，正在同步灵感笔记…');
        await loadData(true);
        checkLegacy();
      }
    } else if (ev.type === 'error' || ev.type === 'expired') {
      setLoginStatus(ev.message || '授权未完成，请重试', 'error');
    }
  });

  // ---------- 数据 ----------
  function filteredMemos() {
    let list = state.memos;
    if (state.filter === 'tag' && state.tag) {
      list = list.filter((m) => (m.tags || []).includes(state.tag));
    }
    if (state.day) {
      list = list.filter((m) => dayKey(m.createdAt) === state.day);
    }
    if (state.search.trim()) {
      const q = state.search.trim().toLowerCase();
      list = list.filter((m) => (m.content || '').toLowerCase().includes(q));
    }
    return list;
  }

  // ---------- 侧边栏渲染 ----------
  function renderSidebar() {
    // 统计：笔记 / 标签 / 有记录的天数
    el.statMemos.textContent = state.memos.length;
    const counts = window.Tags.countByMemos(state.memos);
    el.statTags.textContent = counts.length;
    const days = new Set(state.memos.map((m) => dayKey(m.createdAt)));
    el.statDays.textContent = days.size;

    // 打卡热力图（最近 3 个自然月，GitHub 风格）
    renderHeatmap();

    // 导航选中态互斥：全部笔记（仅非回收站视图 + 无筛选时）/ 每日回顾（遮罩式，无持久选中）/ 回收站
    el.navAll.classList.toggle('active', state.view === 'notes' && state.filter === 'all' && !state.tag && !state.day);
    el.navDaily.classList.remove('active');
    el.btnTrash.classList.toggle('active', state.view === 'trash');

    // 回收站计数徽标：state.trash 由启动/删除后/进入回收站时后台刷新
    el.trashCount.textContent = String(state.trash.length);

    // 标签列表
    el.tagList.innerHTML = '';
    if (counts.length === 0) {
      const li = document.createElement('li');
      li.textContent = '暂无标签';
      li.style.cssText = 'padding:7px 12px;font-size:12.5px;color:#a08a70;';
      el.tagList.appendChild(li);
    } else {
      counts.forEach((t) => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.className = 'tag-item' + (state.filter === 'tag' && state.tag === t.name ? ' active' : '');
        btn.dataset.tag = t.name;
        const hash = document.createElement('span');
        hash.className = 'tag-hash';
        hash.textContent = '#';
        const name = document.createElement('span');
        name.textContent = t.name;
        const count = document.createElement('span');
        count.className = 'tag-count';
        count.textContent = t.count;
        btn.appendChild(hash); btn.appendChild(name); btn.appendChild(count);
        li.appendChild(btn);
        el.tagList.appendChild(li);
      });
    }
  }

  /** 打卡热力图：固定 12 列（最近 12 周），周一起点，与设计稿一致 */
  function renderHeatmap() {
    const now = new Date();

    const byDay = {};
    state.memos.forEach((m) => {
      const d = new Date(m.createdAt);
      const k = dayKey(d.getTime());
      byDay[k] = (byDay[k] || 0) + 1;
    });

    // 固定 12 列：以「今天所在周的周日」为终点，往前推 11 周（77 天）得到起点
    const weekEnd = new Date(now);
    const dowToday = (weekEnd.getDay() + 6) % 7; // 周一=0
    weekEnd.setDate(weekEnd.getDate() - dowToday + 6); // 本周日
    const weekStart = new Date(weekEnd);
    weekStart.setDate(weekStart.getDate() - 77); // 11 周前
    const cols = [];
    const cur = new Date(weekStart);
    for (let w = 0; w < 12; w++) {
      const col = [];
      for (let i = 0; i < 7; i++) {
        const k = dayKey(cur.getTime());
        col.push({ key: k, count: byDay[k] || 0 });
        cur.setDate(cur.getDate() + 1);
      }
      cols.push(col);
    }

    const monthNames = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];

    // 月份标签：顶部横排，出现的月份均匀分布（与设计稿 justify-between 一致）
    const monthSet = [];
    cols.forEach((col) => {
      const m = parseInt(col[0].key.split('-')[1], 10) - 1;
      if (!monthSet.includes(m)) monthSet.push(m);
    });
    el.hmMonths.innerHTML = monthSet.map((m) =>
      '<span>' + monthNames[m] + '</span>').join('');

    // 网格：12 列 × 7 行
    el.heatmapGrid.innerHTML = '';
    cols.forEach((col) => {
      const colWrap = document.createElement('div');
      colWrap.className = 'heatmap-col';
      col.forEach((cell) => {
        const cellEl = document.createElement('div');
        let cls = 'heatmap-cell';
        if (cell.count > 0) {
          // 1~4 条逐级加深，≥5 条用 lv5（primary 色）
          const lv = Math.min(5, cell.count);
          cls += ' lv' + lv;
          cls += ' has-data';
          cellEl.dataset.key = cell.key;
          cellEl.dataset.count = String(cell.count);
          if (state.day === cell.key) cls += ' active';
          cellEl.title = cell.key + '：' + cell.count + ' 条';
        }
        cellEl.className = cls;
        colWrap.appendChild(cellEl);
      });
      el.heatmapGrid.appendChild(colWrap);
    });
  }

  // ---------- 笔记列表渲染 ----------
  function renderList() {
    const list = filteredMemos();
    el.memoList.innerHTML = '';

    if (list.length === 0) {
      el.emptyState.classList.remove('hidden');
      el.emptyState.querySelector('p').textContent = state.memos.length > 0
        ? '没有符合条件的笔记'
        : '写下第一条想法吧';
      return;
    }
    el.emptyState.classList.add('hidden');

    const frag = document.createDocumentFragment();
    list.forEach((m) => frag.appendChild(buildCard(m)));
    el.memoList.appendChild(frag);

    if (state.search.trim()) highlightSearch(el.memoList, state.search.trim());
  }

  // ---------- 回收站 ----------
  function filteredTrash() {
    let list = state.trash;
    if (state.search.trim()) {
      const q = state.search.trim().toLowerCase();
      list = list.filter((m) => (m.content || '').toLowerCase().includes(q));
    }
    return list;
  }

  function renderTrashList() {
    const list = filteredTrash();
    el.memoList.innerHTML = '';
    if (list.length === 0) {
      el.emptyState.classList.remove('hidden');
      el.emptyState.querySelector('p').textContent = state.trashFailed
        ? '回收站加载失败，点击右上角刷新重试'
        : (state.trashUnsupported
          ? '当前平台暂未开放回收站，删除的笔记可在 Q助理 App 内找回'
          : (state.trash.length > 0 ? '没有符合条件的笔记' : '回收站是空的'));
      return;
    }
    el.emptyState.classList.add('hidden');
    const frag = document.createDocumentFragment();
    list.forEach((m) => frag.appendChild(buildTrashCard(m)));
    el.memoList.appendChild(frag);
    if (state.search.trim()) highlightSearch(el.memoList, state.search.trim());
  }

  /** 回收站卡片：头部显示删除时间，正文/图片与普通卡片一致，右上角菜单提供「恢复」 */
  function buildTrashCard(memo) {
    const card = document.createElement('article');
    card.className = 'memo-card trash-card';
    card.dataset.id = memo.id;

    const head = document.createElement('div');
    head.className = 'memo-head';
    const headLeft = document.createElement('div');
    headLeft.className = 'memo-head-left';
    const time = document.createElement('span');
    time.className = 'memo-time';
    time.textContent = '删除于 ' + formatFullTime(memo.deletedAt);
    headLeft.appendChild(time);
    head.appendChild(headLeft);

    const ellipsis = document.createElement('button');
    ellipsis.className = 'memo-ellipsis';
    ellipsis.dataset.action = 'menu';
    ellipsis.title = '更多操作';
    ellipsis.innerHTML = '<i class="fa-solid fa-ellipsis"></i>';
    head.appendChild(ellipsis);
    card.appendChild(head);

    // 正文：标签保留在原位置（#标签 原位渲染为绿色）
    const content = document.createElement('div');
    content.className = 'memo-content';
    content.innerHTML = window.Md.render(memo.content || '', { highlightTags: true });
    content.querySelectorAll('.tag-inline').forEach((s) => {
      s.dataset.tag = s.textContent.replace(/^#/, '');
    });
    card.appendChild(content);

    // 图片缩略图（与普通卡片一致：本机有副本显示缩略图，否则占位徽标）
    const media = memoDisplayImages(memo);
    if (media.images.length || media.missing > 0) {
      const imagesWrap = document.createElement('div');
      imagesWrap.className = 'memo-images';
      media.images.forEach((img) => {
        const imgEl = document.createElement('img');
        imgEl.className = 'memo-image-thumb';
        imgEl.loading = 'lazy';
        imgEl.alt = '';
        imgEl.src = img.thumbnail || img.original;
        imgEl.dataset.full = img.large || img.original;
        imgEl.addEventListener('click', () => openLightbox(imgEl.dataset.full));
        // 图片加载失败（本机副本被清理 / 远端地址失效）→ 降级为占位徽标，
        // 原始地址留在 data-src 便于排查，绝不显示破图图标
        imgEl.addEventListener('error', () => {
          const ph = makeMissingImageBadge('图片未加载 · 点击重试', { src: imgEl.getAttribute('src') || '' });
          if (imgEl.parentNode) imgEl.parentNode.replaceChild(ph, imgEl);
        });
        imagesWrap.appendChild(imgEl);
      });
      if (media.missing > 0) {
        imagesWrap.appendChild(makeMissingImageBadge(media.missing + ' 张图片 · 点击加载'));
      }
      card.appendChild(imagesWrap);
    }

    // 右上角菜单：恢复
    const menu = document.createElement('div');
    menu.className = 'memo-menu';
    const restoreBtn = document.createElement('button');
    restoreBtn.textContent = '恢复';
    restoreBtn.dataset.action = 'restore';
    menu.appendChild(restoreBtn);
    card.appendChild(menu);

    return card;
  }

  /** 进入回收站视图：隐藏输入区、切换标题、拉取回收站列表（导航选中态由 renderSidebar 统一） */
  async function enterTrash() {
    if (state.view === 'trash') return;
    state.view = 'trash';
    el.appTitle.textContent = '回收站';
    el.composerZone.classList.add('hidden');
    el.composerZone.classList.remove('collapsed');
    state.search = '';
    el.searchInput.value = '';
    resetFeedTop();
    renderAll();
    state.trashFailed = false;
    state.trashUnsupported = false;
    try {
      const res = await window.ideaNote.sync.trash();
      const list = Array.isArray(res) ? res : (res && Array.isArray(res.list) ? res.list : []);
      state.trash = list;
      state.trashUnsupported = !!(res && res.unsupported);
    } catch (err) {
      state.trashFailed = true;
      handleSyncError(err, '加载回收站失败');
    }
    renderAll();
  }

  /** 退出回收站视图：恢复主界面，回到全部笔记（导航选中态由 renderSidebar 统一） */
  function exitTrash() {
    if (state.view !== 'trash') return;
    state.view = 'notes';
    el.appTitle.textContent = '灵感笔记';
    el.composerZone.classList.remove('hidden');
    el.composerZone.classList.remove('collapsed');
    resetFeedTop();
    renderAll();
  }

  /** 后台拉取回收站并刷新侧边栏计数（启动/删除后静默调用，失败不打扰） */
  async function refreshTrash() {
    try {
      const res = await window.ideaNote.sync.trash();
      state.trash = Array.isArray(res) ? res : (res && Array.isArray(res.list) ? res.list : []);
      renderSidebar();
    } catch (e) { /* 静默：徽标保持旧值，进入回收站时会再次拉取 */ }
  }

  // ===== 图片大图查看（lightbox：按钮缩放 / 鼠标拖拽平移 / 滚轮缩放） =====
  let lightboxEl = null;
  const lbState = {
    scale: 1, tx: 0, ty: 0,
    fitScale: 1,
    needReset: true, // 打开后首次图片就绪时重置视图；用户手动操作后变为 false，避免加载事件覆盖用户缩放
    dragging: false,
    startX: 0, startY: 0, startTx: 0, startTy: 0
  };
  const LB_MIN_SCALE = 0.1;
  const LB_MAX_SCALE = 8;

  function clamp(v, min, max) { return Math.min(Math.max(v, min), max); }

  function lbApplyTransform() {
    if (!lightboxEl) return;
    const img = lightboxEl.querySelector('.lightbox-img');
    img.style.transform = 'translate(' + lbState.tx + 'px, ' + lbState.ty + 'px) scale(' + lbState.scale + ')';
    const scaleLabel = lightboxEl.querySelector('.lb-scale');
    if (scaleLabel) scaleLabel.textContent = Math.round(lbState.scale * 100) + '%';
  }

  function lbComputeFit() {
    if (!lightboxEl) return 1;
    const img = lightboxEl.querySelector('.lightbox-img');
    const stage = lightboxEl.querySelector('.lightbox-stage');
    const nw = img.naturalWidth || 800;
    const nh = img.naturalHeight || 600;
    const availW = stage.clientWidth * 0.92;
    const availH = stage.clientHeight * 0.88;
    return clamp(Math.min(availW / nw, availH / nh), LB_MIN_SCALE, 1);
  }

  function lbResetView(force) {
    lbState.fitScale = lbComputeFit();
    // 图片加载事件触发时只在用户尚未手动操作过时重置视图；
    // 用户点击"适应"按钮时 force=true 强制重置
    if (force || lbState.needReset) {
      lbState.scale = lbState.fitScale;
      lbState.tx = 0;
      lbState.ty = 0;
      lbState.needReset = false;
    }
    lbApplyTransform();
  }

  // 以鼠标位置为中心缩放：保持鼠标指向的图片点不动
  function lbZoomAt(clientX, clientY, factor) {
    if (!lightboxEl) return;
    lbState.needReset = false;
    const stage = lightboxEl.querySelector('.lightbox-stage');
    const rect = stage.getBoundingClientRect();
    const mx = clientX - rect.left - rect.width / 2;
    const my = clientY - rect.top - rect.height / 2;
    const newScale = clamp(lbState.scale * factor, LB_MIN_SCALE, LB_MAX_SCALE);
    if (newScale === lbState.scale) return;
    const ratio = newScale / lbState.scale;
    lbState.tx = mx - (mx - lbState.tx) * ratio;
    lbState.ty = my - (my - lbState.ty) * ratio;
    lbState.scale = newScale;
    lbApplyTransform();
  }

  function lbZoomIn() {
    lbState.needReset = false;
    lbState.scale = clamp(lbState.scale * 1.25, LB_MIN_SCALE, LB_MAX_SCALE);
    lbApplyTransform();
  }
  function lbZoomOut() {
    lbState.needReset = false;
    lbState.scale = clamp(lbState.scale / 1.25, LB_MIN_SCALE, LB_MAX_SCALE);
    lbApplyTransform();
  }

  function ensureLightbox() {
    if (lightboxEl) return lightboxEl;
    lightboxEl = document.createElement('div');
    lightboxEl.id = 'image-lightbox';
    lightboxEl.innerHTML =
      '<div class="lightbox-backdrop"></div>' +
      '<div class="lightbox-stage">' +
        '<img class="lightbox-img" alt="" draggable="false" />' +
      '</div>' +
      // 关闭按钮独立放右上角（用户 2026-11-28 要求：不要放底部工具栏）
      '<button type="button" class="lb-btn lb-close" data-action="close" title="关闭（Esc）"><i class="fa-solid fa-xmark"></i></button>' +
      '<div class="lightbox-toolbar">' +
        '<button type="button" class="lb-btn" data-action="zoom-out" title="缩小"><i class="fa-solid fa-magnifying-glass-minus"></i></button>' +
        '<span class="lb-scale">100%</span>' +
        '<button type="button" class="lb-btn" data-action="zoom-in" title="放大"><i class="fa-solid fa-magnifying-glass-plus"></i></button>' +
        '<button type="button" class="lb-btn" data-action="reset" title="适应窗口">适应</button>' +
      '</div>';
    document.body.appendChild(lightboxEl);

    const stage = lightboxEl.querySelector('.lightbox-stage');
    const img = lightboxEl.querySelector('.lightbox-img');

    // 点击遮罩关闭（点击图片/舞台不关闭）
    lightboxEl.querySelector('.lightbox-backdrop').addEventListener('click', closeLightbox);

    // 工具栏/右上角按钮：逐个直接绑定（不用事件委托，避免 e.target 边界问题）
    const bindLbBtn = (action, handler) => {
      const btn = lightboxEl.querySelector('[data-action="' + action + '"]');
      if (btn) btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        handler();
      });
    };
    bindLbBtn('zoom-in', lbZoomIn);
    bindLbBtn('zoom-out', lbZoomOut);
    bindLbBtn('reset', () => lbResetView(true));
    bindLbBtn('close', closeLightbox);

    // 鼠标滚轮缩放（以鼠标位置为中心）
    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1 / 1.12 : 1.12;
      lbZoomAt(e.clientX, e.clientY, factor);
    }, { passive: false });

    // 鼠标拖拽平移
    stage.addEventListener('mousedown', (e) => {
      lbState.dragging = true;
      lbState.startX = e.clientX;
      lbState.startY = e.clientY;
      lbState.startTx = lbState.tx;
      lbState.startTy = lbState.ty;
      stage.classList.add('dragging');
    });
    document.addEventListener('mousemove', (e) => {
      if (!lbState.dragging) return;
      lbState.needReset = false;
      lbState.tx = lbState.startTx + (e.clientX - lbState.startX);
      lbState.ty = lbState.startTy + (e.clientY - lbState.startY);
      lbApplyTransform();
    });
    document.addEventListener('mouseup', () => {
      if (lbState.dragging) {
        lbState.dragging = false;
        stage.classList.remove('dragging');
      }
    });

    // 图片加载完成 / 失败后计算适应比例（在 openLightbox 里按 once 绑定，避免后续加载重置用户缩放）

    // ESC 关闭
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && lightboxEl && lightboxEl.classList.contains('open')) closeLightbox();
    });

    return lightboxEl;
  }

  function openLightbox(src) {
    const box = ensureLightbox();
    const img = box.querySelector('.lightbox-img');
    // 重置状态
    lbState.scale = 1; lbState.tx = 0; lbState.ty = 0; lbState.fitScale = 1;
    lbState.needReset = true;
    lbApplyTransform();
    // 每次打开时绑定一次 load/error：图片就绪后计算适应比例，触发后自动移除，
    // 避免后续加载事件把用户的手动缩放/平移重置掉
    img.addEventListener('load', lbResetView, { once: true });
    img.addEventListener('error', lbResetView, { once: true });
    img.src = src || '';
    box.classList.add('open');
    // 蒙层要连系统窗口按钮一起挡住（mac 原生交通灯需隐藏）
    setSystemButtonsVisible(false);
    // 图片已缓存时立即计算适应比例
    if (img.complete && img.naturalWidth > 0) lbResetView();
  }

  function closeLightbox() {
    if (lightboxEl) lightboxEl.classList.remove('open');
    setSystemButtonsVisible(true);
  }

  // macOS 原生交通灯在窗口最上层，DOM 蒙层盖不住 → 看图期间经 IPC 隐藏，关掉再恢复；
  // Windows/Linux 自绘三按钮由 lightbox 的 z-index（1500 > 1200）遮挡即可。
  function setSystemButtonsVisible(visible) {
    try {
      const wc = window.ideaNote && window.ideaNote.windowControls;
      if (wc && typeof wc.setButtonsVisible === 'function') wc.setButtonsVisible(visible);
    } catch (e) { /* 忽略：老版本 preload 无此能力，不影响看图 */ }
  }

  function buildCard(memo) {
    const card = document.createElement('article');
    card.className = 'memo-card';
    card.dataset.id = memo.id;

    // dataset.id 为字符串，memo.id 为数字，统一按字符串比较
    if (state.editingId === String(memo.id)) {
      card.classList.add('editing');
      card.appendChild(buildEditor(memo));
      return card;
    }

    // 头部：置顶 + 时间 + ellipsis 菜单按钮
    const head = document.createElement('div');
    head.className = 'memo-head';
    const headLeft = document.createElement('div');
    headLeft.className = 'memo-head-left';
    if (memo.pinned) {
      const pin = document.createElement('span');
      pin.className = 'memo-pin';
      pin.textContent = '置顶';
      headLeft.appendChild(pin);
    }
    const time = document.createElement('span');
    time.className = 'memo-time';
    time.textContent = formatFullTime(memo.createdAt);
    headLeft.appendChild(time);
    head.appendChild(headLeft);

    const ellipsis = document.createElement('button');
    ellipsis.className = 'memo-ellipsis';
    ellipsis.dataset.action = 'menu';
    ellipsis.title = '更多操作';
    ellipsis.innerHTML = '<i class="fa-solid fa-ellipsis"></i>';
    head.appendChild(ellipsis);
    card.appendChild(head);

    // 正文：标签保留在内容原位置（#标签 原位渲染为绿色，不单独放置）
    const content = document.createElement('div');
    content.className = 'memo-content';
    const text = memo.content || '';
    content.innerHTML = window.Md.render(text, { highlightTags: true });
    // 给 inline 标签补 dataset，支持点击筛选
    content.querySelectorAll('.tag-inline').forEach((s) => {
      s.dataset.tag = s.textContent.replace(/^#/, '');
    });
    card.appendChild(content);

    // 图片：本机有副本的显示缩略图（点击 lightbox 看大图）；
    // 只有 image_id、本机无副本的（其他设备上传）显示占位徽标，不显示破图
    const media = memoDisplayImages(memo);
    if (media.images.length || media.missing > 0) {
      const imagesWrap = document.createElement('div');
      imagesWrap.className = 'memo-images';
      media.images.forEach((img) => {
        const imgEl = document.createElement('img');
        imgEl.className = 'memo-image-thumb';
        imgEl.loading = 'lazy';
        imgEl.alt = '';
        imgEl.src = img.thumbnail || img.original;
        imgEl.dataset.full = img.large || img.original;
        imgEl.addEventListener('click', () => openLightbox(imgEl.dataset.full));
        // 图片加载失败（本机副本被清理 / 远端地址失效）→ 降级为占位徽标，
        // 原始地址留在 data-src 便于排查，绝不显示破图图标
        imgEl.addEventListener('error', () => {
          const ph = makeMissingImageBadge('图片未加载 · 点击重试', { src: imgEl.getAttribute('src') || '' });
          if (imgEl.parentNode) imgEl.parentNode.replaceChild(ph, imgEl);
        });
        imagesWrap.appendChild(imgEl);
      });
      if (media.missing > 0) {
        imagesWrap.appendChild(makeMissingImageBadge(media.missing + ' 张图片 · 点击加载'));
      }
      card.appendChild(imagesWrap);
    }

    // 引用块（关联其他笔记）
    if (memo.refText) {
      const ref = document.createElement('div');
      ref.className = 'memo-ref';
      ref.innerHTML = '<i class="fa-solid fa-link"></i><span class="memo-ref-text"></span>';
      ref.querySelector('.memo-ref-text').textContent = memo.refText;
      card.appendChild(ref);
    }

    // 操作浮层菜单
    const menu = document.createElement('div');
    menu.className = 'memo-menu';
    const editBtn = document.createElement('button');
    editBtn.textContent = '编辑';
    editBtn.dataset.action = 'edit';
    const shareBtn = document.createElement('button');
    shareBtn.textContent = '转发';
    shareBtn.dataset.action = 'share';
    shareBtn.title = '转发到 Q助理会话';
    const widgetBtn = document.createElement('button');
    widgetBtn.textContent = '展示到桌面';
    widgetBtn.dataset.action = 'widget';
    widgetBtn.title = '推送到桌面小组件展示';
    const delBtn = document.createElement('button');
    delBtn.textContent = state.pendingDeleteId === String(memo.id) ? '确认删除？' : '删除';
    delBtn.dataset.action = 'delete';
    delBtn.classList.add('danger');
    menu.appendChild(editBtn); menu.appendChild(shareBtn); menu.appendChild(widgetBtn); menu.appendChild(delBtn);
    card.appendChild(menu);

    return card;
  }

  function buildEditor(memo) {
    const wrap = document.createElement('div');
    wrap.style.width = '100%';

    // 完全复用顶部输入框结构：composer-inner > composer-card > composer + composer-toolbar
    const inner = document.createElement('div');
    inner.className = 'composer-inner';
    inner.style.width = '100%';
    inner.style.maxWidth = 'none';

    const card = document.createElement('div');
    card.className = 'composer-card memo-edit-card';

    const editEl = document.createElement('div');
    editEl.className = 'composer';
    editEl.contentEditable = 'true';
    editEl.spellcheck = false;
    editEl.dataset.placeholder = '编辑内容…';

    // 工具栏与顶部完全一致；右侧在发送按钮旁新增「取消」
    const tb = document.createElement('div');
    tb.className = 'composer-toolbar';
    tb.innerHTML =
      '<div class="toolbar-left">' +
        '<button type="button" class="tool-btn" data-edit-tool="tag" title="标签"><i class="fa-solid fa-hashtag"></i></button>' +
        '<button type="button" class="tool-btn" data-edit-tool="image" title="图片"><i class="fa-regular fa-image"></i></button>' +
        '<div class="tool-divider"></div>' +
        '<button type="button" class="tool-btn font-btn" data-edit-tool="font" title="字体">Aa</button>' +
        '<button type="button" class="tool-btn" data-edit-tool="ul" title="无序列表"><i class="fa-solid fa-list"></i></button>' +
        '<button type="button" class="tool-btn" data-edit-tool="ol" title="有序列表"><i class="fa-solid fa-list-ol"></i></button>' +
        '<div class="tool-divider"></div>' +
        '<button type="button" class="tool-btn" data-edit-tool="at" title="@"><i class="fa-solid fa-at"></i></button>' +
      '</div>' +
      '<div class="toolbar-right">' +
        '<button type="button" class="composer-cancel" data-edit-tool="cancel" title="取消">取消</button>' +
        '<button type="button" class="composer-send" data-edit-tool="save" title="保存"><i class="fa-solid fa-paper-plane"></i></button>' +
      '</div>';

    // 图片附件条：编辑时保留原图片（image_ids），可继续加图/删图
    const attachWrap = document.createElement('div');
    attachWrap.className = 'composer-attachments hidden';
    const editImages = (Array.isArray(memo.imageIds) ? memo.imageIds : []).map((id) => ({
      key: 'img_' + id,
      imageId: id,
      fileName: '',
      url: mediaIndex[id] || '',
      status: 'done',
      error: ''
    }));
    function renderEditImages() {
      renderAttachments(attachWrap, editImages, renderEditImages);
    }
    renderEditImages();

    card.appendChild(editEl);
    card.appendChild(attachWrap);
    card.appendChild(tb);
    inner.appendChild(card);
    wrap.appendChild(inner);

    // 初始化 composer（与顶部同一套：所见即所得、⌘/⇧+Enter 提交）。
    // 注意：buildEditor 在卡片插入 document 之前执行，此时 editEl 不在文档中，
    // el.focus() 无效、setCaret 的 addRange 会抛错（selection 无法落到编辑器内），
    // 导致标签联想把光标误判到内容末尾而误弹下拉。因此延迟到下一帧（DOM 已挂载）
    // 再初始化；若期间编辑被取消/重建（editEl 已脱离文档）则跳过。
    function initEditor() {
      const composer = window.MarkdownComposer(editEl, {
        render: (text) => window.Md.renderWysiwyg(text),
        onCommit: (text) => { saveEdit(text); }
      });
      composer.setValue(memo.content);
      // 标签联想：与顶部输入框同一套交互
      const detachTagSuggester = window.TagSuggester.attach(composer, {
        getTags: () => window.Tags.countByMemos(state.memos).map((t) => t.name)
      });
      // @联系人联想：编辑卡片与顶部输入框行为一致（此前只挂了标签联想，编辑态无法 @ 人）。
      // pickedInEdit 记录本次编辑里通过下拉明确选中的人：同名不同账号「改选」时正文昵称不变，
      // 只靠文本 diff 判定「新增 @」会漏发（用户实报：编辑里重选「王晔（朋友）」后一条通知都没发）。
      const pickedInEdit = new Set();
      const detachAtSuggester = window.AtSuggester.attach(composer, makeAtSuggesterOptions((p) => pickedInEdit.add(p.nickname)));
      function detachSuggesters() {
        detachTagSuggester();
        detachAtSuggester();
      }

      async function saveEdit(val) {
        // 允许纯图片笔记：没文字但有图也能保存
        if ((!val || !val.trim()) && editImages.length === 0) return;
        if (hasUploadingImage(editImages)) {
          showToast('图片还在上传，请稍候再保存');
          return;
        }
        try {
          const updated = await window.ideaNote.sync.update(memo.id, val || '', uploadedImageIds(editImages));
          detachSuggesters();
          state.editingId = null;
          upsertLocal(updated);
          // @ 提及通知：正文新增了 @联系人，或本次编辑里重新选定了某人（同名改选）时才发；
          // 单纯改文字/重复保存不重复打扰。
          const added = atNamesIn(val).filter((n) =>
            atNamesIn(memo.content).indexOf(n) === -1 || pickedInEdit.has(n)
          );
          if (added.length) await notifyMentions(val, memo.id);
        } catch (err) {
          handleSyncError(err, '保存失败');
        }
      }
      function cancelEdit() {
        detachSuggesters();
        state.editingId = null;
        renderList();
      }

      // 工具栏：行为与顶部输入框完全一致
      tb.querySelector('[data-edit-tool="tag"]').addEventListener('click', () => composer.insertText(' #'));
      tb.querySelector('[data-edit-tool="image"]').addEventListener('click', () => pickAndUploadImages(editImages, renderEditImages));
      tb.querySelector('[data-edit-tool="font"]').addEventListener('click', () => showToast('支持 Markdown 语法：**加粗**、*斜体*、`代码`'));
      tb.querySelector('[data-edit-tool="ul"]').addEventListener('click', () => composer.insertText('- '));
      tb.querySelector('[data-edit-tool="ol"]').addEventListener('click', () => composer.insertText('1. '));
      tb.querySelector('[data-edit-tool="at"]').addEventListener('click', () => composer.insertText(' @'));
      tb.querySelector('[data-edit-tool="save"]').addEventListener('click', () => saveEdit(composer.value()));
      tb.querySelector('[data-edit-tool="cancel"]').addEventListener('click', cancelEdit);
      // Esc 取消（composer 只处理 Enter，这里兜底）
      editEl.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
      });
    }

    if (document.contains(editEl)) {
      initEditor();
    } else {
      requestAnimationFrame(() => {
        if (!document.contains(editEl)) return; // 编辑已被取消/重建
        initEditor();
      });
    }

    return wrap;
  }

  function highlightSearch(container, keyword) {
    const re = new RegExp(escapeRegExp(keyword), 'gi');
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((node) => {
      const text = node.nodeValue;
      if (!text) return;
      re.lastIndex = 0;
      if (!re.test(text)) return;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0, m;
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mark = document.createElement('mark');
        mark.textContent = m[0];
        frag.appendChild(mark);
        last = m.index + m[0].length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    });
  }

  // ---------- 漫游 / 每日回顾 ----------
  function openRoam() {
    if (state.memos.length === 0) { showToast('还没有可回顾的内容'); return; }
    el.roamMask.classList.remove('hidden');
    showRoam();
  }
  function showRoam() {
    const total = state.memos.length;
    let idx;
    do {
      idx = Math.floor(Math.random() * total);
    } while (state.roamStack.length && state.roamStack[state.roamStack.length - 1] === idx && total > 1);
    state.roamStack.push(idx);
    if (state.roamStack.length > 20) state.roamStack.shift();
    const memo = state.memos[idx];
    el.roamDate.textContent = formatFullTime(memo.createdAt);
    el.roamContent.innerHTML = window.Md.render(memo.content || '');
  }
  function closeRoam() {
    el.roamMask.classList.add('hidden');
  }

  // ---------- 自动更新 ----------
  // 更新状态：getInfo 快照 + 实时事件（updater:event）
  const updaterInfo = { enabled: false, currentVersion: '', autoDownload: true };
  let updateDismissedVersion = null;  // 用户忽略的版本号（不再重复提示）
  let updateShownVersion = null;      // 更新条当前展示的版本
  let updateActionMode = null;        // 'download' | 'restart'
  let checkUpdateState = 'idle';      // 侧边栏「检查更新」链接状态：'idle' | 'downloading' | 'downloaded'
  let downloadDismissed = false;      // 用户点 x 关闭下载进度提示后，不再刷新进度文案
  let updateReadyVersion = null;      // 已下载完成、等待启用新版的版本（非空即「常驻提示」状态）

  // 下载完成后的提示文案按平台区分（用户 2026-11-27 明确要求）：
  // macOS 安装包已落到替换位置（quitAndInstall 直接换新版）→「重要更新已安装」；
  // Windows 安装包只落在待安装目录，尚未替换 →「重要更新已下载」。
  function isWindowsPlatform() {
    return !!(window.ideaNote && window.ideaNote.platform === 'win32');
  }

  function readyNoticeText() {
    return isWindowsPlatform() ? '重要更新已下载' : '重要更新已安装';
  }

  function showUpdateBar(text, mode) {
    el.updateBar.classList.remove('hidden');
    el.updateText.textContent = text;
    if (mode) {
      updateActionMode = mode;
      el.updateAction.classList.remove('hidden');
      el.updateAction.textContent = (mode === 'restart') ? '启用新版' : '下载更新';
    } else {
      updateActionMode = null;
      el.updateAction.classList.add('hidden');
    }
  }

  function hideUpdateBar() {
    el.updateBar.classList.add('hidden');
    el.updateProgress.classList.add('hidden');
    el.updateAction.classList.add('hidden');
    updateActionMode = null;
  }

  function handleUpdateEvent(payload) {
    const ev = payload && payload.event;
    if (ev === 'checking') {
      // 检查过程不再弹 toast，结果由下方事件与「检查更新」链接状态反馈
    } else if (ev === 'available') {
      if (updateReadyVersion) return;  // 已下载待启用：常驻提示不被后续检查覆盖
      if (payload.version && payload.version === updateDismissedVersion) return;
      if (payload.version && payload.version === updaterInfo.currentVersion) return; // 防御：版本未变
      updateShownVersion = payload.version;
      showUpdateBar('发现新版本 v' + payload.version,
        updaterInfo.autoDownload ? null : 'download');
    } else if (ev === 'downloading') {
      if (updateReadyVersion) return;  // 已下载待启用：不再隐藏常驻提示
      // 下载进度改由侧边栏「检查更新」链接展示，隐藏顶部提示条避免重复
      hideUpdateBar();
      checkUpdateState = 'downloading';
      if (!downloadDismissed) {
        el.checkUpdateLabel.textContent = '正在下载更新… ' + (payload.percent || 0) + '%';
        el.checkUpdateX.classList.remove('hidden');
      }
    } else if (ev === 'downloaded') {
      // 下载完成 → 顶部常驻提示「重要更新已安装/已下载 + 启用新版」（用户 2026-11-27 要求：
      // 一直显示，直到用户点「启用新版」或手动关闭 ×）。侧边栏同步为可点击的重启入口。
      updateShownVersion = payload.version;
      updateReadyVersion = payload.version || updateShownVersion;
      downloadDismissed = false;
      checkUpdateState = 'downloaded';
      el.checkUpdateLabel.textContent = '重启并安装';
      el.checkUpdateX.classList.add('hidden');
      if (updateReadyVersion && updateReadyVersion === updateDismissedVersion) {
        hideUpdateBar();   // 用户对这个版本按过 ×，不再重复弹
      } else {
        showUpdateBar(readyNoticeText(), 'restart');
      }
    } else if (ev === 'not-available') {
      if (updateReadyVersion) return;
      if (payload.manual) showToast('已是最新版本');
    } else if (ev === 'error') {
      if (updateReadyVersion) return;  // 已就绪后出错不回退提示（避免提示闪烁消失）
      // 静默检查（启动 10s 后 / 每 4 小时）失败不弹 toast：用户没主动操作，不该被打扰，
      // 也不该看到升级组件那一串 URL/HTTP/堆栈。手动检查/下载的失败走 IPC 返回值提示。
      hideUpdateBar();
      downloadDismissed = false;
      checkUpdateState = 'idle';
      el.checkUpdateLabel.textContent = '检查更新';
      el.checkUpdateX.classList.add('hidden');
    }
  }

  async function initUpdaterUi() {
    try {
      const info = await window.ideaNote.updater.getInfo();
      updaterInfo.enabled = !!info.enabled;
      updaterInfo.currentVersion = info.currentVersion || '';
      updaterInfo.autoDownload = info.autoDownload !== false;
      el.footerVersion.textContent = 'v' + updaterInfo.currentVersion;
    } catch (e) { /* 老版本 preload 无 updater 接口时静默降级 */ }
    window.ideaNote.updater.onStatus(handleUpdateEvent);
  }

  // ---------- 图片上传与展示 ----------
  // 平台（/open/idea_note/*）只返回 image_id，不返回图片 URL：
  //  - 本机上传的图：主进程在 <userData>/media/ 留了副本，返回 file:// 地址直接给 <img>；
  //  - 其他设备上传的图：本机没有副本 → 显示占位徽标，不显示破图。
  const MAX_IMAGES = 9; // 与 qz/config.js 的 IMAGE_MAX_COUNT 保持一致
  let mediaIndex = {};  // imageId -> 本机图片 file:// 地址
  let mediaRemote = {}; // imageId -> 远端 CDN 地址（本机无副本时的兜底展示）

  /** 七牛 CDN 图片缩略参数（非七牛域名原样返回） */
  function thumbOf(url) {
    const s = String(url == null ? '' : url);
    if (!/res\.qzhuli\.com/i.test(s)) return s;
    const sep = s.includes('?') ? '&' : '?';
    return s + sep + 'imageView2/2/w/360/format/jpeg';
  }

  /** 拉取本地图片映射（启动、同步后调用） */
  async function refreshMediaIndex() {
    try {
      const map = window.ideaNote && window.ideaNote.media ? await window.ideaNote.media.index() : {};
      mediaIndex = (map && typeof map === 'object') ? map : {};
    } catch (e) {
      mediaIndex = {};
    }
    try {
      const map = window.ideaNote && window.ideaNote.media && window.ideaNote.media.remote
        ? await window.ideaNote.media.remote()
        : {};
      mediaRemote = (map && typeof map === 'object') ? map : {};
    } catch (e) {
      mediaRemote = {};
    }
    return mediaIndex;
  }

  /**
   * 补齐「本机没有副本」的图片远端地址（老数据 / 其他设备上传）。
   * 数据来自 qz CLI 的内部接口；未登录时静默跳过，不打扰用户。
   * @returns {Promise<boolean>} 是否有新地址补齐（true 时需要重渲染）
   */
  let mediaBackfillRunning = false;
  async function backfillMediaOnce() {
    if (mediaBackfillRunning) return false;
    if (!(window.ideaNote && window.ideaNote.media && window.ideaNote.media.backfill)) return false;
    mediaBackfillRunning = true;
    try {
      const r = await window.ideaNote.media.backfill();
      if (r && r.map && typeof r.map === 'object') {
        const before = Object.keys(mediaRemote).length;
        mediaRemote = r.map;
        return Object.keys(mediaRemote).length > before;
      }
    } catch (e) { /* 静默：补齐失败不影响列表 */ }
    finally { mediaBackfillRunning = false; }
    return false;
  }


  /**
   * memo -> 卡片展示用图片
   * @returns {{images: Array<{thumbnail: string, large: string}>, missing: number}}
   *   images：可直接展示的图（本机副本优先，其次旧 image_url）
   *   missing：服务端有 image_id 但本机无副本的张数
   */
  function memoDisplayImages(memo) {
    const ids = (memo && Array.isArray(memo.imageIds)) ? memo.imageIds : [];
    const images = [];
    const seen = {};
    let missing = 0;
    ids.forEach((id) => {
      const url = mediaIndex[id];
      if (url) {
        if (!seen[url]) { seen[url] = true; images.push({ thumbnail: url, large: url }); }
      } else if (mediaRemote[id]) {
        // 本机没有副本（老数据/其他设备上传）：用内部接口给的 CDN 地址兜底展示
        const remote = thumbOf(mediaRemote[id]);
        if (!seen[remote]) {
          seen[remote] = true;
          images.push({ thumbnail: remote, large: mediaRemote[id] });
        }
      } else {
        missing += 1;
      }
    });
    // 旧数据：服务端 image_url（有 CDN 地址时可展示）
    const legacy = (memo && Array.isArray(memo.images)) ? memo.images : [];
    legacy.forEach((img) => {
      const obj = typeof img === 'string' ? { thumbnail: img, large: img } : img;
      if (!obj || !obj.thumbnail) return;
      if (seen[obj.thumbnail]) return;
      seen[obj.thumbnail] = true;
      images.push({ thumbnail: obj.thumbnail, large: obj.large || obj.thumbnail });
    });
    if (!images.length && typeof memo.imageUrl === 'string' && /^(https?:|data:image\/)/i.test(memo.imageUrl.trim())) {
      const u = memo.imageUrl.trim();
      images.push({ thumbnail: u, large: u });
    }
    return { images, missing };
  }

  /**
   * 图片占位徽标（本机无副本、远端地址也补不出来时显示）。
   * 可点击：点击重试补齐；若原因是 qz CLI 未登录，直接拉起扫码登录（用户不需要知道 CLI 的存在）。
   * @param {string} text 徽标文案
   * @param {{src?: string}} [opts] src 会写进 data-src，便于排查是哪张图
   */
  function makeMissingImageBadge(text, opts) {
    const ph = document.createElement('span');
    ph.className = 'memo-image-missing is-clickable';
    if (opts && opts.src) ph.setAttribute('data-src', opts.src);
    ph.title = '点击重试加载';
    ph.innerHTML = '<i class="fa-regular fa-image"></i><span></span>';
    ph.querySelector('span').textContent = text;
    ph.addEventListener('click', (e) => {
      e.stopPropagation();
      retryMissingImages();
    });
    return ph;
  }

  let retryingImages = false;
  /** 点击占位：补齐远端地址并重渲染；补不出来再判 qz CLI 登录态，未登录就拉起扫码 */
  async function retryMissingImages() {
    if (retryingImages) return;
    retryingImages = true;
    try {
      const changed = await backfillMediaOnce();
      await refreshMediaIndex();
      renderAll();
      if (changed) { showToast('图片地址已补齐'); return; }
      let st = null;
      try {
        st = window.ideaNote && window.ideaNote.qzLogin ? await window.ideaNote.qzLogin.status() : null;
      } catch (e) { st = null; }
      if (st && !st.ok) { maybeAutoQzLogin(true); return; }
      showToast('这张图片暂时取不到地址，请稍后重试');
    } catch (err) {
      showToast('图片加载失败：' + ((err && err.message) || '请稍后重试'));
    } finally {
      retryingImages = false;
    }
  }

  /**
   * 渲染附件条（顶部输入框与编辑卡片共用）
   * @param {HTMLElement} container 容器
   * @param {Array} items 附件数组
   * @param {Function} onChange 变更后回调（调用方负责重绘）
   */
  function renderAttachments(container, items, onChange) {
    if (!container) return;
    container.innerHTML = '';
    if (!Array.isArray(items) || items.length === 0) {
      container.classList.add('hidden');
      return;
    }
    container.classList.remove('hidden');
    items.forEach((item) => {
      const cell = document.createElement('div');
      cell.className = 'attach-item' + (item.status === 'error' ? ' error' : '');

      if (item.status === 'done' && item.url) {
        const img = document.createElement('img');
        img.className = 'attach-thumb';
        img.alt = '';
        img.src = item.url;
        img.addEventListener('click', () => openLightbox(item.url));
        // 本地副本被清理/移动 → 降级为占位，不显示破图
        img.addEventListener('error', () => {
          img.remove();
          const ph = document.createElement('div');
          ph.className = 'attach-error';
          ph.textContent = '图片';
          cell.insertBefore(ph, cell.firstChild);
        });
        cell.appendChild(img);
      } else if (item.status === 'uploading') {
        const ph = document.createElement('div');
        ph.className = 'attach-loading';
        ph.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
        cell.appendChild(ph);
      } else {
        // 上传失败 / 本机无副本（其他设备上传）→ 占位，避免破图
        const ph = document.createElement('div');
        ph.className = 'attach-error';
        ph.textContent = item.status === 'error' ? '失败' : '图片';
        ph.title = item.error || '该图片在本机没有副本（其他设备上传）';
        cell.appendChild(ph);
      }

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'attach-remove';
      rm.title = '移除';
      rm.innerHTML = '<i class="fa-solid fa-xmark"></i>';
      rm.addEventListener('click', (e) => {
        e.stopPropagation();
        const i = items.indexOf(item);
        if (i >= 0) items.splice(i, 1);
        onChange();
      });
      cell.appendChild(rm);
      container.appendChild(cell);
    });
  }

  /**
   * 选图 → 逐张上传 → 追加到目标附件数组。
   * 串行上传：并发多张容易撞七牛配额/凭证，且串行的进度反馈更稳。
   * @param {Array} items 目标附件数组
   * @param {Function} onChange 每张状态变化后重绘
   */
  async function pickAndUploadImages(items, onChange) {
    if (!window.ideaNote || !window.ideaNote.media) {
      showToast('当前版本不支持图片上传，请更新到最新版');
      return;
    }
    if (items.length >= MAX_IMAGES) {
      showToast('单条笔记最多 ' + MAX_IMAGES + ' 张图片');
      return;
    }
    let paths = [];
    try {
      paths = await window.ideaNote.media.choose();
    } catch (err) {
      showToast('打开图片选择器失败');
      return;
    }
    if (!Array.isArray(paths) || paths.length === 0) return;

    const room = MAX_IMAGES - items.length;
    if (paths.length > room) {
      paths = paths.slice(0, room);
      showToast('单条笔记最多 ' + MAX_IMAGES + ' 张图片，本次只上传前 ' + room + ' 张');
    }

    for (const p of paths) {
      const item = {
        key: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        imageId: '',
        fileName: '',
        url: '',
        status: 'uploading',
        error: ''
      };
      items.push(item);
      onChange();
      try {
        const r = await window.ideaNote.media.upload(p);
        item.imageId = r && r.imageId ? r.imageId : '';
        item.fileName = r && r.fileName ? r.fileName : '';
        item.url = r && r.url ? r.url : '';
        if (!item.imageId) throw new Error('图片上传失败，请重试');
        item.status = 'done';
        if (item.url) mediaIndex[item.imageId] = item.url;
      } catch (err) {
        item.status = 'error';
        item.error = (err && err.message) || '图片上传失败';
        showToast(item.error);
      }
      onChange();
    }
  }

  /** 待发送附件里已上传成功的 image_id 列表 */
  function uploadedImageIds(items) {
    return (items || [])
      .filter((it) => it && it.status === 'done' && it.imageId)
      .map((it) => it.imageId);
  }

  /** 是否有图片还在上传（提交前校验） */
  function hasUploadingImage(items) {
    return (items || []).some((it) => it && it.status === 'uploading');
  }

  /** 顶部输入区附件条重绘（模块级，事件与提交流程共用） */
  function renderComposerImages() {
    renderAttachments(el.composerImages, state.composerImages, renderComposerImages);
  }

  /** 顶部输入区附件全部清空（提交成功后调用） */
  function clearComposerImages() {
    state.composerImages = [];
    renderComposerImages();
  }

  // ---------- 同步操作 ----------
  function upsertLocal(memo) {
    const idx = state.memos.findIndex((m) => m.id === memo.id);
    if (idx >= 0) state.memos[idx] = memo;
    else state.memos.push(memo);
    state.memos.sort((a, b) => b.createdAt - a.createdAt);
    renderAll();
  }

  function removeLocal(id) {
    // id 可能为字符串（来自 dataset.id），与数字 memo.id 统一比较
    state.memos = state.memos.filter((m) => String(m.id) !== id);
    renderAll();
  }

  // ---------- 同步失败处理：只提示 + 自动重试，绝不自动登出 ----------
  // Electron IPC 序列化错误时自定义属性会丢失，鉴权类错误统一带 [AUTH] 前缀标记
  function isAuthError(err) {
    if (!err) return false;
    if (err.code === 401) return true;
    const msg = err.message || '';
    return msg.indexOf('[AUTH]') >= 0 || msg.indexOf('登录凭证已失效') >= 0;
  }

  let authRetryTimer = null;
  let authRetryAttempt = 0;
  // 连续收到「凭证已失效」的次数：qz 层已自愈可恢复的 401（重换 H5 token 重试一次），
  // 能到渲染层的 [AUTH] 登录凭证已失效 = 扩展端凭证被服务端判死，自动重试不可能成功，
  // 连续确认 2 次（防网关偶发 5xx 误判）后引导用户重新扫码登录，而不是无限静默重试。
  let authExpiredStreak = 0;
  const AUTH_RETRY_DELAYS_MS = [30000, 120000, 300000]; // 30s / 2min / 5min

  function cancelAuthRetry() {
    if (authRetryTimer) {
      clearTimeout(authRetryTimer);
      authRetryTimer = null;
    }
    authRetryAttempt = 0;
    authExpiredStreak = 0;
  }

  /** 服务端明确判死扩展端凭证（换取 H5 token 被拒）——必须重新扫码登录才能恢复 */
  function isAuthExpired(err) {
    if (!err) return false;
    return (err.message || '').indexOf('登录凭证已失效') >= 0;
  }

  /** 鉴权类失败：静默排队自动重试，恢复后自动回到在线状态 */
  function scheduleAuthRetry() {
    if (!state.authed) return;
    const delay = AUTH_RETRY_DELAYS_MS[Math.min(authRetryAttempt, AUTH_RETRY_DELAYS_MS.length - 1)];
    authRetryAttempt += 1;
    clearTimeout(authRetryTimer);
    authRetryTimer = setTimeout(async () => {
      authRetryTimer = null;
      authRetryAttempt = 0;
      try {
        await loadData(false);
      } catch (e) { /* loadData 内部已处理 */ }
    }, delay);
  }

  /** 服务类异常（网络失败/超时/网关 5xx）：凭证未失效，静默重试等恢复即可 */
  function isRetryableServiceError(err) {
    if (!err || isAuthError(err)) return false;
    const msg = err.message || '';
    if (msg.indexOf('网络请求失败') >= 0 || msg.indexOf('超时') >= 0 || msg.indexOf('HTTP 5') >= 0) return true;
    return typeof err.code === 'number' && (err.code < 0 || err.code >= 500);
  }

  function handleSyncError(err, fallback) {
    // 已进入「需要重新授权」状态：不再重复提示、不再排队重试，等用户扫码（提示条常驻）
    if (authExpiredState && isAuthError(err)) return;
    if (isAuthError(err)) {
      if (isAuthExpired(err)) {
        authExpiredStreak += 1;
        // 连续 2 次确认凭证已失效：重试无意义，转「主界面 + 提示重新授权」，
        // 绝不 showLogin（那会把正在看的笔记整页藏掉，用户观感就是「被登出了」）
        if (authExpiredStreak >= 2) {
          enterAuthExpired('登录状态已失效，请扫码重新授权（本地笔记不受影响）');
          return;
        }
        showToast('同步暂时中断，正在自动恢复…');
        scheduleAuthRetry();
        return;
      }
      // 只在首次失败时提示一次；后续自动重试保持静默
      if (authRetryAttempt === 0) showToast('同步暂时中断，正在自动恢复…');
      scheduleAuthRetry();
    } else if (isRetryableServiceError(err)) {
      // 服务端瞬时故障（5xx/超时/断网）：自动重试，恢复后自动回到在线状态
      if (authRetryAttempt === 0) showToast('同步暂时中断，正在自动恢复…');
      scheduleAuthRetry();
    } else {
      showToast((err && err.message) || fallback);
    }
  }

  async function loadData(showProgress) {
    // 先展示本地缓存（离线/快速启动），再拉服务端刷新
    try {
      const cached = await window.ideaNote.sync.cache();
      if (cached && cached.length) {
        state.memos = cached;
        renderAll();
      }
    } catch (e) { /* 缓存失败忽略 */ }

    try {
      // 同步前列表首条：用于判断这次拉取是否带回了更新的笔记
      const prevTopId = state.memos.length ? String(state.memos[0].id) : '';
      const memos = await window.ideaNote.sync.pull();
      state.memos = memos;
      // 同步后刷新本地图片映射：上传成功的那批图才能显示缩略图
      await refreshMediaIndex();
      // 首条变了 = 服务端出现了更新的笔记（其他设备新增/编辑置顶）：内容区回到顶部。
      // 否则用户停在列表中部时同步完成也看不到最新卡片，看起来「同步后没更新」，
      // 必须切一次 tab（各 tab 都会 resetFeedTop）才看得到最新内容。
      // 注意顺序：先 renderAll 再回顶。渲染前把 scrollTop 设 0 会被 Chromium 的滚动锚定
      // 在列表重建时拉回原位（实测 afterScroll 仍等于旧值），必须等新列表落地后再归零。
      const shouldResetFeedTop = memos.length && String(memos[0].id) !== prevTopId && feedScrollTop() > 0;
      renderAll();
      if (shouldResetFeedTop) resetFeedTop();
      // 本机没有副本的图（老数据/其他设备上传）：用内部接口的 CDN 地址兜底，补齐后重渲染
      backfillMediaOnce().then((changed) => { if (changed) renderAll(); });
      cancelAuthRetry(); // 同步成功：清除自动重试
      refreshTrash();    // 后台刷新回收站计数徽标（不阻塞列表展示）
      return true;
    } catch (err) {
      handleSyncError(err, '同步失败，正在展示本地缓存');
      return false;
    }
  }

  // ---------- 旧数据导入 ----------
  async function checkLegacy() {
    try {
      const has = await window.ideaNote.sync.hasLegacy();
      if (has) el.legacyBar.classList.remove('hidden');
    } catch (e) { /* noop */ }
  }

  // ---------- 渲染入口 ----------
  function renderAll() {
    renderSidebar();
    if (state.view === 'trash') renderTrashList();
    else renderList();
    // 内容渲染完成后刷新滚动条定位与尺寸
    positionFeedScrollbar();
    updateFeedScrollbar();
    // 渲染可能导致 scrollTop 重置（筛选/搜索等），同步输入区压缩态
    updateComposerCollapsed();
  }

  // ---------- 事件 ----------
  function bindEvents() {
    // 所见即所得 Markdown 输入框（ideaNote 风格，保留源标记）
    state.composer = window.MarkdownComposer(el.composer, {
      render: (text) => window.Md.renderWysiwyg(text),
      onCommit: async () => { await saveMemo(); }
    });
    // 标签联想：输入 # 或点击工具栏 # 后弹出待选标签，输入字符实时筛选
    window.TagSuggester.attach(state.composer, {
      getTags: () => window.Tags.countByMemos(state.memos).map((t) => t.name)
    });
    // @联系人联想：输入 @ 或点击工具栏 @ 后弹出 Q助理联系人（数据来自本机 qz CLI）
    window.AtSuggester.attach(state.composer, makeAtSuggesterOptions());
    el.composer.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.isComposing) {
        state.composer.clear();
        clearDraft(); // Esc 清空输入 = 用户主动丢弃草稿
      }
    });
    // 草稿：输入即防抖落盘（未发送内容本地保留）；失焦时把待写的内容补存一次
    el.composer.addEventListener('input', scheduleDraftSave);
    el.composer.addEventListener('blur', () => { if (state.draftTimer) flushDraft(); });
    el.composerSend.addEventListener('click', async () => { await saveMemo(); });
    // 输入区附件条：上传中 → 缩略图；可逐张移除
    renderComposerImages();

    el.memoList.addEventListener('click', async (e) => {
      const tagBtn = e.target.closest('.tag-inline, .memo-tag');
      if (tagBtn) {
        // 回收站卡片上的标签：退出回收站并筛选该标签
        exitTrash();
        state.filter = 'tag';
        state.tag = tagBtn.dataset.tag;
        state.day = null; // 标签与热力图日期互斥：只看标签，不再叠加某一天
        resetFeedTop();
        renderAll();
        return;
      }
      const menuBtn = e.target.closest('.memo-ellipsis');
      if (menuBtn) {
        const card = menuBtn.closest('.memo-card');
        const menu = card.querySelector('.memo-menu');
        const isOpen = menu.classList.contains('open');
        closeMenus();
        if (!isOpen) {
          menu.classList.add('open');
          menuBtn.classList.add('open');
        }
        return;
      }
      const actionBtn = e.target.closest('[data-action]');
      if (!actionBtn) return;
      const card = actionBtn.closest('.memo-card');
      const id = card.dataset.id;
      const action = actionBtn.dataset.action;
      if (action === 'edit') {
        closeMenus();
        state.editingId = id;
        renderList();
      } else if (action === 'share') {
        // 转发到 Q助理会话：打开会话选择浮层（默认最近 10 条，可搜索）
        const memo = state.memos.find((m) => String(m.id) === String(id));
        closeMenus();
        if (memo) openSharePanel(memo);
      } else if (action === 'widget') {
        // 展示到桌面：把这条笔记推送到桌面小组件
        const memo = state.memos.find((m) => String(m.id) === String(id));
        if (memo) {
          closeMenus();
          try {
            await window.ideaNote.widget.push(memo);
            showToast('已推送到桌面小组件');
          } catch (err) {
            console.error('widget push failed', err);
            showToast('推送失败');
          }
        }
      } else if (action === 'delete') {
        if (state.pendingDeleteId === id) {
          // 二次确认：真正删除
          try {
            await window.ideaNote.sync.remove(id);
            state.pendingDeleteId = null;
            closeMenus();
            removeLocal(id);
            refreshTrash(); // 后台刷新回收站计数
          } catch (err) {
            handleSyncError(err, '删除失败');
          }
        } else {
          // 第一次点击：进入确认态。保持菜单打开，按钮直接变为「确认删除？」，用户再点一次即删除
          state.pendingDeleteId = id;
          actionBtn.textContent = '确认删除？';
          setTimeout(() => {
            if (state.pendingDeleteId === id) {
              state.pendingDeleteId = null;
              if (actionBtn.isConnected) actionBtn.textContent = '删除';
            }
          }, 2500);
        }
      } else if (action === 'restore') {
        // 回收站：恢复笔记（可逆操作，直接执行）
        try {
          await window.ideaNote.sync.restore(id);
          state.trash = state.trash.filter((m) => String(m.id) !== String(id));
          showToast('已恢复到全部笔记');
          renderAll();
          // 刷新主列表与本地缓存：恢复后笔记按原排序位置回归（串行等待，避免并发刷新互相覆盖）
          await loadData(false);
        } catch (err) {
          handleSyncError(err, '恢复失败');
        }
      }
    });
    // 转发面板：点会话即转发、搜索（防抖 220ms）、点背景/× /Esc 关闭
    if (el.shareModal) {
      el.shareModal.addEventListener('click', (e) => {
        if (e.target === el.shareModal) { closeSharePanel(); return; }
        const item = e.target.closest('.share-item');
        if (!item) return;
        const titleEl = item.querySelector('.share-item-title');
        shareToConversation(item.dataset.cid, titleEl ? titleEl.textContent : '');
      });
      if (el.shareClose) el.shareClose.addEventListener('click', () => closeSharePanel());
      if (el.shareSearch) {
        el.shareSearch.addEventListener('input', () => {
          const q = el.shareSearch.value.trim();
          clearTimeout(shareState.timer);
          shareState.timer = setTimeout(() => { loadShareConversations(q); }, 220);
        });
      }
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !el.shareModal.classList.contains('hidden')) closeSharePanel();
      });
    }

    // 点击外部关闭菜单
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.memo-ellipsis') && !e.target.closest('.memo-menu')) closeMenus();
    });

    function closeMenus() {
      el.memoList.querySelectorAll('.memo-menu.open').forEach((m) => m.classList.remove('open'));
      el.memoList.querySelectorAll('.memo-ellipsis.open').forEach((b) => b.classList.remove('open'));
    }

    el.tagList.addEventListener('click', (e) => {
      const btn = e.target.closest('.tag-item');
      if (!btn) return;
      exitTrash(); // 标签筛选只作用于全部笔记
      // 标签与热力图日期互斥：点标签时清掉按天筛选，避免出现「标签 ∩ 某天」的交集
      state.day = null;
      if (state.filter === 'tag' && state.tag === btn.dataset.tag) {
        state.filter = 'all';
        state.tag = null;
      } else {
        state.filter = 'tag';
        state.tag = btn.dataset.tag;
      }
      resetFeedTop();
      renderAll();
    });

    // 导航
    el.navAll.addEventListener('click', () => {
      exitTrash();
      state.filter = 'all'; state.tag = null; state.day = null; state.search = '';
      el.searchInput.value = '';
      resetFeedTop();
      renderAll();
    });
    el.navDaily.addEventListener('click', () => {
      exitTrash();
      openRoam();
    });

    // 热力图：hover 提示（日期 + 条数）+ 点击按天筛选
    el.heatmapGrid.addEventListener('mouseover', (e) => {
      const cell = e.target.closest('.heatmap-cell.has-data');
      if (!cell) return;
      const tip = el.heatmapTip;
      tip.innerHTML = '<b>' + cell.dataset.key + '</b><br>' + cell.dataset.count + ' 条笔记';
      tip.classList.remove('hidden');
      const r = cell.getBoundingClientRect();
      const pad = 10;
      let left = r.right + pad;
      if (left + tip.offsetWidth > window.innerWidth - 4) {
        left = r.left - pad - tip.offsetWidth; // 靠右时移到格子左侧
      }
      let top = r.top + (r.height - tip.offsetHeight) / 2;
      top = Math.max(4, Math.min(top, window.innerHeight - tip.offsetHeight - 4));
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    });
    el.heatmapGrid.addEventListener('mouseout', (e) => {
      if (e.target.closest('.heatmap-cell.has-data')) el.heatmapTip.classList.add('hidden');
    });
    el.heatmapGrid.addEventListener('click', (e) => {
      const cell = e.target.closest('.heatmap-cell.has-data');
      if (!cell) return;
      exitTrash(); // 按天筛选只作用于全部笔记
      const key = cell.dataset.key;
      // 热力图是独立视图：点格子只看当天内容，不叠加标签筛选
      if (state.filter !== 'all' || state.tag !== null) {
        state.filter = 'all';
        state.tag = null;
      }
      // 再次点击同一天：取消筛选
      state.day = (state.day === key) ? null : key;
      const feed = document.querySelector('.feed');
      if (feed) feed.scrollTop = 0;
      renderAll();
    });

    // 搜索（顶部，⌘K 聚焦）
    let debounceTimer = null;
    el.searchInput.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        state.search = el.searchInput.value;
        if (state.search.trim()) {
          state.filter = 'all';
          state.tag = null;
        }
        resetFeedTop();
        renderAll();
      }, 200);
    });
    el.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        el.searchInput.value = '';
        state.search = '';
        resetFeedTop();
        renderAll();
      }
    });
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        el.searchInput.focus();
        el.searchInput.select();
      }
    });

    // 漫游遮罩
    el.roamMask.addEventListener('click', (e) => {
      if (e.target === el.roamMask || e.target.classList.contains('roam-close')) closeRoam();
    });
    el.roamNext.addEventListener('click', (e) => {
      e.stopPropagation();
      showRoam();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !el.roamMask.classList.contains('hidden')) closeRoam();
    });

    // 登录视图
    el.qrRefresh.addEventListener('click', startQr);

    // 用户菜单（头像 + 昵称下拉）：点外部关闭，退出项登出
    // openMenu/closeMenu 同步切换 documentElement.menu-open：
    // 菜单打开时临时禁用顶栏拖拽区（titlebar/main-header），否则真实鼠标点击拖拽区会被原生窗口逻辑吞掉、JS 收不到
    function openMenu() {
      el.userMenu.classList.add('open');
      document.documentElement.classList.add('menu-open');
    }
    function closeMenu() {
      el.userMenu.classList.remove('open');
      document.documentElement.classList.remove('menu-open');
    }
    el.userMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (el.userMenu.classList.contains('open')) closeMenu();
      else openMenu();
    });
    // 全屏遮罩：打开时铺满窗口，点击任何位置（含拖拽区/不冒泡元素）先命中遮罩收起
    el.userMenuBackdrop.addEventListener('click', closeMenu);
    // mousedown 捕获阶段兜底：先于目标元素任何 stopPropagation 触发
    document.addEventListener('mousedown', (e) => {
      if (!el.userMenu.contains(e.target)) closeMenu();
    }, true);
    // click 兜底：覆盖 mousedown 被系统/拖拽区等拦截但仍产生 click 的路径
    document.addEventListener('click', (e) => {
      if (!el.userMenu.contains(e.target)) closeMenu();
    });
    el.userDropdownLogout.addEventListener('click', async () => {
      closeMenu();
      try { await window.ideaNote.auth.logout(); } catch (e) { /* noop */ }
      state.memos = [];
      renderAll();
      showLogin();
      startQr();
    });

    // 刷新同步：全部笔记视图拉主列表；回收站视图重新拉回收站
    el.syncRefresh.addEventListener('click', async () => {
      el.syncRefresh.classList.add('spinning');
      try {
        if (state.view === 'trash') {
          state.trashFailed = false;
          try {
            const list = await window.ideaNote.sync.trash();
            state.trash = list;
            showToast('已同步');
          } catch (err) {
            state.trashFailed = true;
            handleSyncError(err, '加载回收站失败');
          }
          renderAll();
        } else {
          const ok = await loadData(false);
          if (ok) showToast('已同步');
        }
      } catch (e) { /* 错误已由 handleSyncError 提示 */ }
      setTimeout(() => el.syncRefresh.classList.remove('spinning'), 600);
    });

    // 筛选按钮 → 聚焦搜索
    el.btnFilter.addEventListener('click', () => {
      el.searchInput.focus();
      el.searchInput.select();
    });

    // 回收站：进入/退出回收站视图
    el.btnTrash.addEventListener('click', () => {
      if (state.view === 'trash') exitTrash();
      else enterTrash();
    });

    // 输入工具条：插入 markdown 语法；列表按钮按"行首起列表"语义插入
    el.tbTag.addEventListener('click', () => state.composer.insertText(' #'));
    el.tbUl.addEventListener('click', () => state.composer.beginList('- '));
    el.tbOl.addEventListener('click', () => state.composer.beginList('1. '));
    el.tbImage.addEventListener('click', () => pickAndUploadImages(state.composerImages, renderComposerImages));
    el.tbFont.addEventListener('click', () => showToast('支持 Markdown 语法：**加粗**、*斜体*、`代码`'));
    el.tbAt.addEventListener('click', () => state.composer.insertText(' @'));

    // 旧数据导入
    el.legacyImport.addEventListener('click', async () => {
      el.legacyImport.disabled = true;
      el.legacyImport.textContent = '导入中…';
      try {
        const r = await window.ideaNote.sync.importLegacy();
        el.legacyBar.classList.add('hidden');
        showToast('已导入 ' + (r && r.imported || 0) + ' 条记录');
        await loadData(false);
      } catch (err) {
        handleSyncError(err, '导入失败');
      } finally {
        el.legacyImport.disabled = false;
        el.legacyImport.textContent = '立即导入';
      }
    });

    // 数据目录
    el.openDataPath.addEventListener('click', () => window.ideaNote.app.openDataPath());

    // 检查更新（手动）：空闲 → 检查；下载中 → 忽略；已就绪 → 重启安装
    el.checkUpdate.addEventListener('click', async () => {
      if (checkUpdateState === 'downloading') return;
      if (checkUpdateState === 'downloaded') {
        try {
          const r = await window.ideaNote.updater.install();
          if (!r || !r.ok) showToast((r && r.message) || '安装失败，请重试');
        } catch (e) {
          showToast('安装失败，请重试');
        }
        return;
      }
      try {
        const r = await window.ideaNote.updater.check();
        if (!r || !r.ok) showToast((r && r.message) || '检查更新失败');
      } catch (e) {
        showToast('检查更新失败');
      }
    });
    // 关闭下载进度提示（下载在后台继续，完成后链接自动变为「重启并安装」）
    el.checkUpdateX.addEventListener('click', (e) => {
      e.stopPropagation();
      downloadDismissed = true;
      checkUpdateState = 'idle';
      el.checkUpdateLabel.textContent = '检查更新';
      el.checkUpdateX.classList.add('hidden');
    });
    // 更新条操作：下载更新 / 重启并安装
    el.updateAction.addEventListener('click', async () => {
      try {
        const r = updateActionMode === 'restart'
          ? await window.ideaNote.updater.install()
          : await window.ideaNote.updater.download();
        if (!r || !r.ok) showToast((r && r.message) || '操作失败，请重试');
      } catch (e) {
        showToast('操作失败，请重试');
      }
    });
    // 忽略本次更新
    el.updateClose.addEventListener('click', () => {
      if (updateShownVersion) updateDismissedVersion = updateShownVersion;
      hideUpdateBar();
    });
    // 登录过期提示条：重新授权 / 稍后再说（本地笔记继续可读）
    if (el.authBarAction) el.authBarAction.addEventListener('click', () => { startQr(); });
    if (el.authBarClose) el.authBarClose.addEventListener('click', () => { hideAuthBar(); });

    // 全局快捷键/托盘唤起
    window.ideaNote.app.onFocusInput(() => {
      if (!document.hidden && state.authed) {
        state.composer.focus();
      }
    });

    // 自绘 overlay 滚动条：hover 显示、随滚动同步位置，不占内容宽度
    initFeedScrollbar();
  }

  // ---------- 自绘 overlay 滚动条（模块级，内容渲染后可随时刷新）----------
  var sbFeed = null, sbBar = null, sbThumb = null;
  function positionFeedScrollbar() {
    if (!sbFeed || !sbBar) return;
    const main = document.querySelector('.main');
    if (!main) return;
    const feedRect = sbFeed.getBoundingClientRect();
    const mainRect = main.getBoundingClientRect();
    sbBar.style.top = (feedRect.top - mainRect.top + 24) + 'px';
    sbBar.style.height = (feedRect.height - 48) + 'px';
  }
  function updateFeedScrollbar() {
    if (!sbFeed || !sbBar || !sbThumb) return;
    const sh = sbFeed.scrollHeight, ch = sbFeed.clientHeight;
    if (sh <= ch + 1) { sbThumb.style.height = '0'; return; }
    const trackH = sbBar.clientHeight;
    const thH = Math.max(24, (ch / sh) * trackH);
    sbThumb.style.height = thH + 'px';
    const maxTop = Math.max(0, trackH - thH);
    const top = (sbFeed.scrollTop / (sh - ch)) * maxTop;
    sbThumb.style.top = top + 'px';
  }
  function initFeedScrollbar() {
    sbFeed = document.querySelector('.feed');
    sbBar = document.getElementById('feed-scrollbar');
    sbThumb = sbBar && sbBar.querySelector('.feed-scrollbar-thumb');
    if (!sbFeed || !sbBar || !sbThumb) return;
    sbFeed.addEventListener('mouseenter', function () { sbFeed.classList.add('scroll-hover'); updateFeedScrollbar(); });
    sbFeed.addEventListener('mouseleave', function () { sbFeed.classList.remove('scroll-hover'); });
    sbFeed.addEventListener('scroll', function () {
      updateFeedScrollbar();
      updateComposerCollapsed();
      updateFeedTopBtn();
    }, { passive: true });
    window.addEventListener('resize', function () { positionFeedScrollbar(); updateFeedScrollbar(); });
    positionFeedScrollbar();
    updateFeedScrollbar();
    lastFeedTop = sbFeed.getBoundingClientRect().top;

    // 回到顶部：向下滚动超过阈值显示按钮，点击平滑回顶
    var btnFeedTop = el.btnFeedTop;
    if (btnFeedTop) {
      btnFeedTop.addEventListener('click', function () {
        if (sbFeed) sbFeed.scrollTo({ top: 0, behavior: 'smooth' });
      });
      updateFeedTopBtn();
    }

    // 拖拽滚动条滚动内容
    var dragging = false, dragStartY = 0, dragStartScroll = 0;
    sbThumb.addEventListener('mousedown', function (e) {
      e.preventDefault();
      dragging = true;
      dragStartY = e.clientY;
      dragStartScroll = sbFeed.scrollTop;
      document.body.style.userSelect = 'none';
      sbFeed.classList.add('scroll-hover');
    });
    window.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      const sh = sbFeed.scrollHeight, ch = sbFeed.clientHeight;
      if (sh <= ch + 1) return;
      const trackH = sbBar.clientHeight;
      const thH = parseFloat(sbThumb.style.height) || 24;
      const maxTop = Math.max(0, trackH - thH);
      if (maxTop <= 0) return;
      const dY = e.clientY - dragStartY;
      sbFeed.scrollTop = dragStartScroll + (dY / maxTop) * (sh - ch);
    });
    window.addEventListener('mouseup', function () {
      if (dragging) { dragging = false; document.body.style.userSelect = ''; }
    });
  }

  // ---------- 导航/筛选切换时右侧列表回到顶部 ----------
  // 点击「全部笔记」、标签、inline 标签或搜索时，内容重排前先把滚动位置归零；
  // scroll 事件会自动同步输入框压缩态（恢复原样）与回到顶部按钮（隐藏）
  function resetFeedTop() {
    const feed = document.querySelector('.feed');
    if (feed) feed.scrollTop = 0;
  }
  /** 内容区当前滚动位置（未挂载时按 0 处理） */
  function feedScrollTop() {
    const feed = document.querySelector('.feed');
    return feed ? feed.scrollTop : 0;
  }

  // ---------- 回到顶部浮动按钮显隐 ----------
  // 向下滚动超过 280px 显示（避开输入区压缩阈值 100px，避免刚压缩就闪现）；回到顶部附近隐藏
  function updateFeedTopBtn() {
    var btn = el.btnFeedTop;
    if (!btn || !sbFeed) return;
    btn.classList.toggle('show', sbFeed.scrollTop > 280);
  }

  // ---------- 顶部输入区滚动联动压缩（第二屏离开顶部压缩、回到顶部恢复） ----------
  // 输入区高度变化会移动 feed 视口位置（flex 布局联动）；ResizeObserver 感知尺寸变化后
  // 反向补偿 scrollTop，让视口内内容保持在屏幕原位（配合 CSS overflow-anchor:none），
  // 滚动时页面不抖动。压缩态下：输入框空 → 一行 + 工具栏；非空 → 内容行数 + 工具栏。
  var composerZone = document.querySelector('.composer-zone');
  var lastFeedTop = null;

  function updateComposerCollapsed() {
    if (!sbFeed || !composerZone) return;
    if (composerZone.classList.contains('collapsed')) {
      // 已压缩：只有真正滚回顶部（scrollTop <= 0）才恢复。
      // 阈值带滞后（压缩 2px / 恢复 0px），避免向上微滚时输入框反复回弹。
      if (sbFeed.scrollTop <= 0) {
        composerZone.classList.remove('collapsed');
        // 输入区高度变化后 feed 尺寸变化，刷新自绘滚动条定位与尺寸
        positionFeedScrollbar();
        updateFeedScrollbar();
      }
    } else if (sbFeed.scrollTop > 100) {
      // 未压缩：离开顶部足够远才压缩。阈值（100px）大于输入区压缩高度差（约 94px），
      // 保证压缩动画期间 ResizeObserver 补偿不会把 scrollTop 拉回 0（否则立即触发恢复，
      // 造成「压缩→补偿归零→恢复」的抖动循环）；同时顶部附近微滚不触发压缩，
      // 上滑一点点（未真正回顶）输入框保持压缩不回弹。
      composerZone.classList.add('collapsed');
      positionFeedScrollbar();
      updateFeedScrollbar();
    }
  }

  if (composerZone && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(function () {
      if (!sbFeed) return;
      var top = sbFeed.getBoundingClientRect().top;
      if (lastFeedTop !== null && composerZone.classList.contains('collapsed')) {
        var d = top - lastFeedTop;   // 视口移动量（压缩上移为负，输入增高下移为正）
        if (d !== 0 && sbFeed.scrollTop > 0) {
          // 反向补偿：视口移动 d 时 scrollTop 同步移动 d，内容保持在屏幕原位。
          // 补偿后若 <= 0（滚动位置不足时压缩），放弃本次补偿，避免触发恢复误判造成抖动
          var ns = sbFeed.scrollTop + d;
          if (ns > 0) sbFeed.scrollTop = ns;
        }
      }
      lastFeedTop = top;
    }).observe(composerZone);
  }

  /**
   * @ 联系人联想的公共配置（顶部输入框与编辑卡片共用）。
   * 联系人拉取失败时把原因带回浮层（「暂无联系人（qz CLI 未登录）」），
   * 别只显示「暂无联系人」——分不清是没装 qz CLI、没登录，还是打包问题。
   *
   * mentionPicks：昵称小写 → uid。正文只保存昵称文本，同名不同 Q助理账号时，
   * 只有记住「用户在下拉里点了哪一个」才能把通知发给对的人（用户实报 @王晔 发给了陌生人）。
   */
  function makeAtSuggesterOptions(onPicked) {
    let lastError = '';
    return {
      loadContacts: () => window.ideaNote.mentions.contacts().then((r) => {
        if (r && r.ok && Array.isArray(r.contacts)) {
          lastError = '';
          return r.contacts;
        }
        lastError = (r && r.error) ? String(r.error) : 'qz CLI 不可用';
        console.warn('[mentions] 联系人加载失败: ' + lastError);
        // qz CLI 未登录：直接调起扫码登录（用户不需要知道 qz CLI 与命令行）
        if (r && r.reason === 'AUTH_FAILED') {
          maybeAutoQzLogin();
          lastError = 'Q助理未登录，正在打开扫码登录';
        }
        return [];
      }),
      // 用户在下拉里确认了某个账号：记下 uid，通知时按它精确定位（不受同名影响）；
      // onPicked 让调用方（编辑卡片）知道「本次编辑里重选过谁」，同名改选时才不会漏发通知
      onPick: (p) => {
        if (!p || !p.nickname || !p.uid) return;
        mentionPicks[String(p.nickname).toLowerCase()] = String(p.uid);
        if (typeof onPicked === 'function') {
          try { onPicked(p); } catch (e) { /* 回调异常不影响插入 */ }
        }
      },
      emptyText: () => (lastError ? '暂无联系人（' + lastError + '）' : '暂无联系人')
    };
  }

  // ---------- Q助理 扫码登录（本机 qz CLI 登录态；@ 提及依赖它） ----------
  // 未登录时自动发起 `qz auth login` 并把二维码显示在应用内，绝不提示用户去终端跑命令。
  let qzLoginVisible = false;
  let qzLoginAutoAt = 0;

  function setQzLoginStatus(text) {
    if (el.qzLoginStatus) el.qzLoginStatus.textContent = text || '';
  }

  function openQzLoginModal() {
    if (el.qzLoginModal) el.qzLoginModal.classList.remove('hidden');
    qzLoginVisible = true;
  }

  function closeQzLoginModal() {
    if (el.qzLoginModal) el.qzLoginModal.classList.add('hidden');
    if (el.qzLoginQr) el.qzLoginQr.textContent = '';
    qzLoginVisible = false;
  }

  /** 发起扫码登录（主进程 spawn qz CLI，二维码经 qz:login-event 推回来） */
  async function startQzLogin() {
    const api = window.ideaNote && window.ideaNote.qzLogin;
    if (!api) return;
    openQzLoginModal();
    if (el.qzLoginQr) el.qzLoginQr.textContent = '';
    setQzLoginStatus('正在生成二维码…');
    try {
      const r = await api.start();
      if (r && r.ok === false) setQzLoginStatus(r.error || '无法发起登录');
    } catch (e) {
      setQzLoginStatus('无法发起登录');
    }
  }

  /**
   * 自动触发扫码登录。@ 联系人加载失败时自动调用（1 分钟内不重复弹，避免反复打断输入）；
   * 用户主动点「图片占位」徽标时传 force=true —— 这是明确意图，冷却不生效。
   */
  function maybeAutoQzLogin(force) {
    if (qzLoginVisible) return;
    if (!force && Date.now() - qzLoginAutoAt < 60000) return;
    qzLoginAutoAt = Date.now();
    startQzLogin();
  }

  function initQzLoginUi() {
    const api = window.ideaNote && window.ideaNote.qzLogin;
    if (!api) return;
    api.onEvent((p) => {
      if (!p) return;
      if (p.phase === 'qr') {
        // 终端二维码字符 → 精确 SVG 模块（不依赖字体度量，手机一定可扫）；解析失败降级为文本
        const svg = (window.QrCode && typeof window.QrCode.render === 'function')
          ? window.QrCode.render(p.text, { moduleSize: 8, quiet: 4 })
          : '';
        if (el.qzLoginQr) {
          if (svg) {
            el.qzLoginQr.innerHTML = svg;
            el.qzLoginQr.classList.add('is-svg');
          } else {
            el.qzLoginQr.textContent = p.text || '';
            el.qzLoginQr.classList.remove('is-svg');
          }
        }
        setQzLoginStatus('用 Q助理 App 扫一扫（5 分钟内有效）');
        openQzLoginModal();
        return;
      }
      if (p.phase === 'success') {
        closeQzLoginModal();
        showToast('Q助理 已登录，正在刷新联系人和图片…');
        // qz CLI 刚登录：联系人缓存立即失效，否则要重启应用才能看到 @ 列表
        if (window.AtSuggester && typeof window.AtSuggester.invalidateAll === 'function') {
          window.AtSuggester.invalidateAll();
        }
        // 未登录时远端地址补不出来（图片一直占位）：登录后立刻重跑补齐并重渲染
        refreshMediaIndex()
          .then(() => backfillMediaOnce())
          .then((changed) => {
            renderAll();
            if (changed) showToast('图片已刷新');
          })
          .catch(() => { renderAll(); });
        return;
      }
      if (p.phase === 'expired') {
        setQzLoginStatus('二维码已过期，点「刷新二维码」重新获取');
        return;
      }
      if (p.phase === 'cancelled') {
        closeQzLoginModal();
        return;
      }
      setQzLoginStatus((p && p.message) || '登录失败，请重试');
    });
    if (el.qzLoginRefresh) {
      el.qzLoginRefresh.addEventListener('click', () => {
        api.cancel();
        startQzLogin();
      });
    }
    if (el.qzLoginCancel) {
      el.qzLoginCancel.addEventListener('click', () => {
        api.cancel();
        closeQzLoginModal();
      });
    }
  }

  /**
   * 正文里的 @昵称（与 renderer/atsuggest.js mentionNamesIn 同一套规则）。
   * 仅用于渲染层判断「有没有 @ 人」/「编辑时是否新增了 @ 人」。
   */
  function atNamesIn(text) {
    return window.AtSuggester.mentionNamesIn(String(text == null ? '' : text));
  }

  /**
   * @ 提及通知（新建与编辑共用）：想法已落库后调用，通知失败/不可用不阻塞。
   * 传 mentionPicks：正文只有「@昵称」，同名不同 Q助理账号时按用户在 @ 下拉里选中的 uid 定位。
   * 返回 ambiguous（同名多条且无法判定）时一律不发，并提示用户重新选择——绝不猜。
   * @param {string} text 想法全文
   * @param {string} ideaId 笔记 id（分享页联动删除用）
   */
  async function notifyMentions(text, ideaId) {
    try {
      const notify = await window.ideaNote.mentions.notify(text, ideaId, Object.assign({}, mentionPicks));
      const list = (notify && Array.isArray(notify.sent)) ? notify.sent : [];
      const sent = list.filter((s) => s.ok);
      const failed = list.filter((s) => !s.ok);
      const ambiguous = (notify && Array.isArray(notify.ambiguous)) ? notify.ambiguous : [];
      const parts = [];
      if (sent.length) parts.push('已通知 ' + sent.length + ' 位联系人');
      if (failed.length) parts.push(failed.map((f) => f.name + (f.error ? '(' + f.error + ')' : '')).join('、') + ' 未送达');
      if (ambiguous.length) {
        parts.push(ambiguous.map((a) => '@' + a.name + (a.count > 1 ? '（' + a.count + ' 个同名账号）' : '') + ' 未通知，请从 @ 列表重新选择').join('；'));
      }
      if (parts.length) showToast('已保存：' + parts.join('；'), 5000);
      else if (notify && notify.error) showToast('已保存，但 @通知不可用：' + notify.error, 4000);
    } catch (e) {
      console.warn('[mentions] 通知失败: ' + ((e && e.message) || e));
    }
  }

  // ---------- 转发到 Q助理会话（卡片「…」→ 转发） ----------
  // 会话列表由主进程读 qz CLI 缓存给出（默认最近 10 条，可按会话名/成员昵称搜索）；
  // 发送走 mentions.share：正文 + 「转发自 XXX 的灵感笔记，查看完整笔记：URL」，以本人名义发出。
  const shareState = { memoId: '', seq: 0, timer: null, busy: false, items: [] };

  function shareItemEl(c) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'share-item';
    btn.dataset.cid = c.conversationId;
    const av = document.createElement('span');
    av.className = 'share-avatar';
    // 头像只显示一种内容：先放首字兜底，图片 onload 后才切到图片（has-img 隐藏首字），
    // 失败则移除 img 继续显示首字 —— 绝不出现首字与头像叠在一起的「融合」效果。
    const avatarText = document.createElement('span');
    avatarText.className = 'share-avatar-text';
    avatarText.textContent = String(c.title || '会').slice(0, 1);
    av.appendChild(avatarText);
    if (c.avatar) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = c.avatar;
      img.addEventListener('load', () => av.classList.add('has-img'));
      img.addEventListener('error', () => {
        if (img.parentNode) img.remove();
        av.classList.remove('has-img');
      });
      av.appendChild(img);
      // 命中文缓（complete）时 load 不一定再触发，直接给状态
      if (img.complete && img.naturalWidth > 0) av.classList.add('has-img');
    }
    const main = document.createElement('span');
    main.className = 'share-item-main';
    const title = document.createElement('span');
    title.className = 'share-item-title';
    title.textContent = c.title || '未命名会话';
    const sub = document.createElement('span');
    sub.className = 'share-item-sub';
    sub.textContent = c.subtitle || (c.isGroup ? '群聊' : '单聊');
    main.appendChild(title);
    main.appendChild(sub);
    btn.appendChild(av);
    btn.appendChild(main);
    return btn;
  }

  function renderShareList(items, statusText) {
    el.shareList.innerHTML = '';
    el.shareStatus.textContent = statusText || '';
    if (!items || !items.length) return;
    const frag = document.createDocumentFragment();
    items.forEach((c) => frag.appendChild(shareItemEl(c)));
    el.shareList.appendChild(frag);
  }

  /**
   * 拉会话列表（seq 递增丢弃过期响应：搜索时连续输入会有多个在途 IPC）。
   * 未登录 / qz CLI 不可用 → 提示话术并尽量拉起扫码（与 @ 联系人同一条链路）。
   */
  async function loadShareConversations(query) {
    const seq = ++shareState.seq;
    // 已有列表（搜索中）保持原样，不清空也不写「正在搜索…」：
    // 过期请求会被 seq 丢弃，若先写状态行就可能残留一句「正在搜索…」再也清不掉
    if (!shareState.items.length) renderShareList([], '正在加载…');
    try {
      const res = await window.ideaNote.mentions.conversations(query || '');
      if (seq !== shareState.seq) return;
      const list = (res && Array.isArray(res.conversations)) ? res.conversations : [];
      shareState.items = list;
      if (res && res.ok === false) {
        renderShareList([], res.error || '无法获取会话列表');
        if (res.reason === 'AUTH_FAILED' || /未登录/.test(String(res.error || ''))) maybeAutoQzLogin(true);
        return;
      }
      renderShareList(list, list.length ? '' : (query ? '没有匹配的会话' : '暂无最近会话'));
    } catch (err) {
      if (seq !== shareState.seq) return;
      shareState.items = [];
      console.warn('[share] 拉取会话列表失败: ' + ((err && err.message) || err));
      renderShareList([], '无法获取会话列表');
    }
  }

  function openSharePanel(memo) {
    const api = window.ideaNote && window.ideaNote.mentions;
    if (!api || typeof api.conversations !== 'function' || typeof api.share !== 'function') {
      showToast('当前版本不支持转发');
      return;
    }
    if (!memo || !String(memo.content || '').trim()) {
      showToast('这条笔记没有内容可转发');
      return;
    }
    shareState.memoId = String(memo.id || '');
    shareState.busy = false;
    shareState.items = [];
    el.shareSearch.value = '';
    el.shareModal.classList.remove('hidden');
    renderShareList([], '正在加载…');
    loadShareConversations('');
    // 浮层刚显示时 input 才有布局，延迟一帧聚焦（立即 focus 在隐藏节点上无效）
    setTimeout(() => { try { el.shareSearch.focus(); } catch (_e) { /* noop */ } }, 40);
  }

  function closeSharePanel() {
    shareState.seq += 1; // 丢弃在途响应，避免关闭后又往空列表里塞数据
    shareState.busy = false;
    clearTimeout(shareState.timer);
    shareState.timer = null;
    el.shareModal.classList.add('hidden');
    el.shareList.innerHTML = '';
    el.shareStatus.textContent = '';
  }

  async function shareToConversation(cid, title) {
    if (shareState.busy || !cid) return;
    const memo = state.memos.find((m) => String(m.id) === String(shareState.memoId));
    if (!memo) { closeSharePanel(); return; }
    shareState.busy = true;
    el.shareStatus.textContent = '正在转发…';
    try {
      const r = await window.ideaNote.mentions.share(memo.content || '', memo.id, cid);
      if (r && r.ok) {
        closeSharePanel();
        showToast('已转发到「' + (title || '会话') + '」');
      } else {
        el.shareStatus.textContent = '转发失败：' + ((r && r.error) || '未知错误');
      }
    } catch (err) {
      el.shareStatus.textContent = '转发失败：' + ((err && err.message) || '未知错误');
    } finally {
      shareState.busy = false;
    }
  }

  // ---------- 顶部输入框草稿（未发送内容本地保留，重启回显） ----------
  // 用户要求（2026-12-27）：写了但没发送的笔记，哪怕关掉软件，下次打开仍要显示在输入框里；
  // 发送成功后必须清掉，避免再次打开误回显已发布内容。
  // 落盘在主进程 DraftStore（<userData>/composer-draft.json），渲染层只负责防抖调度与回填。
  const DRAFT_SAVE_DELAY_MS = 400;

  function composerText() {
    if (!state.composer) return '';
    try { return state.composer.value(); } catch (e) { return ''; }
  }

  /** 立即落盘（清定时器）：发送成功后、失焦、清空时调用 */
  function flushDraft() {
    if (state.draftTimer) { clearTimeout(state.draftTimer); state.draftTimer = null; }
    if (!state.composer) return;
    try {
      const p = window.ideaNote.draft.set(composerText());
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* 草稿尽力而为：写失败不能打断输入 */ }
  }

  function scheduleDraftSave() {
    if (state.draftTimer) clearTimeout(state.draftTimer);
    // 防抖：连续输入只在停顿后写一次盘
    state.draftTimer = setTimeout(() => { state.draftTimer = null; flushDraft(); }, DRAFT_SAVE_DELAY_MS);
  }

  function clearDraft() {
    if (state.draftTimer) { clearTimeout(state.draftTimer); state.draftTimer = null; }
    try {
      const p = window.ideaNote.draft.clear();
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* noop */ }
  }

  /** 启动回填：只在输入框为空时回填，绝不覆盖本次已输入的内容 */
  async function restoreDraft() {
    if (!state.composer) return;
    let text = '';
    try {
      const r = await window.ideaNote.draft.get();
      text = r && typeof r.text === 'string' ? r.text : '';
    } catch (e) {
      return; // 读不到就当没有草稿
    }
    if (!text) return;
    if (composerText().trim()) return;
    // setValue 只回填内容、不派发 input 事件 —— 联想下拉不得因为回填而自动弹出
    state.composer.setValue(text);
  }

  async function saveMemo() {
    if (state.view === 'trash') return; // 回收站视图下输入区已隐藏，防御
    const val = state.composer.value();
    const hasImages = state.composerImages.length > 0;
    if (!hasImages && !val.trim()) return;
    if (hasUploadingImage(state.composerImages)) {
      showToast('图片还在上传，请稍候再发送');
      return;
    }
    try {
      const memo = await window.ideaNote.sync.create(val, uploadedImageIds(state.composerImages));
      state.composer.clear();
      clearComposerImages();
      clearDraft(); // 发送成功：清掉本地草稿，避免下次打开误回显
      upsertLocal(memo);
      // 标签视图下发无标签（或不含当前标签）的笔记：该笔记在当前视图被过滤不可见，
      // 自动跳回「全部笔记」并定位到新笔记（新笔记按时间排序恒为列表第一条 → 回到顶部即可）
      if (state.filter === 'tag' && state.tag && !(memo.tags || []).includes(state.tag)) {
        state.filter = 'all';
        state.tag = null;
        state.day = null;
        renderAll();
        sbFeed.scrollTop = 0;
        positionFeedScrollbar();
        updateFeedScrollbar();
      }
      // @ 提及通知：想法已发布，通知失败/不可用不阻塞（qz CLI 仅本机可用）
      if (atNamesIn(val).length) await notifyMentions(val, memo.id);
      state.composer.focus();
    } catch (err) {
      handleSyncError(err, '保存失败');
    }
  }

  // ---------- 无边框窗口（Windows/Linux）：右上角自绘三按钮 ----------
  // 注意：按钮容器挂在 .main-header / #login-view 内部（都是 drag 容器），no-drag 才是「drag 元素后代」，
  // 系统命中测试才会尊重它；放 body 顶层会被上层拖拽区吞掉点击/hover（Windows 非最大化时表现为按钮点不动）。
  function initWindowControls() {
    const isWin = !!(window.ideaNote && window.ideaNote.platform === 'win32');
    if (!isWin) return;
    document.body.classList.add('platform-win');
    const ctl = window.ideaNote.windowControls || {};
    const boxes = Array.prototype.slice.call(document.querySelectorAll('.win-controls'));
    if (!boxes.length) return;

    const icoMaxes = [];
    const icoRestores = [];
    const maxBtns = [];
    boxes.forEach((box) => {
      box.classList.remove('hidden');
      const min = box.querySelector('.win-min');
      const maxBtn = box.querySelector('.win-max');
      const close = box.querySelector('.win-close');
      if (min) min.addEventListener('click', () => { if (ctl.minimize) ctl.minimize(); });
      if (maxBtn) maxBtn.addEventListener('click', () => { if (ctl.toggleMaximize) ctl.toggleMaximize(); });
      if (close) close.addEventListener('click', () => { if (ctl.close) ctl.close(); });
      icoMaxes.push(box.querySelector('.ico-max'));
      icoRestores.push(box.querySelector('.ico-restore'));
      maxBtns.push(maxBtn);
    });

    const applyMaximized = (maximized) => {
      icoMaxes.forEach((el) => el && el.classList.toggle('hidden', maximized));
      icoRestores.forEach((el) => el && el.classList.toggle('hidden', !maximized));
      maxBtns.forEach((el) => el && el.setAttribute('data-tip', maximized ? '还原' : '最大化'));
      document.body.classList.toggle('win-maximized', !!maximized);
    };
    if (ctl.onMaximized) ctl.onMaximized(applyMaximized);
  }

  // ---------- Windows/Linux：边缘拖拽缩放 ----------
  // 系统对无边框窗口只留内侧 5px 命中区（实际抓不住），这里用 8px 热区接管 pointer，
  // 渲染层只上报屏幕坐标，尺寸换算在主进程（window-resize.js 纯函数）。
  function initWindowResizeGrips() {
    const isWin = !!(window.ideaNote && window.ideaNote.platform === 'win32');
    if (!isWin) return;
    const grips = $('#win-resize-grips');
    const ctl = window.ideaNote.windowControls || {};
    if (!grips || !ctl.resizeStart) return;

    let activeEdge = null;
    let lastPointer = null;

    grips.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (document.body.classList.contains('win-maximized')) return;
      const el = e.target && e.target.closest ? e.target.closest('.win-grip') : null;
      const edge = el && el.getAttribute('data-edge');
      if (!edge) return;
      e.preventDefault();
      activeEdge = edge;
      lastPointer = { x: e.screenX, y: e.screenY };
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* 捕获失败仍可靠 document 级事件 */ }
      ctl.resizeStart(edge, e.screenX, e.screenY);
    });

    document.addEventListener('pointermove', (e) => {
      if (!activeEdge) return;
      lastPointer = { x: e.screenX, y: e.screenY };
      // Chromium 的 pointermove 已按帧合并，直接转发即可（不要再套 rAF：隐藏窗口下 rAF 被节流会拖慢响应）
      ctl.resizeMove(lastPointer.x, lastPointer.y);
    }, true);

    const endResize = () => {
      if (!activeEdge) return;
      activeEdge = null;
      lastPointer = null;
      ctl.resizeEnd();
    };
    document.addEventListener('pointerup', endResize, true);
    document.addEventListener('pointercancel', endResize, true);
    // 兜底：窗口失焦（如 Alt+Tab）时收尾，避免主进程残留 resize 会话
    window.addEventListener('blur', endResize);
  }

  // ---------- 启动 ----------
  async function init() {
    initWindowControls();
    initWindowResizeGrips();
    bindEvents();
    await restoreDraft(); // 未发送的草稿回填输入框（重启后不丢内容）
    initUpdaterUi();
    initQzLoginUi();
    await refreshMediaIndex(); // 本地图片映射：决定卡片能否显示本机缩略图
    // 旧版内部接口登录态无法续期到开放平台：提示重新扫码一次
    try {
      const legacy = await window.ideaNote.auth.legacyNotice();
      if (legacy) showToast('登录方式已升级，请重新扫码登录一次', 6000);
    } catch (e) { /* noop */ }

    let user = null;
    try {
      user = await window.ideaNote.auth.get();
    } catch (e) { /* noop */ }

    if (user) {
      showApp(user);
      // 登录态还在但凭证已被平台判死（上次运行末尾失效）：直接进「主界面 + 重新授权」，
      // 不要走 wait→失败→重试→登出那条路，更不要显示登录页把笔记藏掉
      try {
        const st = await window.ideaNote.auth.state();
        if (st && st.expired) enterAuthExpired('登录已过期，请扫码重新授权（本地笔记不受影响）');
      } catch (e) { /* 旧版本无此 IPC：忽略 */ }
      await loadData(true);
      checkLegacy();
    } else {
      showLogin();
      startQr();
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  // ---------- 即时 tooltip（替代原生 title，hover 立即显示，无系统延迟） ----------
  (function () {
    var tipEl = document.createElement('div');
    tipEl.className = 'ui-tooltip';
    document.body.appendChild(tipEl);
    var cur = null;

    function showTip(el) {
      var text = el.getAttribute('data-tip') || '';
      if (!text) return;
      tipEl.textContent = text;
      tipEl.classList.add('show');
      var r = el.getBoundingClientRect();
      var tr = tipEl.getBoundingClientRect();
      var left = r.left + r.width / 2 - tr.width / 2;
      left = Math.max(8, Math.min(left, window.innerWidth - tr.width - 8));
      var top = r.top - tr.height - 8;
      if (top < 8) top = r.bottom + 8; // 上方放不下时移到下方
      tipEl.style.left = left + 'px';
      tipEl.style.top = top + 'px';
    }

    function hideTip() {
      tipEl.classList.remove('show');
      cur = null;
    }

    // 事件委托：进入/切换 data-tip 元素立即显示；进入普通区域隐藏
    document.addEventListener('mouseover', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t) {
        if (t !== cur) { cur = t; showTip(t); }
      } else if (cur) {
        hideTip();
      }
    });
    // 移出窗口隐藏（mouseover 已覆盖元素间切换，这里兜底 relatedTarget 为 null）
    document.addEventListener('mouseout', function (e) {
      if (!e.relatedTarget && cur) hideTip();
    });
    window.addEventListener('resize', hideTip);
    window.addEventListener('scroll', hideTip, true);
  })();
})();
