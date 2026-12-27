/**
 * smoke-test.js —— Electron 集成冒烟测试（Q助理开放平台登录 + 灵感笔记同步，mock API）
 * 用注入的 mock QzOpenApi 验证完整链路：
 *   开始授权 -> 轮询 ok -> 登录态持久化 -> 渲染层自动进入主视图
 *   -> 拉取灵感笔记 -> 渲染卡片 -> 增删改查
 * 运行：npx electron smoke-test.js
 * 退出码：0 = 通过，1 = 失败
 * 产物：screenshot.png（登录后界面预览）
 */
'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const { initApp } = require('./app-core');
const { registerWindowControls } = require('./window-controls');
// mock API 要把 content_json 还原成 plain_text：不还原的话所有 mock 笔记内容都是固定兜底文案，
// 编辑类场景（如「正文已有 @某人 再重选」）根本构造不出来
const { contentJsonToText } = require('./qz/content');
// 转发文案：断言渲染层→IPC→cli 的参数链拼出的正文符合定稿文案（cli 内部就是调它）
const { makeShareText } = require('./qz/cli');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-note-smoke-'));
app.setPath('userData', tmpDir); // 独立数据目录，不污染真实数据

// 1x1 透明 PNG：冒烟用的真实图片文件（走真实的 FormData 上传链路）
const SMOKE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const smokeImagePath = path.join(tmpDir, 'smoke-upload.png');
fs.writeFileSync(smokeImagePath, SMOKE_PNG);

// 本地假七牛：接收 FormData 上传，回显 image_id（与 requestUpload 的凭证一致）
const uploadServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ image_id: 'img_uploaded', key: 'idea_note/smoke.png' }));
  });
});
let uploadPort = 0;

// ---- mock QzOpenApi（模拟开放平台 + 中转服务） ----
function makeMockApi() {
  let auth = null;
  const now = Math.floor(Date.now() / 1000);
  const store = [
    { id: 2, plain_text: '今天第一条 **重点** #生活', tags: ['生活'], create_time: now - 3600, update_time: now - 3600, images: [], image_url: '' },
    { id: 1, plain_text: '昨天旧笔记 #灵感', tags: ['灵感'], create_time: now - 86400 - 3600, update_time: now - 86400 - 3600, images: ['img_mock_1', 'img_mock_no_url'], image_url: 'https://res.qzhuli.com/test/note-1.jpg' }
  ];
  let nextId = 100;
  // 测试用：让「其他设备新增」的笔记时间新于既有条目（默认用固定 now，排序会落在中间）
  let createTimeOverride = null;
  // 测试用：模拟「凭证被平台判死」（掉登录治理回归闸门）
  let expireMode = false;
  return {
    get isAuthed() { return !!auth; },
    get authExpired() { return expireMode; },
    setExpireMode(v) { expireMode = !!v; },
    setAuth(a) { auth = a; },
    setCreateTime(v) { createTimeOverride = v || null; },
    async startLogin() { return { state: 'st_smoke_1234567890', authorizeUrl: 'about:blank' }; },
    async pollLogin() {
      // 失效治理场景：授权窗口保持等待，避免自动成功抢在断言之前把提示条收起
      if (expireMode) return { status: 'pending' };
      return {
        status: 'ok',
        q_uid: 'q10001',
        nickname: '测试用户',
        avatar: '',
        access_token: 'ou_smoke',
        refresh_token: 'or_smoke',
        expires_in: 7200,
        refresh_expires_in: 7776000
      };
    },
    async acceptLoginResult(r) {
      auth = {
        q_uid: r.q_uid,
        nickname: r.nickname,
        avatar: r.avatar || '',
        access_token: r.access_token,
        refresh_token: r.refresh_token,
        expires_at: Date.now() + 7200 * 1000,
        refresh_expires_at: Date.now() + 7776000 * 1000,
        authorized_at: Date.now()
      };
      return auth;
    },
    async ensureFresh() { return auth; },
    async probeAuth() { return { ok: !!auth }; },
    startKeepAlive() {},
    stopKeepAlive() {},
    async listNotes({ page }) {
      if (expireMode) {
        const e = new Error('[AUTH] 登录凭证已失效，需要重新扫码授权');
        e.code = 401;
        throw e;
      }
      if (page === 1) return { list: store.slice(), has_more: false };
      return { list: [], has_more: false };
    },
    async getNote(id) {
      const item = store.find((s) => String(s.id) === String(id));
      return item || null;
    },
    async createNote({ content_json, images }) {
      const t = createTimeOverride || now;
      const item = {
        id: nextId++,
        plain_text: (content_json && (content_json.__plain || contentJsonToText(content_json))) || '新增 #测试',
        tags: ['测试'],
        create_time: t,
        update_time: t,
        images: Array.isArray(images) ? images : [],
        image_url: ''
      };
      store.push(item);
      return item;
    },
    async updateNote({ id, content_json, images }) {
      const idx = store.findIndex((s) => String(s.id) === String(id));
      const item = {
        id: Number(id),
        plain_text: (content_json && (content_json.__plain || contentJsonToText(content_json))) || '已改 #改过',
        tags: ['改过'],
        create_time: idx >= 0 ? store[idx].create_time : now,
        update_time: now,
        images: Array.isArray(images) ? images : [],
        image_url: ''
      };
      if (idx >= 0) store[idx] = item; else store.push(item);
      return item;
    },
    async deleteNote(id) {
      const idx = store.findIndex((s) => String(s.id) === String(id));
      if (idx >= 0) store.splice(idx, 1);
      return [];
    },
    async requestUpload() {
      return {
        image_id: 'img_uploaded',
        upload_url: 'http://127.0.0.1:' + uploadPort + '/upload',
        token: 'tk',
        max_size: 10485760,
        mime_type: 'image/png'
      };
    }
  };
}

// ---- mock QzCli（@ 提及通知：不真发消息，验证链路与渲染） ----
// 额外覆盖：noteImageUrls（远端图片地址补齐）、startQrLogin（未登录时应用自动调起扫码登录）
const cliState = {
  imageUrlCalls: [],
  qrLoginStarts: 0,
  qrLoginCancels: 0,
  qrLoginHandlers: null,
  contactsAuthFailed: false,
  // qz CLI「已登录」后内部接口才给得出第二张图的 CDN 地址：
  // 用来验证「扫码成功后无需重启应用就自动补齐图片」
  afterQzLogin: false,
  authCacheResets: 0,
  // 转发到会话：记录会话列表查询关键字与真实发送调用（正文/分享页/会话 id）
  convQueries: [],
  shareCalls: []
};
function makeMockCli() {
  const sentMessages = [];
  return {
    async isAvailable() {
      if (cliState.contactsAuthFailed) {
        return { ok: false, reason: 'AUTH_FAILED', message: "运行 'qz auth login' 登录。" };
      }
      return { ok: true, binPath: '/mock/qz' };
    },
    async listContacts() {
      const extra = Array.from({ length: 23 }, (_, i) => ({
        uid: 'u_smoke_extra_' + i,
        nickname: '测试联系' + (i + 3), // 共 25 个联系人，验证下拉项上限 20 / 可见高度 10 行
        remark: '',
        linkType: 1,
        avatar: ''
      }));
      return [
        { uid: 'u_smoke_1', nickname: '测试联系人', remark: '备注甲', linkType: 2, avatar: '' },
        { uid: 'u_smoke_2', nickname: 'Pitt', remark: '', linkType: 5, avatar: '' },
        ...extra
      ];
    },
    // 远端图片地址：笔记 1 的 img_mock_1 有 CDN 地址；img_mock_no_url 只有「已登录」后才给地址
    async noteImageUrls(noteId) {
      cliState.imageUrlCalls.push(String(noteId));
      if (String(noteId) === '1') {
        const urls = ['https://res.qzhuli.com/open_platform/user_media/img_mock_1.png'];
        if (cliState.afterQzLogin) {
          urls.push('https://res.qzhuli.com/open_platform/user_media/img_mock_no_url.png');
        }
        return urls;
      }
      return [];
    },
    // qz CLI 扫码成功 → 主进程重置进程内登录缓存（联系人不按旧 uid 过滤）
    resetAuthCache() {
      cliState.authCacheResets += 1;
      return this;
    },
    // 扫码登录：保存 onEvent 供主进程手动推事件（不真起 qz 子进程）
    startQrLogin({ onEvent }) {
      cliState.qrLoginStarts += 1;
      cliState.qrLoginHandlers = onEvent;
      return { cancel() { cliState.qrLoginCancels += 1; } };
    },
    async notifyMentions(text, senderName, pageUrl, picks) {
      sentMessages.push({ text, senderName, pageUrl, picks: picks || {} });
      return {
        ok: true,
        sent: [
          { name: '测试联系人', nickname: '测试联系人', uid: 'u_smoke_1', ok: true, error: null, conversationId: 'c_smoke_1' }
        ],
        ambiguous: []
      };
    },
    // 转发面板：最近会话（mock 14 条 → 默认只返回 10 条，验证上限与搜索过滤）
    async listRecentConversations(opts) {
      const o = opts || {};
      const q = String(o.query || '').toLowerCase();
      cliState.convQueries.push(q);
      const all = Array.from({ length: 14 }, (_, i) => ({
        conversationId: 'c_smoke_' + i,
        title: i === 0 ? '测试联系人' : (i === 1 ? '项目讨论群' : '会话' + i),
        subtitle: i === 1 ? '群聊 · 3 人' : '单聊',
        isGroup: i === 1,
        // 第一条给个 1x1 GIF（CSP 允许 data:），验证「有头像时不叠首字」
        avatar: i === 0 ? 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' : '',
        members: i === 0 ? ['测试联系人'] : [],
        lastTs: String(1000 - i)
      }));
      const list = q ? all.filter((c) => c.title.toLowerCase().includes(q)) : all;
      return { ok: true, conversations: list.slice(0, Number(o.limit) || 10) };
    },
    // 转发：记录真实入参（正文必须与 @ 通知一致，含分享页 URL）
    async shareToConversation(conversationId, text, senderName, pageUrl) {
      cliState.shareCalls.push({ conversationId, text, senderName, pageUrl });
      return { ok: true, error: null };
    },
    sentMessages
  };
}

/** 读取远端图片索引（可能不存在或写到一半）：读失败返回 {}，不抛错打断冒烟 */
function readRemoteMapSafe(file) {
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_e) { return {}; }
}

app.whenReady().then(async () => {
  try {
    // 假七牛上传服务先起来（media.upload 会真实 POST 到这里）
    await new Promise((resolve, reject) => {
      uploadServer.once('error', reject);
      uploadServer.listen(0, '127.0.0.1', () => {
        uploadPort = uploadServer.address().port;
        resolve();
      });
    });


    const authFile = path.join(tmpDir, 'auth.json');
    const cacheFile = path.join(tmpDir, 'idea-cache.json');
    const legacyFile = path.join(tmpDir, 'flomo-local.json');
    const mockApi = makeMockApi();
    const mockCli = makeMockCli();
    // @ 分享页：smoke 不真发 HTTP，注入固定 URL 验证「生成→传入 cli」链路
    const mockNotesPage = async () => 'https://ideanote.7373.com.cn/notes/smoke_abc123';
    // @ 分享页删除：记录调用，验证「删除笔记 → 联动删分享页」链路（不真发 HTTP）
    const unpublishCalls = [];
    const mockNotesUnpublish = async ({ ideaId }) => {
      unpublishCalls.push(String(ideaId));
      return { ok: true, removed: 1 };
    };

    const core = initApp({ authFile, cacheFile, legacyFile, dataDir: tmpDir, apiOverride: mockApi, qzCliOverride: mockCli, notesPageOverride: mockNotesPage, notesUnpublishOverride: mockNotesUnpublish });

    const win = new BrowserWindow({
      // x/y 固定靠左上：右侧边缘拖拽断言要求窗口右缘离屏幕边缘足够远，
      // 否则小屏（1512 逻辑宽）上 +60 拖动会被系统夹紧到 +45，出现假失败
      x: 40,
      y: 120,
      width: 1040,
      height: 720,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    // 登录 IPC 必须在渲染层加载前注册（渲染层 init 会立刻调 auth:start）
    core.registerAuthIpc(() => win);

    // 窗口操作 IPC（自绘三按钮 + 边缘拖拽缩放）：用与 main.js 同一模块，才能真实验证 setBounds 生效。
    // 只在 Windows 专属模式下有意义（macOS 上自绘按钮/热区不显示），但注册本身无副作用。
    registerWindowControls({
      getWindow: () => win,
      onResizeEnd: () => {},
      minSize: { width: 760, height: 520 }
    });
    // 记录「隐藏/恢复窗口按钮」IPC（大图浮层期间 mac 原生交通灯要被藏起来）；
    // 注册在 registerWindowControls 之后 → 与真实 handler 并存，只观察不干扰
    const buttonsVisibleCalls = [];
    ipcMain.on('window:buttons-visible', (_e, v) => buttonsVisibleCalls.push(Boolean(v)));

    win.webContents.on('console-message', (_e, level, message) => {
      console.log('[renderer]', level, message);
    });
    win.webContents.on('preload-error', (_e, p, err) => {
      console.log('[preload-error]', p, err && err.message);
    });

    await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    // 把测试图片路径注入渲染层（media.upload 需要真实文件绝对路径）
    await win.webContents.executeJavaScript(
      'window.__smokeImagePath = ' + JSON.stringify(smokeImagePath) + ';'
    );

    // 等待：渲染层 init -> 自动 startQr -> 2s 轮询 -> ok -> 主视图 -> 拉数据渲染
    await new Promise((r) => setTimeout(r, 4500));

    const result = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
      out.loginStatus = (document.getElementById('qr-status')||{}).textContent;
      out.loginLoading = (document.getElementById('qr-loading')||{}).textContent;
      out.loginHidden = document.getElementById('login-view').classList.contains('hidden');
      out.appVisible = !document.getElementById('app-view').classList.contains('hidden');
      out.userName = document.getElementById('user-name').textContent;
      out.cardCount = document.querySelectorAll('.memo-card').length;
      out.sidebarTagCount = document.querySelectorAll('.tag-item').length;
      out.memoCount = document.getElementById('stat-memos').textContent;

      // 无边框窗口三按钮（Windows 自绘；macOS 隐藏、走原生红黄绿）
      // 关键约定：容器必须挂在 drag 容器（.main-header / #login-view）内部，
      // body 顶层的 no-drag 会被上层拖拽区覆盖（Windows 非最大化时按钮点不动）
      const wcs = Array.prototype.slice.call(document.querySelectorAll('.win-controls'));
      out.winCtlBoxCount = wcs.length;
      out.winCtlCounts = wcs.map((b) => b.querySelectorAll('.win-ctl').length);
      out.winCtlInDragParent = wcs.map((b) => !!b.closest('.main-header, #login-view'));
      out.winCtlSelfShown = wcs.map((b) => !b.classList.contains('hidden'));
      out.platformWinClass = document.body.classList.contains('platform-win');
      out.winCtlBoxRects = wcs.map((b) => {
        const r = b.getBoundingClientRect();
        return [Math.round(r.width), Math.round(r.height)];
      });
      out.winCtlRectMax = out.winCtlBoxRects.reduce((m, r) => Math.max(m, r[0]), 0);
      out.winCtlSizes = wcs.map((b) => {
        const btn = b.querySelector('.win-ctl');
        if (!btn) return '';
        const rect = btn.getBoundingClientRect();
        return Math.round(rect.width) + 'x' + Math.round(rect.height);
      });
      out.winCtlRegions = wcs.map((b) => {
        const btn = b.querySelector('.win-ctl');
        if (!btn) return '';
        const st = getComputedStyle(btn);
        return st.getPropertyValue('-webkit-app-region') || st.getPropertyValue('app-region') || '';
      });
      out.winCtlRightGap = wcs.length
        ? Math.round(window.innerWidth - Math.max.apply(null, wcs.map((b) => b.getBoundingClientRect().right)))
        : -1;
      // 可见容器的按钮必须是 36x30；祖先隐藏（登录视图在 app 态下 hidden）测不出尺寸，跳过
      out.winCtlSizeOk = wcs.every((b) => {
        const btn = b.querySelector('.win-ctl');
        if (!btn) return false;
        const r = btn.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return true;
        return Math.round(r.width) === 36 && Math.round(r.height) === 30;
      });
      out.winCtlIcons = wcs.length
        ? Array.prototype.map.call(
          wcs[0].querySelectorAll('.win-ctl svg'),
          (s) => (s.classList.contains('hidden') ? 'hidden:' : '') + (s.classList.contains('ico-max') ? 'max' : s.classList.contains('ico-restore') ? 'restore' : 'plain')
        ).join('|')
        : '';

      // 边缘拖拽缩放热区（8 条：四边 + 四角）
      const grips = document.getElementById('win-resize-grips');
      out.gripsExists = !!grips;
      out.gripCount = grips ? grips.querySelectorAll('.win-grip').length : 0;
      out.gripEdges = grips ? Array.prototype.map.call(grips.querySelectorAll('.win-grip'), (g) => g.getAttribute('data-edge')).join('|') : '';
      out.gripCursors = grips ? Array.prototype.map.call(grips.querySelectorAll('.win-grip'), (g) => getComputedStyle(g).cursor).join('|') : '';
      out.gripRegion = grips && grips.querySelector('.win-grip')
        ? (getComputedStyle(grips.querySelector('.win-grip')).getPropertyValue('-webkit-app-region') || '') : '';
      out.gripContainerPE = grips ? getComputedStyle(grips).pointerEvents : '';
      out.gripDisplay = grips ? getComputedStyle(grips).display : '';
      out.winCtlModeText = !!(window.ideaNote.windowControls && window.ideaNote.windowControls.resizeStart) ? 'resize-api' : 'none';

      // 图片渲染：mock 的 image_url 是假七牛域名（必然加载失败）→ 应降级为占位且保留原地址
      out.hasLightbox = !!document.getElementById('image-lightbox');
      out.imgCount = document.querySelectorAll('.memo-image-thumb').length;
      const brokenImg = document.querySelector('.memo-image-missing[data-src]');
      out.brokenSrc = brokenImg ? brokenImg.getAttribute('data-src') : null;
      const bs = out.brokenSrc || '';
      out.imgHasThumbParam = bs.indexOf('imageView2/2/w/180') >= 0 || bs.indexOf('imageView2/2/w/360') >= 0;

      // 登录态 API（开放平台字段 q_uid）
      const auth = await window.ideaNote.auth.get();
      out.authUid = auth ? auth.q_uid : null;
      out.authNickname = auth ? auth.nickname : null;

      // 同步 CRUD 全链路
      const created = await window.ideaNote.sync.create('新增 #测试');
      out.createdId = created.id;
      out.createdTags = created.tags;
      const updated = await window.ideaNote.sync.update(created.id, '已改 #改过');
      out.updatedContent = updated.content;
      await window.ideaNote.sync.remove(created.id);
      const after = await window.ideaNote.sync.pull();
      out.pullCount = after.length;

      // 标签筛选交互
      const tagBtn = document.querySelector('.tag-item[data-tag="生活"]');
      if (tagBtn) { tagBtn.click(); await wait(120); }
      out.filteredCardCount = document.querySelectorAll('.memo-card').length;

      // 回收站：开放平台首版无接口 -> 空列表 + 说明文案
      document.getElementById('nav-all').click();
      await wait(100);
      document.getElementById('btn-trash').click();
      await wait(400);
      out.trashCardCount = document.querySelectorAll('.trash-card').length;
      out.trashTitle = document.getElementById('app-title').textContent;
      const es = document.getElementById('empty-state');
      out.trashEmptyText = es ? es.querySelector('p').textContent : '';
      document.getElementById('nav-all').click();
      await wait(200);
      out.cardCountAfterBack = document.querySelectorAll('.memo-card').length;

      // Md / Tags 可用
      out.mdOk = window.Md.render('**b**').includes('<strong>b</strong>');
      out.tagsOk = window.Tags.extractTags('#a #b').length === 2;

      // 输入框列表逻辑
      out.listErr = null;
      try {
        const NL = String.fromCharCode(10);
        out.listEnterOk = window.MarkdownComposer.enterAt('1. a', 4).text === '1. a' + NL + '2. ';
        out.listExitOk = window.MarkdownComposer.enterAt('- a' + NL + '- ', 6).text === '- a' + NL;
        out.beginListOk = window.MarkdownComposer.beginListAt('hello', 5, '- ').text === 'hello' + NL + '- ';
      } catch (e) {
        out.listErr = String((e && e.message) || e);
      }

      // ---- 图片上传链路：真实 FormData 上传到本地假七牛 → 本地缓存 → 卡片缩略图 ----
      out.upload = null;
      try {
        out.upload = await window.ideaNote.media.upload(window.__smokeImagePath);
      } catch (e) { out.uploadError = String((e && e.message) || e); }

      if (out.upload && out.upload.imageId) {
        out.mediaFileName = out.upload.fileName;
        const withImg = await window.ideaNote.sync.create('带图 #图片', [out.upload.imageId]);
        out.withImgId = withImg.id;
        // 同步刷新：loadData → refreshMediaIndex → 卡片显示本地缩略图
        document.getElementById('sync-refresh').click();
        await wait(1200);
        const thumbs = Array.prototype.slice.call(document.querySelectorAll('.memo-image-thumb'));
        const localThumbs = thumbs.filter((t) => (t.getAttribute('src') || '').indexOf('file://') === 0);
        out.localThumbCount = localThumbs.length;
        out.localThumbSrc = localThumbs.length ? localThumbs[0].getAttribute('src') : null;
        // 远端兜底：img_mock_1 本机无副本，但 qz CLI 给了 CDN 地址 → 必须出现带该地址的缩略图/占位
        const missBadges = Array.prototype.slice.call(document.querySelectorAll('.memo-image-missing'));
        const remoteBadge = missBadges.find((b) => (b.getAttribute('data-src') || '').indexOf('img_mock_1') !== -1);
        out.remoteThumbSrc = remoteBadge ? remoteBadge.getAttribute('data-src') : null;
        out.remoteHasThumbParam = (out.remoteThumbSrc || '').indexOf('imageView2/2/w/360') >= 0;
        out.remoteIndexCount = Object.keys(await window.ideaNote.media.remote()).length;
        out.imageUrlCallsSeen = true; // 实际调用次数由主进程断言
        out.missingBadgeCount = document.querySelectorAll('.memo-image-missing').length;
        // lightbox：点击真实本地缩略图能打开/关闭
        if (localThumbs.length) {
          localThumbs[0].click();
          await wait(300);
          const lbEl = document.getElementById('image-lightbox');
          out.lightboxOpen = !!(lbEl && lbEl.classList.contains('open'));
          const closeBtn = document.querySelector('#image-lightbox [data-action="close"]');
          if (closeBtn) {
            // 关闭按钮必须独立在右上角（用户 2026-11-28 要求：不放底部工具栏）
            const r = closeBtn.getBoundingClientRect();
            out.lbClosePos = {
              top: Math.round(r.top),
              right: Math.round(window.innerWidth - r.right),
              w: Math.round(r.width),
              h: Math.round(r.height)
            };
            out.lbCloseInToolbar = !!closeBtn.closest('.lightbox-toolbar');
            out.lbCloseOnTop = !out.lbCloseInToolbar && r.top < 80 && (window.innerWidth - r.right) < 80;
            out.lbCloseBtnToolbarClose = document.querySelectorAll('.lightbox-toolbar [data-action="close"]').length;
            // 蒙层必须挡住窗口右上角三按钮（模态浮层，看图时不能误点最小化/关闭）
            out.lbZIndex = parseInt(getComputedStyle(lbEl).zIndex, 10) || 0;
            const wctls = Array.prototype.slice.call(document.querySelectorAll('.win-controls'));
            const visibleWctl = wctls.filter((c) => c.getBoundingClientRect().width > 0)[0] || null;
            out.lbWinCtlZIndex = visibleWctl ? (parseInt(getComputedStyle(visibleWctl).zIndex, 10) || 0) : null;
            out.lbGripZIndex = (function () {
              const g = document.getElementById('win-resize-grips');
              return g ? (parseInt(getComputedStyle(g).zIndex, 10) || 0) : null;
            })();
            out.lbCoversWinControls = null; // 三按钮不可见（默认 mac 模式）时不做断言
            out.lbHitIsWinCtl = null;
            if (visibleWctl) {
              const ctl = visibleWctl.querySelector('.win-ctl');
              const cr = ctl ? ctl.getBoundingClientRect() : null;
              if (cr && cr.width > 0) {
                const hit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
                out.lbHitIsWinCtl = !!(hit && hit.closest && hit.closest('.win-ctl'));
                out.lbCoversWinControls = !!(hit && hit.closest && hit.closest('#image-lightbox'));
              }
            }
            closeBtn.click();
          }
          out.lightboxClosed = !!(lbEl && !lbEl.classList.contains('open'));
        }

        // 链路验证：用 Image 探针真实加载本机副本（不受 lazy 与窗口隐藏影响）
        const probeSrc = out.upload.url;
        out.localImageSrc = probeSrc;
        out.protocolProbe = await new Promise((resolve) => {
          const probe = new Image();
          const info = { events: [] };
          const onViolation = (ev) => info.events.push('csp:' + ev.violatedDirective + '|' + ev.blockedURI);
          document.addEventListener('securitypolicyviolation', onViolation);
          const timer = setTimeout(() => { document.removeEventListener('securitypolicyviolation', onViolation); info.result = 'timeout'; resolve(info); }, 2500);
          probe.onload = () => { clearTimeout(timer); document.removeEventListener('securitypolicyviolation', onViolation); info.result = 'load:' + probe.naturalWidth; resolve(info); };
          probe.onerror = () => { clearTimeout(timer); document.removeEventListener('securitypolicyviolation', onViolation); info.result = 'error'; resolve(info); };
          probe.src = probeSrc;
        });
        out.protocolImageLoaded = /^load:[1-9]/.test(out.protocolProbe.result || '');
        // 清理：删除带图笔记，保持数据基线
        await window.ideaNote.sync.remove(withImg.id);
      }
      } catch (e) { return { __smokeError: String((e && e.stack) || e), __partial: out }; }
      return out;
    })()`);

    console.log('SMOKE_RESULT=' + JSON.stringify(result));
    if (result.__smokeError) console.log('SMOKE_JS_ERROR=' + result.__smokeError);

    // 截图（登录后主界面）
    win.show();
    win.focus();
    await new Promise((r) => setTimeout(r, 500));

    // ---- 边缘拖拽缩放（Windows 专属交互；force 模式在 macOS 上验证 pointer → IPC → setBounds 全链路）----
    let resizeResult = { skipped: true };
    if (process.env.IDEA_NOTE_FORCE_WIN_CONTROLS === '1') {
      const resizeIpc = [];
      ipcMain.on('window:resize-start', (_e, p) => resizeIpc.push(['start', p]));
      ipcMain.on('window:resize-move', (_e, p) => resizeIpc.push(['move', p]));
      ipcMain.on('window:resize-end', () => resizeIpc.push(['end']));
      const startSize = win.getSize();
      const fsResize = await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const out = {};
        try {
          const grip = document.querySelector('.win-grip[data-edge="right"]');
          out.gripFound = !!grip;
          if (!grip) return out;
          const sx = Math.round(window.screenX + window.outerWidth - 4);
          const sy = Math.round(window.screenY + 300);
          out.before = [window.screenX, window.screenY, window.outerWidth, window.outerHeight];
          out.seen = [];
          ['pointerdown', 'pointermove', 'pointerup'].forEach((t) => {
            document.addEventListener(t, (ev) => out.seen.push(t + ':' + ((ev.target && (ev.target.className || ev.target.nodeName)) || '?')), true);
          });
          grip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, isPrimary: true, screenX: sx, screenY: sy }));
          await wait(50);
          document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, isPrimary: true, screenX: sx + 60, screenY: sy }));
          await wait(80);
          document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, isPrimary: true, screenX: sx + 60, screenY: sy }));
          await wait(80);
          out.after = [window.screenX, window.screenY, window.outerWidth, window.outerHeight];
        } catch (e) { out.err = String((e && e.stack) || e); }
        return out;
      })()`);
      await new Promise((r) => setTimeout(r, 250));
      const endSize = win.getSize();
      resizeResult = {
        skipped: false,
        gripFound: fsResize.gripFound,
        err: fsResize.err || null,
        ipc: resizeIpc,
        rendererBefore: fsResize.before || null,
        rendererAfter: fsResize.after || null,
        startSize,
        endSize,
        grewRight: (endSize[0] - startSize[0]) >= 55 && endSize[1] === startSize[1]
      };
    }
    console.log('SMOKE_RESIZE=' + JSON.stringify(resizeResult));

    // ---- qz CLI 未登录：应用自动调起扫码登录（用户不需要知道 qz CLI / 命令行）----
    // 场景：用户输入 @ 拉联系人 → CLI 未登录 → 应用直接发起 `qz auth login` 并把二维码显示在应用内
    cliState.contactsAuthFailed = true;
    const qzLoginTrigger = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
        const composerEl = document.getElementById('composer');
        composerEl.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(composerEl);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, ' @');
        await wait(900); // loadContacts IPC → 未登录 → 自动发起扫码登录
        const modal = document.getElementById('qz-login-modal');
        out.modalShown = !!(modal && !modal.classList.contains('hidden'));
        // 界面上绝不出现「运行 qz auth login」这类命令行提示
        out.commandHintInUi = /qz auth login|qz auto login/.test(document.body.textContent || '');
        out.status = (document.getElementById('qz-login-status') || {}).textContent || '';
        out.qrEmptyBeforeEvent = ((document.getElementById('qz-login-qr') || {}).textContent || '') === '';
        composerEl.innerHTML = '';
        composerEl.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (e) { out.err = String((e && e.message) || e); }
      return out;
    })()`);
    console.log('SMOKE_QZ_LOGIN_TRIGGER=' + JSON.stringify(qzLoginTrigger));

    // 主进程手动推二维码（mock CLI 的回调）：渲染层必须渲染成精确 SVG（逐模块绘制，手机可扫）。
    // 样本取自真实 `qz auth login` 输出（33×33 模块），不是构造的假数据。
const QR_SAMPLE = [
  '▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄',
  '█ ▄▄▄▄▄ █▄▀ ▀ █▄█  █▄▀ ▄ ▄█ ▄▄▄▄▄ █',
  '█ █   █ █   █▀ ▀▄▀▀██▄█▄█▄█ █   █ █',
  '█ █▄▄▄█ █▄█▀ ▄ ██  █ ▀▄ ███ █▄▄▄█ █',
  '█▄▄▄▄▄▄▄█▄█ █ █▄█ ▀ █ █ ▀▄█▄▄▄▄▄▄▄█',
  '█ ▄▄▄▀▀▄▀ █ ▄ █ █▀▄▀▀▄ █   ▀▀▄  █ █',
  '█ ▄▀  ▄▄ █  ▄▄▀▄▀███████▄█ ▄ ▀▀█▄ █',
  '█▀█ ▀ █▄█▀▄▄▀ ▄ ▀▀▄▄▀██▄██▄█ ▄█▀███',
  '█ ▄ ▀ █▄██▀▄ █▄ ▀▀█ ▄█ ▄█▄▄▀▄▄▀ ▀▀█',
  '█ ▀▄▀▄▄▄█▄▄▀█▄ ▄▀█████▄█ ▀█ ▄  ▄█ █',
  '██▀▀█  ▄▀ █▄▀█▄▀▄▄ ▄█▄▄▀▀▀▀ ▄▄▄▄▄██',
  '█▀▄▄ ▀▄▄▄▀ ███▀▀▄ ▄  ▄▄ ▀  ▀▀█ █▄▀█',
  '██▀▀▀██▄   ▄▀▀ ▄██▄▀▀▄██  ███▄▀▄█ █',
  '█▄█▄▄▄▄▄█▀▀▄ █▄█▀▀ ▀  █▄█ ▄▄▄ ▀▀▀▄█',
  '█ ▄▄▄▄▄ ██▀▀█ █▀███▀ ▄ ▄▄ █▄█  ▀▀▀█',
  '█ █   █ █▀▄█▄▀▄▀▀█▀▄██▄█▄▄▄▄ ▄ ▄▀▄█',
  '█ █▄▄▄█ █  ▄▄ █▄  ▀ █▄▄ █▀▀ ▄▀▀▄▄▀█',
  '█▄▄▄▄▄▄▄█▄██▄█▄█▄██▄▄▄▄▄██▄▄█▄█▄███'
].join(String.fromCharCode(10));
    await win.webContents.executeJavaScript('window.__smokeQrSample = ' + JSON.stringify(QR_SAMPLE) + ';');
    if (cliState.qrLoginHandlers) cliState.qrLoginHandlers({ phase: 'qr', text: QR_SAMPLE });
    await new Promise((r) => setTimeout(r, 400));
    const qzQrView = await win.webContents.executeJavaScript(`(() => {
      const box = document.getElementById('qz-login-qr');
      const modal = document.getElementById('qz-login-modal');
      const svg = box ? box.querySelector('svg') : null;
      const parse = (window.QrCode && window.QrCode.parseTerminalQr) || null;
      const sample = window.__smokeQrSample || '';
      return {
        modalShown: !!(modal && !modal.classList.contains('hidden')),
        hasSvg: !!svg,
        isSvgClass: !!(box && box.classList.contains('is-svg')),
        width: svg ? Number(svg.getAttribute('width')) : 0,
        height: svg ? Number(svg.getAttribute('height')) : 0,
        viewBox: svg ? svg.getAttribute('viewBox') : '',
        rects: svg ? svg.querySelectorAll('rect').length : 0,
        matrixSize: parse && parse(sample) ? parse(sample).length : 0,
        hasWhiteBg: !!svg && !!svg.querySelector('rect[fill="#ffffff"]'),
        crisp: !!svg && svg.getAttribute('shape-rendering') === 'crispEdges',
        status: (document.getElementById('qz-login-status') || {}).textContent || ''
      };
    })()`);
    console.log('SMOKE_QZ_LOGIN_QR=' + JSON.stringify(qzQrView));

    // 「以后再说」：关闭浮层并取消子进程；再次发起后收到 success → 浮层关闭 + 提示已登录
    const qzCancelResult = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const btn = document.getElementById('qz-login-cancel');
      if (btn) btn.click();
      await wait(200);
      const modal = document.getElementById('qz-login-modal');
      return { hidden: !!(modal && modal.classList.contains('hidden')) };
    })()`);
    const qzRestart = await win.webContents.executeJavaScript('window.ideaNote.qzLogin.start()');
    await new Promise((r) => setTimeout(r, 200));
    if (cliState.qrLoginHandlers) cliState.qrLoginHandlers({ phase: 'success' });
    await new Promise((r) => setTimeout(r, 300));
    const qzSuccessView = await win.webContents.executeJavaScript(`(() => {
      const modal = document.getElementById('qz-login-modal');
      const toast = document.getElementById('toast');
      return {
        modalHidden: !!(modal && modal.classList.contains('hidden')),
        toastVisible: !!(toast && !toast.classList.contains('hidden')),
        toastText: toast ? toast.textContent : ''
      };
    })()`);
    console.log('SMOKE_QZ_LOGIN_DONE=' + JSON.stringify({
      cancel: qzCancelResult, restartOk: !!(qzRestart && qzRestart.ok), view: qzSuccessView,
      starts: cliState.qrLoginStarts, cancels: cliState.qrLoginCancels
    }));
    // ---- 场景：qz CLI 扫码成功后，联系人与图片要立即刷新，不需重启应用（2026-11-28 用户报）----
    cliState.contactsAuthFailed = true;
    const reloginBefore = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
        const composerEl = document.getElementById('composer');
        composerEl.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(composerEl);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, ' @');
        await wait(900); // 未登录 → 空态
        const box = document.querySelector('.at-suggest');
        out.shown = !!(box && !box.classList.contains('hidden'));
        out.items = box ? box.querySelectorAll('.tag-suggest-item').length : 0;
        out.placeholder = document.querySelectorAll('.memo-image-missing').length;
      } catch (e) { out.err = String((e && e.message) || e); }
      return out;
    })()`);
    // 模拟扫码完成：CLI 变已登录 → 推 success 事件（渲染层应立刻失效联系人缓存 + 重补图片）
    cliState.contactsAuthFailed = false;
    cliState.afterQzLogin = true;
    if (cliState.qrLoginHandlers) cliState.qrLoginHandlers({ phase: 'success' });
    // 联系人重拉与远端图片补齐都是异步的（IPC + 渲染 + 写盘）。
    // 轮询到「联系人已回来 + media-remote.json 已写进登录后才给的地址」两个信号都到才算完成，
    // 只等联系人会在图片补齐前提前 break，让 c107 变成偶发假失败（实测过）。
    let reloginAfter = null;
    let reloginRemoteMap = {};
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 300));
      reloginAfter = await win.webContents.executeJavaScript(`(() => {
        const box = document.querySelector('.at-suggest');
        const badges = Array.from(document.querySelectorAll('.memo-image-missing'));
        return {
          shown: !!(box && !box.classList.contains('hidden')),
          items: box ? box.querySelectorAll('.tag-suggest-item').length : 0,
          placeholder: badges.length,
          // 加载失败降级时原始地址留在 data-src：用它证明渲染层已拿到登录后才有的新地址
          badgeSrcs: badges.map((b) => b.getAttribute('data-src') || ''),
          remoteSrc: Array.from(document.querySelectorAll('img.memo-image-thumb')).map((i) => i.getAttribute('src') || '')
        };
      })()`);
      reloginRemoteMap = readRemoteMapSafe(path.join(tmpDir, 'media-remote.json'));
      if (reloginAfter.items > 0 && reloginRemoteMap.img_mock_no_url) break;
    }
    console.log('SMOKE_QZ_RELOGIN=' + JSON.stringify({
      before: reloginBefore, after: reloginAfter, cacheResets: cliState.authCacheResets,
      remoteKey: !!reloginRemoteMap.img_mock_no_url
    }));

    // ---- 场景：点图片占位 → 补齐失败且 qz CLI 未登录 → 直接拉起扫码登录（2026-11-28 用户要求）----
    await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('composer');
      if (el) { el.innerHTML = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
      return true;
    })()`);
    cliState.contactsAuthFailed = true; // qz:status 回 ok:false
    cliState.afterQzLogin = false;      // 该图地址已给不出来 → 占位重现
    {
      const mrFile = path.join(tmpDir, 'media-remote.json');
      const cur = fs.existsSync(mrFile) ? JSON.parse(fs.readFileSync(mrFile, 'utf8')) : {};
      delete cur.img_mock_no_url;
      fs.writeFileSync(mrFile, JSON.stringify(cur, null, 2), 'utf8');
    }
    await win.webContents.executeJavaScript("document.getElementById('sync-refresh').click(); true");
    await new Promise((r) => setTimeout(r, 1600));
    const missingInfo = await win.webContents.executeJavaScript(`(() => {
      const badges = Array.from(document.querySelectorAll('.memo-image-missing'));
      return {
        count: badges.length,
        clickable: badges.filter((b) => b.classList.contains('is-clickable')).length,
        texts: badges.map((b) => (b.textContent || '').trim())
      };
    })()`);
    const startsBeforeClick = cliState.qrLoginStarts;
    await win.webContents.executeJavaScript(`(async () => {
      const badge = document.querySelector('.memo-image-missing.is-clickable');
      if (badge) badge.click();
      await new Promise(r => setTimeout(r, 1200));
      return true;
    })()`);
    const missingClick = await win.webContents.executeJavaScript(`(() => {
      const m = document.getElementById('qz-login-modal');
      return {
        modalShown: !!(m && !m.classList.contains('hidden')),
        status: (document.getElementById('qz-login-status') || {}).textContent || ''
      };
    })()`);
    console.log('SMOKE_MISSING_CLICK=' + JSON.stringify({
      missingInfo, startsBeforeClick, starts: cliState.qrLoginStarts, click: missingClick
    }));
    await win.webContents.executeJavaScript("(() => { const b = document.getElementById('qz-login-cancel'); if (b) b.click(); return true; })()");
    await new Promise((r) => setTimeout(r, 200));

    cliState.contactsAuthFailed = false; // 恢复，后续步骤按已登录预期

    // 标签联想（窗口显示后 selection/focus 才正常，隐藏窗口 addRange 不生效）：
    // 进入编辑时光标回填到内容末尾，若末尾恰好是 #标签 **不应**自动弹下拉
    //（用户 2026-12-13 报「点编辑标签下拉就自己出来了」）；
    // 只有用户主动点工具栏 # 或打字时才弹。弹出后光标移到普通文字 → 下拉应自动关闭。
    const editResult = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const lastOf = (sel) => { const list = document.querySelectorAll(sel); return list.length ? list[list.length - 1] : null; };
      const out = {};
      try {
        const editBtn = document.querySelector('.memo-card [data-action="edit"]');
        if (editBtn) {
          editBtn.click();
          await wait(300);
          const editEl = document.querySelector('.memo-edit-card .composer');
          out.editOpen = !!editEl;
          // 进入编辑：标签浮层与 @ 浮层都不应自动弹出（挂载不算用户意图）
          const tagBox0 = lastOf('.tag-suggest:not(.at-suggest)');
          out.suggestShownOnEnter = !!(tagBox0 && !tagBox0.classList.contains('hidden'));
          const atBox0 = lastOf('.tag-suggest.at-suggest');
          out.atShownOnEnter = !!(atBox0 && !atBox0.classList.contains('hidden'));
          if (editEl) {
            const card = editEl.closest('.memo-edit-card');
            // 用户主动点工具栏 # → 才弹标签下拉（修复不能把按钮功能弄坏）
            const tagBtn = card ? card.querySelector('[data-edit-tool="tag"]') : null;
            out.tagBtnFound = !!tagBtn;
            if (tagBtn) {
              editEl.focus();
              tagBtn.click();
              await wait(300);
              const box = lastOf('.tag-suggest:not(.at-suggest)');
              out.tagShownAfterBtn = !!(box && !box.classList.contains('hidden'));
              out.tagItemsAfterBtn = box ? box.querySelectorAll('.tag-suggest-item').length : 0;
              // 用 Range 把光标移到第一个文本节点第 1 个字符后（普通文字，非标签输入态）
              const walker = document.createTreeWalker(editEl, NodeFilter.SHOW_TEXT);
              const firstText = walker.nextNode();
              if (firstText) {
                const sel = window.getSelection();
                const range = document.createRange();
                range.setStart(firstText, Math.min(1, firstText.nodeValue.length));
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
                await wait(150); // rAF 一帧 + selectionchange 派发
                out.suggestClosedAfterMove = !!(box && box.classList.contains('hidden'));
              }
            }
            // 编辑卡片工具栏 @ 按钮：与顶部输入框一致——插入 ' @' 并弹出联系人联想
            // （旧版是占位 toast「提及 · 敬请期待」，编辑态根本没法 @ 人）
            const atBtn = card ? card.querySelector('[data-edit-tool="at"]') : null;
            out.editAtBtnFound = !!atBtn;
            if (atBtn) {
              editEl.focus();
              atBtn.click();
              await wait(400); // 插入后 input 事件 → loadContacts IPC → 浮层渲染
              out.editAtInserted = (editEl.textContent || '').indexOf('@') !== -1;
              const atBox = lastOf('.tag-suggest.at-suggest');
              out.editAtShown = !!(atBox && !atBox.classList.contains('hidden'));
              out.editAtItems = atBox ? atBox.querySelectorAll('.tag-suggest-item').length : 0;
            }
            const cancelBtn = card ? card.querySelector('[data-edit-tool="cancel"]') : null;
            if (cancelBtn) cancelBtn.click();
            await wait(150);
            out.editCanceled = !document.querySelector('.memo-edit-card');
          }
        }
      } catch (e) { out.tagSuggestErr = String((e && e.message) || e); }
      return out;
    })()`);
    console.log('SMOKE_EDIT_RESULT=' + JSON.stringify(editResult));

    // @联系人联想 + 提及通知（窗口显示后 selection 才可用）：
    // 顶部输入框输入 @ → 下拉弹出联系人（mock qz CLI）→ Esc 关闭；
    // 发布含 @ 的笔记 → mentions:notify 返回已通知的联系人
    const atResult = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
        const composerEl = document.getElementById('composer');
        composerEl.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(composerEl);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, ' @');
        await wait(400); // loadContacts IPC + 浮层渲染
        out.composerTextAfter = composerEl.textContent;
        out.atModuleOk = typeof window.AtSuggester === 'object' && typeof window.AtSuggester.detectAtQuery === 'function';
        out.detectAfter = window.AtSuggester && window.AtSuggester.detectAtQuery
          ? JSON.stringify(window.AtSuggester.detectAtQuery(composerEl.textContent || '', (composerEl.textContent || '').length))
          : null;
        try {
          const c = await window.ideaNote.mentions.contacts();
          out.contactsIpc = JSON.stringify(c);
        } catch (e) { out.contactsIpcErr = String((e && e.message) || e); }
        let atBox = document.querySelector('.tag-suggest.at-suggest');
        out.atBoxExists1 = !!atBox;
        out.atShown1 = !!(atBox && !atBox.classList.contains('hidden'));
        // 对照：手动派发 input 事件（绕过 execCommand 事件链）
        composerEl.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(300);
        atBox = document.querySelector('.tag-suggest.at-suggest');
        out.atBoxExists2 = !!atBox;
        out.atShown2 = !!(atBox && !atBox.classList.contains('hidden'));
        out.atItemCount = atBox ? atBox.querySelectorAll('.tag-suggest-item').length : 0;
        const firstName = atBox ? atBox.querySelector('.tag-suggest-item') : null;
        out.atFirstName = firstName ? firstName.textContent : null;
        out.atFirstRelation = firstName ? (firstName.querySelector('.at-relation') || {}).textContent : null;
        // 可见高度不超过 10 行：clientHeight ≤ 10 × 行高 + 浮层上下 padding 12px
        if (atBox && firstName) {
          const rowH = firstName.offsetHeight;
          const searchRowEl = atBox.querySelector('.at-suggest-search-row');
          const searchH = searchRowEl ? searchRowEl.offsetHeight : 0;
          out.atRowHeight = rowH;
          out.atSearchRowH = searchH;
          out.atClientHeight = atBox.clientHeight;
          // 浮层高度上限 = 10 行 + 上下 padding + 常驻搜索行
          out.atVisibleRowsOk = atBox.clientHeight <= 10 * rowH + 12 + searchH + 1; // +1 容忍取整
          out.atScrollable = atBox.scrollHeight > atBox.clientHeight; // 20 项 > 10 行可见 → 应可滚动
        }
        // 浮层内搜索框（用户 2026-12-17 要求）：不依赖正文继续输入，直接在浮层里搜
        if (atBox) {
          const searchEl = atBox.querySelector('.at-suggest-search');
          out.atSearchExists = !!searchEl;
          if (searchEl) {
            searchEl.focus();
            searchEl.value = 'Pitt';
            searchEl.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(250);
            out.atStillShownWhileTyping = !atBox.classList.contains('hidden');
            out.atSearchItems = atBox.querySelectorAll('.tag-suggest-item').length;
            out.atSearchFirst = atBox.querySelector('.tag-suggest-item') ? atBox.querySelector('.tag-suggest-item').textContent : '';
            // Enter 确认：用打开时记录的锚点替换，正文应变成「 @Pitt 」
            searchEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            await wait(250);
            out.atSearchPickedText = composerEl.textContent;
            out.atClosedAfterSearchPick = atBox.classList.contains('hidden');
            // 关闭后搜索词必须清空，否则下次打开会沿用旧关键字
            out.atSearchCleared = searchEl.value === '';
          }
        }
        // 重新打开一次，为后面的 Esc 断言保留原有场景
        composerEl.focus();
        const selR = window.getSelection();
        const rangeR = document.createRange();
        rangeR.selectNodeContents(composerEl);
        rangeR.collapse(false);
        selR.removeAllRanges();
        selR.addRange(rangeR);
        document.execCommand('insertText', false, ' @');
        await wait(400);
        if (atBox) {
          // Esc 关闭：onKeydown 监听在 composer.el（捕获阶段），必须 dispatch 到输入框
          composerEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await wait(120);
          out.atClosedAfterEsc = atBox.classList.contains('hidden');
        }
        // 紧贴前面文字直接输入 @ 也要弹下拉（用户 2026-12-01 要求：此前必须先打空格才触发）
        composerEl.innerHTML = '';
        composerEl.focus();
        const selA = window.getSelection();
        const rangeA = document.createRange();
        rangeA.selectNodeContents(composerEl);
        rangeA.collapse(false);
        selA.removeAllRanges();
        selA.addRange(rangeA);
        document.execCommand('insertText', false, '紧贴文字');
        document.execCommand('insertText', false, '@');
        await wait(400);
        const atBoxA = document.querySelector('.tag-suggest.at-suggest');
        out.atAdjacentShown = !!(atBoxA && !atBoxA.classList.contains('hidden'));
        out.atAdjacentItems = atBoxA ? atBoxA.querySelectorAll('.tag-suggest-item').length : 0;
        out.atAdjacentText = (composerEl.textContent || '').slice(-8);
        // 关闭浮层，避免影响后续
        composerEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(120);

        // 清空输入框，避免影响后续
        composerEl.innerHTML = '';

        // 提及通知链路：创建含 @ 的笔记 → notify → 断言 mock 已通知
        const val = '测试 @测试联系人 的想法';
        const created2 = await window.ideaNote.sync.create(val, []);
        out.mentionsCreatedId = created2.id;
        const notify = await window.ideaNote.mentions.notify(val);
        out.notifyOk = !!(notify && notify.ok === true);
        out.notifySentCount = notify && Array.isArray(notify.sent) ? notify.sent.length : 0;
        out.notifySentName = notify && notify.sent[0] ? notify.sent[0].name : null;
        await window.ideaNote.sync.remove(created2.id);

        // @ 下拉选中必须把「选的是哪个账号」带到通知链路（同名不同 Q助理账号时唯一判据）：
        // 真实 UI 走一遍「输入 @ → Enter 选中 → 点发送」，主进程侧断言 picks 里的 uid。
        composerEl.innerHTML = '';
        composerEl.focus();
        const sel3 = window.getSelection();
        const range3 = document.createRange();
        range3.selectNodeContents(composerEl);
        range3.collapse(false);
        sel3.removeAllRanges();
        sel3.addRange(range3);
        document.execCommand('insertText', false, '@');
        await wait(500);
        const box3 = document.querySelector('.tag-suggest.at-suggest');
        const first3 = box3 ? box3.querySelector('.tag-suggest-item') : null;
        out.pickName = first3 ? first3.dataset.name : null;
        out.pickUid = first3 ? first3.dataset.uid : null;
        if (first3) {
          composerEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await wait(300);
        }
        out.afterPickText = composerEl.textContent;
        document.execCommand('insertText', false, ' 选择账号检查 #测试');
        await wait(150);
        const sendBtn = document.getElementById('composer-send');
        // 记录发布前已有的笔记 id：发布后按差集删掉这条（不能留在缓存里影响 cacheOnDisk.memos 条数断言）
        const readMemos = (c) => (Array.isArray(c) ? c : ((c && c.memos) || []));
        let beforeIds = new Set();
        try { beforeIds = new Set(readMemos(await window.ideaNote.sync.cache()).map((m) => String(m && m.id))); } catch (e) { /* ignore */ }
        if (sendBtn) sendBtn.click();
        await wait(900);
        out.publishClicked = !!sendBtn;
        // @提及 chip 必须与 #标签 chip 不同底色（用户 2026-12-01 要求）
        out.atChip = (() => {
          const at = document.querySelector('.memo-content .at-inline');
          const tag = document.querySelector('.memo-content .tag-inline');
          return {
            atFound: !!at,
            tagFound: !!tag,
            atText: at ? at.textContent : null,
            atBg: at ? getComputedStyle(at).backgroundColor : null,
            tagBg: tag ? getComputedStyle(tag).backgroundColor : null
          };
        })();
        try {
          const afterMemos = readMemos(await window.ideaNote.sync.cache());
          const added = afterMemos.filter((m) => m && !beforeIds.has(String(m.id)));
          for (const m of added) await window.ideaNote.sync.remove(m.id);
          out.removedAdded = added.length;
        } catch (e) { out.cleanupErr = String((e && e.message) || e); }
      } catch (e) { out.atErr = String((e && e.message) || e); }
      return out;
    })()`);
    console.log('SMOKE_AT_RESULT=' + JSON.stringify(atResult));

    // @ 下拉选中的账号 uid 必须经 mentionPicks 传到 cli.notifyMentions 的 picks
    // （同名不同 Q助理账号时，这是唯一能判定「发给谁」的依据）
    const publishMsg = (mockCli.sentMessages || []).slice().reverse()
      .find((m) => /选择账号检查/.test(m.text || ''));
    const pickedUidPassed = !!(publishMsg && publishMsg.picks && atResult.pickName
      && publishMsg.picks[String(atResult.pickName).toLowerCase()] === atResult.pickUid);
    console.log('SMOKE_PICKS=' + JSON.stringify({
      pickName: atResult.pickName,
      pickUid: atResult.pickUid,
      picks: publishMsg ? publishMsg.picks : null,
      pickedUidPassed
    }));

    // ---- 场景：编辑一条正文已有 @测试联系人 的笔记，在下拉里重选同一昵称（同名改选）→ 必须再次通知 ----
    // 只按文本 diff 判定「新增 @」时，昵称没变会漏发（用户实报：重选「王晔（朋友）」后一条通知都没发）
    const editReAt = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
        const ce = document.getElementById('composer');
        ce.innerHTML = '';
        ce.focus();
        const s0 = window.getSelection();
        const r0 = document.createRange();
        r0.selectNodeContents(ce); r0.collapse(false);
        s0.removeAllRanges(); s0.addRange(r0);
        // 发布前记 id 基线：之后按差集定位这条新笔记（内容里的词可能被排版拆开，不能靠文本匹配）
        const readMemos = (c) => (Array.isArray(c) ? c : ((c && c.memos) || []));
        const beforeIds = new Set(readMemos(await window.ideaNote.sync.cache()).map((m) => String(m && m.id)));
        document.execCommand('insertText', false, '@测试联系人 编辑重选检查');
        await wait(150);
        out.composerText = (ce.textContent || '').slice(0, 60);
        const sendBtn0 = document.getElementById('composer-send');
        if (sendBtn0) sendBtn0.click();
        await wait(1100);
        out.toastAfterPublish = (document.getElementById('toast') || {}).textContent || '';
        const afterMemos = readMemos(await window.ideaNote.sync.cache());
        const added = afterMemos.find((m) => m && !beforeIds.has(String(m.id)));
        out.newId = added ? String(added.id) : null;
        // 切到「全部笔记」保证新卡片在 DOM 里
        const navAll = document.getElementById('nav-all');
        if (navAll) { navAll.click(); await wait(400); }
        const target = out.newId ? document.querySelector('.memo-card[data-id="' + out.newId + '"]') : null;
        out.targetId = target ? target.dataset.id : null;
        const editBtn = target ? target.querySelector('[data-action="edit"]') : null;
        out.editBtnFound = !!editBtn;
        if (!editBtn) return out;
        editBtn.click();
        await wait(300);
        const editEl = document.querySelector('.memo-edit-card .composer');
        const editCard = editEl ? editEl.closest('.memo-edit-card') : null;
        out.editOpen = !!editEl;
        if (!editEl) return out;
        // 场景前提：编辑器里已经有 @测试联系人（同名改选时正文昵称不变，文本 diff 判不出新增）
        out.beforeText = (editEl.textContent || '').slice(0, 60);
        out.beforeHasAt = /@测试联系人/.test(out.beforeText);
        editEl.focus();
        const s1 = window.getSelection();
        const r1 = document.createRange();
        r1.selectNodeContents(editEl); r1.collapse(false);
        s1.removeAllRanges(); s1.addRange(r1);
        document.execCommand('insertText', false, ' 二次确认');
        await wait(150);
        const atBtn = editCard ? editCard.querySelector('[data-edit-tool="at"]') : null;
        out.atBtnFound = !!atBtn;
        if (atBtn) { atBtn.click(); await wait(500); }
        const boxes = document.querySelectorAll('.tag-suggest.at-suggest');
        const box = boxes.length ? boxes[boxes.length - 1] : null;
        const item = box ? box.querySelector('.tag-suggest-item') : null;
        out.itemName = item ? item.dataset.name : null;
        out.itemUid = item ? item.dataset.uid : null;
        if (item) {
          editEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await wait(300);
        }
        out.afterText = (editEl.textContent || '').slice(-40);
        const saveBtn = editCard ? editCard.querySelector('[data-edit-tool="save"]') : null;
        out.saveFound = !!saveBtn;
        if (saveBtn) { saveBtn.click(); await wait(1200); }
        out.editClosed = !document.querySelector('.memo-edit-card');
        out.toastAfterSave = (document.getElementById('toast') || {}).textContent || '';
        // 清场：删掉这条临时笔记（否则 cacheOnDisk.memos 条数断言假失败）
        const c = await window.ideaNote.sync.cache();
        const memos = Array.isArray(c) ? c : ((c && c.memos) || []);
        out.cacheCount = memos.length;
        out.cacheRecent = memos.slice(0, 3).map((m) => ((m && m.content) || '').slice(0, 40));
        const mine = memos.find((m) => m && String(m.id) === out.newId);
        if (mine) await window.ideaNote.sync.remove(mine.id);
        out.cleaned = !!mine;
      } catch (e) { out.err = String((e && e.message) || e); }
      return out;
    })()`);
    const reEditMsg = (mockCli.sentMessages || []).slice().reverse().find((m) => /二次确认/.test(m.text || ''));
    const editReAtNotifyOk = !!(reEditMsg && reEditMsg.picks && reEditMsg.picks['测试联系人'] === 'u_smoke_1');
    console.log('SMOKE_EDIT_REAT=' + JSON.stringify({
      ...editReAt,
      notifyText: reEditMsg ? reEditMsg.text : null,
      picks: reEditMsg ? reEditMsg.picks : null,
      editReAtNotifyOk
    }));
    console.log('SMOKE_UNPUBLISH=' + JSON.stringify({ calls: unpublishCalls, deletedId: atResult.mentionsCreatedId || '' }));

    // @ 分享页链路：mock 生成的 URL 必须传入 cli.notifyMentions 的第三参
    const cliMessages = mockCli.sentMessages || [];
    const lastMsg = cliMessages[cliMessages.length - 1] || {};
    const pageUrlPassedToCli = /^https:\/\/ideanote\.7373\.com\.cn\/notes\/smoke_abc123$/.test(lastMsg.pageUrl || '');
    console.log('SMOKE_PAGEURL=' + JSON.stringify({ sentCount: cliMessages.length, pageUrl: lastMsg.pageUrl || '', pageUrlPassedToCli }));

    // @ 联想空态要带出失败原因：用户只看到「暂无联系人」时无法判断是打包问题还是 qz CLI 未登录。
    // 直接对一份新的 AtSuggester 挂载验证 emptyText 选项（主输入框那次已缓存联系人，无法复现失败态）
    const atEmptyHint = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      const fake = document.createElement('div');
      fake.contentEditable = 'true';
      fake.textContent = '@';
      document.body.appendChild(fake);
      const composerLike = {
        el: fake,
        value: () => fake.textContent,
        rawValue: () => fake.textContent,
        caretOffset: () => fake.textContent.length,
        replaceText: () => {},
        focus: () => {},
        clear: () => {}
      };
      try {
        let attempts = 0;
        const detach = window.AtSuggester.attach(composerLike, {
          loadContacts: () => {
            attempts++;
            return Promise.resolve(attempts === 1 ? [] : [{ uid: 'u1', nickname: '张三', linkType: 2 }]);
          },
          emptyText: () => '暂无联系人（qz CLI 未登录）'
        });
        // 挂载本身不弹下拉（2026-12-13 起：联想只由用户输入触发），要先派发 input 才开始拉取
        await wait(120);
        const boxesOnAttach = document.querySelectorAll('.tag-suggest.at-suggest');
        const attachBox = boxesOnAttach.length ? boxesOnAttach[boxesOnAttach.length - 1] : null;
        out.shownOnAttach = !!(attachBox && !attachBox.classList.contains('hidden'));
        fake.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(300);
        const boxes = document.querySelectorAll('.tag-suggest.at-suggest');
        const box = boxes.length ? boxes[boxes.length - 1] : null;
        out.shown = !!(box && !box.classList.contains('hidden'));
        out.text = box ? (box.querySelector('.tag-suggest-empty') || {}).textContent || '' : '';
        // 空结果不缓存：越过 1.5s 冷却后再触发一次，必须重新拉取并渲染出联系人
        await wait(1700);
        fake.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(400);
        out.retryItems = box ? box.querySelectorAll('.tag-suggest-item').length : 0;
        out.retryFirstName = box && box.querySelector('.tag-suggest-item') ? box.querySelector('.tag-suggest-item').textContent : null;
        detach();
      } catch (e) {
        out.err = String((e && e.message) || e);
      } finally {
        if (fake.parentNode) fake.parentNode.removeChild(fake);
      }
      return out;
    })()`);
    console.log('SMOKE_AT_EMPTY_HINT=' + JSON.stringify(atEmptyHint));

    // 静默更新检查失败不应弹 toast（2026-11-26 用户报：Windows 冷启动弹「更新失败：<一长串错误码>」）
    await win.webContents.executeJavaScript("document.getElementById('toast').classList.add('hidden'); true");
    win.webContents.send('updater:event', { event: 'error', message: '更新服务器暂未提供更新清单，请稍后再试', manual: false });
    await new Promise((r) => setTimeout(r, 300));
    const silentErrorToast = await win.webContents.executeJavaScript(`(() => {
      const t = document.getElementById('toast');
      return { visible: !!t && !t.classList.contains('hidden'), text: t ? t.textContent : '' };
    })()`);
    console.log('SMOKE_UPDATER_SILENT=' + JSON.stringify(silentErrorToast));

    // 下载完成 → 顶部常驻提示「重要更新已安装(win: 已下载)」+ 按钮「启用新版」（用户 2026-11-27 要求：
    // 一直显示、可手动关闭）。verifies：后续 available/downloading/error 事件不得覆盖或隐藏它；
    // 用户按 × 后同版本不再重弹，换新版本仍会弹。
    const expectReadyText = (process.env.IDEA_NOTE_FORCE_WIN_CONTROLS === '1' || process.platform === 'win32')
      ? '重要更新已下载' : '重要更新已安装';
    const readBar = () => win.webContents.executeJavaScript(`(() => {
      const bar = document.getElementById('update-bar');
      const btn = document.getElementById('update-action');
      const txt = document.getElementById('update-text');
      return {
        visible: !!bar && !bar.classList.contains('hidden'),
        text: txt ? txt.textContent : '',
        actionText: btn ? btn.textContent : '',
        actionVisible: !!btn && !btn.classList.contains('hidden'),
        iconHidden: !btn || btn.classList.contains('hidden')
      };
    })()`);
    win.webContents.send('updater:event', { event: 'downloaded', version: '9.9.9' });
    await new Promise((r) => setTimeout(r, 300));
    const readyBar1 = await readBar();
    // 干扰事件：后续检查/进度/错误都不能把常驻提示顶掉
    win.webContents.send('updater:event', { event: 'available', version: '9.9.9' });
    win.webContents.send('updater:event', { event: 'downloading', percent: 40 });
    win.webContents.send('updater:event', { event: 'error', message: '某错误', manual: false });
    await new Promise((r) => setTimeout(r, 300));
    const readyBar2 = await readBar();
    // 手动关闭：点 × 后隐藏
    await win.webContents.executeJavaScript("document.getElementById('update-close').click(); true");
    await new Promise((r) => setTimeout(r, 200));
    const readyBarClosed = await readBar();
    // 同版本不再重弹
    win.webContents.send('updater:event', { event: 'downloaded', version: '9.9.9' });
    await new Promise((r) => setTimeout(r, 200));
    const readyBarRepeat = await readBar();
    // 新版本仍会弹（也用于截图呈现）
    win.webContents.send('updater:event', { event: 'downloaded', version: '9.9.10' });
    await new Promise((r) => setTimeout(r, 200));
    const readyBarNext = await readBar();
    console.log('SMOKE_UPDATER_READY=' + JSON.stringify({
      expectReadyText, readyBar1, readyBar2, readyBarClosed, readyBarRepeat, readyBarNext
    }));

    // ---- 同步后内容区回到顶部（用户 2026-12-17 报：同步完成但卡片停在旧位置，
    //      必须切一次 tab 才看得到最新内容；tab 有效是因为它们都会 resetFeedTop）----
    // 场景必须真实：新笔记来自「其他设备」→ 只写 mock 服务端 store，不写本地缓存。
    const scrollStep1 = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
        const feed = document.querySelector('.feed');
        out.createdIds = [];
        for (let i = 0; i < 8; i++) {
          const m = await window.ideaNote.sync.create('[smoke-scroll] 填充 ' + i);
          out.createdIds.push(String(m.id));
        }
        document.getElementById('sync-refresh').click();
        await wait(1600);
        feed.scrollTop = 600;
        await wait(300);
        out.beforeScroll = feed.scrollTop;
        out.cardsBefore = document.querySelectorAll('.memo-card').length;
      } catch (e) {
        out.err = String((e && e.message) || e);
      }
      return out;
    })()`);
    // 其他设备新增：直接进 mock store（不走 sync.create，因而不会进本地缓存）
    mockApi.setCreateTime(Math.floor(Date.now() / 1000) + 60);
    const remoteNewNote = await mockApi.createNote({ content_json: { __plain: '[smoke-scroll] 其他设备新增' }, images: [] });
    mockApi.setCreateTime(null);
    const scrollStep2 = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
        const feed = document.querySelector('.feed');
        document.getElementById('sync-refresh').click();
        await wait(2200);
        const first = document.querySelector('.memo-card .memo-content');
        out.afterScroll = feed.scrollTop;
        out.firstText = first ? first.textContent : '';
        out.firstIsRemoteNew = /\\[smoke-scroll\\] 其他设备新增/.test(out.firstText);
        out.cardsAfter = document.querySelectorAll('.memo-card').length;
        // 清理：按 id 删掉本次临时笔记（不用内容匹配），再同步回基线 2 条
        const ids = ${JSON.stringify(scrollStep1.createdIds || [])}.concat([${JSON.stringify(String(remoteNewNote.id))}]);
        for (const id of ids) { try { await window.ideaNote.sync.remove(id); } catch (e) { /* noop */ } }
        document.getElementById('sync-refresh').click();
        await wait(2000);
        out.cardsClean = document.querySelectorAll('.memo-card').length;
      } catch (e) {
        out.err = String((e && e.message) || e);
      }
      return out;
    })()`);
    console.log('SMOKE_SCROLL_SYNC=' + JSON.stringify({ scrollStep1, scrollStep2 }));

    // ---- 转发到 Q助理会话（用户 2026-12-17 要求）：卡片「…」→ 转发 → 选会话 ----
    // 断言链路：菜单有「转发」→ 浮层默认最多 10 条会话 → 搜索过滤 → 点选后按所选 cid 发送
    // （正文/分享页与 @ 通知一致）→ 成功后关闭浮层；无命中显示提示；Esc 可关闭。
    const shareStep = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const out = {};
      try {
        const card = document.querySelector('.memo-card');
        const modal = document.getElementById('share-modal');
        out.modalHiddenAtStart = !!modal && modal.classList.contains('hidden');
        card.querySelector('.memo-ellipsis').click();
        await wait(80);
        out.menuText = Array.prototype.map
          .call(card.querySelectorAll('.memo-menu button'), (b) => b.textContent).join(',');
        const shareBtn = card.querySelector('.memo-menu [data-action="share"]');
        out.menuHasShare = !!shareBtn;
        if (shareBtn) shareBtn.click();
        await wait(600);
        out.modalShown = !modal.classList.contains('hidden');
        out.items = modal.querySelectorAll('.share-item').length;
        out.firstTitle = modal.querySelector('.share-item-title') ? modal.querySelector('.share-item-title').textContent : '';
        // 输入框位置：列表 10 条时（下面还会在 1 条 / 0 条时各测一次，必须完全一致）
        const searchBox = () => document.getElementById('share-search').getBoundingClientRect();
        out.searchTopFull = searchBox().top;
        out.cardHeightFull = Math.round(document.querySelector('.share-card').getBoundingClientRect().height);
        // 头像：有图只显示图（首字隐藏），无图的只显示首字
        out.avatars = Array.from(modal.querySelectorAll('.share-avatar')).map((a) => {
          const t = a.querySelector('.share-avatar-text');
          return {
            hasImg: a.classList.contains('has-img'),
            imgCount: a.querySelectorAll('img').length,
            textVisible: !!t && getComputedStyle(t).display !== 'none'
          };
        });
        // 搜索：输入关键字 → 220ms 防抖后后端过滤
        const input = document.getElementById('share-search');
        input.value = '项目';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(700);
        out.filteredItems = modal.querySelectorAll('.share-item').length;
        out.filteredTitle = modal.querySelector('.share-item-title') ? modal.querySelector('.share-item-title').textContent : '';
        out.searchTopFiltered = searchBox().top;
        // 点第一项 → 转发
        const first = modal.querySelector('.share-item');
        out.clickedCid = first ? first.dataset.cid : '';
        if (first) first.click();
        await wait(700);
        out.modalClosedAfterShare = modal.classList.contains('hidden');
        const toast = document.getElementById('toast');
        out.toastText = toast ? toast.textContent : '';
        out.toastVisible = !!toast && !toast.classList.contains('hidden');
        // 无命中提示 + Esc 关闭
        card.querySelector('.memo-ellipsis').click();
        await wait(80);
        const sb2 = card.querySelector('.memo-menu [data-action="share"]');
        if (sb2) sb2.click();
        await wait(500);
        const input2 = document.getElementById('share-search');
        input2.value = 'zzz不存在';
        input2.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(800);
        out.emptyItems = modal.querySelectorAll('.share-item').length;
        out.emptyText = document.getElementById('share-status').textContent;
        out.searchTopEmpty = document.getElementById('share-search').getBoundingClientRect().top;
        out.cardHeightEmpty = Math.round(document.querySelector('.share-card').getBoundingClientRect().height);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(200);
        out.closedByEsc = modal.classList.contains('hidden');
      } catch (e) {
        out.err = String((e && e.message) || e);
      }
      return out;
    })()`);
    console.log('SMOKE_SHARE=' + JSON.stringify({ shareStep, shareCalls: cliState.shareCalls, convQueries: cliState.convQueries }));

    // ---- 掉登录治理（2026-12-24 用户报「启动后竟然退出登录了」的回归闸门）----
    // 凭证被平台判死时：主界面与笔记必须保住，绝不显示登录页；顶部提示条出现；
    // 「重新授权」可用；重新授权成功后提示条自动收起。
    mockApi.setExpireMode(true);
    const authExpireStep = await win.webContents.executeJavaScript(`(async () => {
      const out = {};
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      try {
        const loginView = document.getElementById('login-view');
        const appView = document.getElementById('app-view');
        const authBar = document.getElementById('auth-bar');
        const syncBtn = document.getElementById('sync-refresh');
        out.cardsBefore = document.querySelectorAll('.memo-card').length;
        out.barHiddenBefore = authBar.classList.contains('hidden');
        // 连续两次同步失败 = 渲染层连续确认 2 次凭证失效（与真实链路同一条判定）
        syncBtn.click();
        await wait(600);
        syncBtn.click();
        await wait(800);
        out.loginStillHidden = loginView.classList.contains('hidden');
        out.appStillVisible = !appView.classList.contains('hidden');
        out.authBarShown = !authBar.classList.contains('hidden');
        out.authBarText = (document.getElementById('auth-bar-text').textContent || '');
        out.cardsAfter = document.querySelectorAll('.memo-card').length;
        out.barZIndex = parseInt(getComputedStyle(authBar).zIndex, 10) || 0;
        // 「重新授权」必须能再次发起授权（打开授权窗口），且提示条保持
        document.getElementById('auth-bar-action').click();
        await wait(400);
        out.reauthClicked = true;
        out.barStillShownAfterReauth = !authBar.classList.contains('hidden');
      } catch (e) { out.err = String((e && e.message) || e); }
      return out;
    })()`);
    console.log('SMOKE_AUTH_EXPIRE=' + JSON.stringify(authExpireStep));

    // 重新授权成功（主进程推 success 事件）：提示条收起、笔记恢复
    mockApi.setExpireMode(false);
    win.webContents.send('auth:event', { type: 'success' });
    await new Promise((r) => setTimeout(r, 1200));
    const authRecovered = await win.webContents.executeJavaScript(`(() => ({
      barHidden: document.getElementById('auth-bar').classList.contains('hidden'),
      loginHidden: document.getElementById('login-view').classList.contains('hidden'),
      appVisible: !document.getElementById('app-view').classList.contains('hidden'),
      cards: document.querySelectorAll('.memo-card').length
    }))()`);
    console.log('SMOKE_AUTH_RECOVERED=' + JSON.stringify(authRecovered));

    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(__dirname, 'screenshot.png'), image.toPNG());

    // 磁盘验证：登录态已持久化 + 缓存已写入
    const authOnDisk = fs.existsSync(authFile) ? JSON.parse(fs.readFileSync(authFile, 'utf8')) : null;
    const cacheOnDisk = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : null;
    console.log('SMOKE_AUTH_UID=' + (authOnDisk ? authOnDisk.q_uid : 'null'));
    console.log('SMOKE_CACHE_COUNT=' + (cacheOnDisk && cacheOnDisk.memos ? cacheOnDisk.memos.length : -1));

    // 磁盘验证：图片本地副本 + 映射索引
    const mediaRemoteFile = path.join(tmpDir, 'media-remote.json');
    console.log('SMOKE_MEDIA_REMOTE_FILE=' + JSON.stringify({
      exists: fs.existsSync(mediaRemoteFile),
      content: fs.existsSync(mediaRemoteFile) ? fs.readFileSync(mediaRemoteFile, 'utf8') : '',
      calls: cliState.imageUrlCalls
    }));

    const mediaIndexFile = path.join(tmpDir, 'media-index.json');
    const mediaIndexOnDisk = fs.existsSync(mediaIndexFile)
      ? JSON.parse(fs.readFileSync(mediaIndexFile, 'utf8')) : null;
    const uploadedName = mediaIndexOnDisk ? mediaIndexOnDisk['img_uploaded'] : null;
    const mediaFileOnDisk = !!(uploadedName && fs.existsSync(path.join(tmpDir, 'media', uploadedName)));
    const mediaFileBytes = mediaFileOnDisk ? fs.statSync(path.join(tmpDir, 'media', uploadedName)).size : -1;
    console.log('SMOKE_MEDIA=' + JSON.stringify({ uploadedName, mediaFileOnDisk, mediaFileBytes }));

    // ---- 输入框草稿（QFlow 需求 2026-12-27）：未发送内容本地保留、重启回显、清空后删除 ----
    // 真实链路：渲染层打字 → 400ms 防抖 → IPC → 主进程 DraftStore 落盘；
    // webContents.reload() 让 init 重新跑，等价于「关掉软件再打开」验证回填。
    const draftFile = path.join(tmpDir, 'composer-draft.json');
    const DRAFT_TEXT = '冒烟草稿 #草稿标签 @测试联系人';
    const draftTyped = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      try {
        const c = document.getElementById('composer');
        // 清场：Esc（用户清空路径）+ 直接清 DOM，确保输入框里只有本条草稿
        c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(150);
        c.innerHTML = '';
        c.focus();
        document.execCommand('insertText', false, ${JSON.stringify(DRAFT_TEXT)});
        await wait(900); // 防抖 400ms + IPC 落盘余量
        out.composerText = c.textContent || '';
      } catch (e) { out.err = String((e && e.message) || e); }
      return out;
    })()`);
    const draftOnDisk = fs.existsSync(draftFile) ? JSON.parse(fs.readFileSync(draftFile, 'utf8')) : null;
    console.log('SMOKE_DRAFT_TYPED=' + JSON.stringify({ typed: draftTyped, onDisk: draftOnDisk && draftOnDisk.text }));

    const draftReloaded = await new Promise((resolve) => {
      win.webContents.once('did-finish-load', () => resolve(true));
      win.webContents.reload();
    });
    const draftRestored = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = { reloaded: ${draftReloaded} };
      try {
        const c = document.getElementById('composer');
        // 回填走异步 IPC：轮询到正文出现为止（最多 5s），不写死等待
        for (let i = 0; i < 20; i += 1) {
          if ((c.textContent || '').indexOf(${JSON.stringify(DRAFT_TEXT)}) !== -1) break;
          await wait(250);
        }
        out.text = c.textContent || '';
        // 回填不得自动弹联想下拉（setValue 不派发 input 事件）
        out.suggestOpen = document.querySelectorAll('.tag-suggest:not(.hidden)').length;
        c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(700);
        out.textAfterEsc = c.textContent || '';
      } catch (e) { out.err = String((e && e.message) || e); }
      return out;
    })()`);
    const draftExistsAfterEsc = fs.existsSync(draftFile);
    console.log('SMOKE_DRAFT_RESTORED=' + JSON.stringify({ restored: draftRestored, existsAfterEsc: draftExistsAfterEsc }));

    // 逐条断言（失败时打印具体项，便于定位；以前一条大表达式只看得到 SMOKE_PASS=false）
    const checks = {
      c01: result.loginHidden,
      c02: result.appVisible,
      c03: result.winCtlBoxCount === 2,
      c04: JSON.stringify(result.winCtlCounts) === JSON.stringify([3, 3]),
      c05: JSON.stringify(result.winCtlInDragParent) === JSON.stringify([true, true]),
      c06: result.gripsExists === true,
      c07: result.gripCount === 8,
      c08: result.gripEdges === 'top|bottom|left|right|top-left|top-right|bottom-left|bottom-right',
      c09: result.gripRegion === 'no-drag',
      c10: result.gripContainerPE === 'none',
      c11: result.winCtlModeText === 'resize-api',
      c12: (process.env.IDEA_NOTE_FORCE_WIN_CONTROLS === '1'
        ? (resizeResult.skipped === false && resizeResult.grewRight === true)
        : resizeResult.skipped === true),
      c13: (result.platformWinClass === true
        ? (JSON.stringify(result.winCtlSelfShown) === JSON.stringify([true, true])
           && result.winCtlRectMax > 0
           && result.winCtlSizeOk === true
           && JSON.stringify(result.winCtlRegions) === JSON.stringify(['no-drag', 'no-drag'])
           && typeof result.winCtlRightGap === 'number' && result.winCtlRightGap >= 0 && result.winCtlRightGap <= 60
           && result.gripDisplay === 'block')
        : (JSON.stringify(result.winCtlSelfShown) === JSON.stringify([false, false])
           && result.winCtlRectMax === 0
           && result.gripDisplay === 'none')),
      c14: result.userName === '测试用户',
      c15: result.cardCount === 2,
      c16: result.sidebarTagCount === 2,
      c17: result.authUid === 'q10001',
      c18: result.authNickname === '测试用户',
      c19: !!result.createdId,
      c20: JSON.stringify(result.createdTags) === JSON.stringify(['测试']),
      c21: result.updatedContent === '已改 #改过',
      c22: result.pullCount === 2,
      c23: result.filteredCardCount === 1,
      c24: result.trashCardCount === 0,
      c25: result.trashTitle === '回收站',
      c26: /暂未开放回收站/.test(result.trashEmptyText),
      c27: result.cardCountAfterBack === 2,
      c28: /^https:\/\//.test(result.brokenSrc || ''),  // 占位徽标保留了原始 https 地址（可排查）
      c29: result.imgHasThumbParam,
      c30: result.mdOk,
      c31: result.tagsOk,
      c32: result.listEnterOk,
      c33: result.listExitOk,
      c34: result.beginListOk,
      c35: // 图片上传链路
      !!result.upload,
      c36: result.upload.imageId === 'img_uploaded',
      c37: result.mediaFileName === 'img_uploaded.png',
      c38: result.localThumbCount >= 1,
      c39: /^file:\/\//.test(result.localThumbSrc || ''),
      c40: result.protocolImageLoaded === true,
      c41: result.lightboxOpen === true,
      c42: result.lightboxClosed === true,
      c43: result.missingBadgeCount >= 1,
      c44: // 远端地址兜底：本机无副本的 image_id 由 qz CLI 给出的 CDN 地址渲染（不再只能看占位）
      result.remoteIndexCount >= 1,
      c45: !!result.remoteThumbSrc,
      c46: result.remoteHasThumbParam === true,
      c47: cliState.imageUrlCalls.includes('1'),
      c48: // qz CLI 未登录：应用自动调起扫码登录（界面不出现命令行提示）
      qzLoginTrigger.modalShown === true,
      c49: qzLoginTrigger.commandHintInUi === false,
      c50: !qzLoginTrigger.err,
      c51: qzQrView.modalShown === true,
      c52: qzQrView.hasSvg === true && qzQrView.isSvgClass === true,
      c53: qzQrView.matrixSize === 33,  // 真实样本解析成 33×33 模块
      c54: qzQrView.width === 328 && qzQrView.height === 328,  // (33+4*2)*8
      c55: qzQrView.viewBox === '0 0 328 328' && qzQrView.rects > 1,
      c56: qzQrView.hasWhiteBg === true && qzQrView.crisp === true,
      c57: qzCancelResult.hidden === true,
      c58: cliState.qrLoginCancels >= 1,
      c59: cliState.qrLoginStarts >= 2,
      c60: qzSuccessView.modalHidden === true,
      c61: qzSuccessView.toastVisible === true,
      c62: /已登录/.test(qzSuccessView.toastText || ''),
      c63: mediaFileOnDisk,
      c64: mediaFileBytes === SMOKE_PNG.length,
      c65: uploadedName === 'img_uploaded.png',
      c66: authOnDisk,
      c67: authOnDisk.q_uid === 'q10001',
      c68: !!authOnDisk.access_token,
      c69: !!authOnDisk.refresh_token,
      c70: cacheOnDisk,
      c71: cacheOnDisk.memos.length === 2,
      c72: // 标签联想交互（窗口显示后跑）
      editResult.editOpen === true,
      c73: editResult.suggestShownOnEnter === false,   // 进入编辑不自动弹下拉（2026-12-13 用户报）
      c74: editResult.suggestClosedAfterMove === true, // 主动点 # 弹出后，光标移到普通文字即关闭
      c75: editResult.editCanceled === true,
      c76: // 编辑卡片工具栏 @：插入 ' @' 且弹出联系人联想（此前是占位 toast）
      editResult.editAtBtnFound === true,
      c77: editResult.editAtInserted === true,
      c78: editResult.editAtShown === true,
      c79: editResult.editAtItems > 0,
      c80: !editResult.tagSuggestErr,
      c81: // @联系人联想 + 提及通知
      atResult.atShown1 === true,
      c82: atResult.atItemCount === 20,
      c83: /测试联系人/.test(atResult.atFirstName || ''),
      c84: atResult.atFirstRelation === '朋友',
      c85: atResult.atVisibleRowsOk === true,
      c86: atResult.atScrollable === true,
      c87: atResult.atClosedAfterEsc === true,
      c88: atResult.notifyOk === true,
      c89: atResult.notifySentCount === 1,
      c90: atResult.notifySentName === '测试联系人',
      c91: pageUrlPassedToCli === true,
      c92: // 空态提示带原因（避免只看到「暂无联系人」无法定位）+ 空结果不缓存（下次触发重试）
      atEmptyHint.shown === true,
      c93: /qz CLI 未登录/.test(atEmptyHint.text || ''),
      c94: atEmptyHint.retryItems === 1,
      c95: // @ 分享页删除联动：删除含 @ 笔记时 unpublish 收到对应 id
      unpublishCalls.includes(String(atResult.mentionsCreatedId || '')),
      c96: // 静默更新检查失败不弹 toast（2026-11-26 用户报 Windows 冷启动「更新失败 + 长错误码」）
      silentErrorToast.visible === false,
      c97: !atResult.atErr,
      // 下载完成后的常驻「启用新版」提示（2026-11-27 用户要求）
      c98: readyBar1.visible === true,
      c99: readyBar1.text === expectReadyText,
      c100: readyBar1.actionText === '启用新版' && readyBar1.actionVisible === true,
      c101: readyBar2.visible === true && readyBar2.text === expectReadyText, // 后续事件不覆盖
      c102: readyBarClosed.visible === false,                                 // 可手动关闭
      c103: readyBarRepeat.visible === false,                                 // 同版本不重弹
      c104: readyBarNext.visible === true && readyBarNext.text === expectReadyText,
      // qz CLI 扫码成功后无需重启：联系人立即重拉、图片立即补齐（2026-11-28 用户报）
      c105: reloginBefore.items === 0 && reloginBefore.placeholder >= 1,
      c106: reloginAfter.items > 0,
      c107: reloginAfter.badgeSrcs.some((s) => s.indexOf('img_mock_no_url') !== -1) && !!reloginRemoteMap.img_mock_no_url,
      c108: cliState.authCacheResets >= 1,
      // 点图片占位：可点击 → 补不出来且未登录 → 直接拉起扫码登录
      c109: missingInfo.count >= 1 && missingInfo.clickable === missingInfo.count,
      c110: cliState.qrLoginStarts > startsBeforeClick,
      c111: missingClick.modalShown === true,
      // 大图 lightbox：关闭按钮在右上角（不在底部工具栏）、蒙层挡住窗口三按钮（2026-11-28 用户要求）
      c112: result.lbCloseOnTop === true,
      c113: result.lbCloseBtnToolbarClose === 0,
      c114: result.lbZIndex >= 1500 && (result.lbWinCtlZIndex === null || result.lbZIndex > result.lbWinCtlZIndex),
      c115: result.lbGripZIndex === null || result.lbZIndex > result.lbGripZIndex,
      c116: result.lbCoversWinControls === null
        ? result.lbHitIsWinCtl === null          // 默认 mac 模式：三按钮不显示，无从断言
        : (result.lbCoversWinControls === true && result.lbHitIsWinCtl === false),
      // mac 原生交通灯在 DOM 之上，必须经 IPC 隐藏：打开时 false、关闭时 true
      c117: buttonsVisibleCalls.indexOf(false) !== -1 && buttonsVisibleCalls.indexOf(true) !== -1,
      // @ 下拉选中 → 通知按选中账号的 uid 定位（用户报「@了王晔，通知发给同名陌生账号」的回归闸门）
      c118: atResult.pickName === '测试联系人' && atResult.pickUid === 'u_smoke_1',
      c119: pickedUidPassed === true,
      c120: /@测试联系人/.test(atResult.afterPickText || ''),
      // 编辑里重选同名账号（正文昵称不变）也必须发通知：文本 diff 判不出，靠 pickedInEdit
      c121: editReAt.editOpen === true && editReAt.itemUid === 'u_smoke_1',
      c122: editReAtNotifyOk === true,
      c123: !editReAt.err && editReAt.cleaned === true,
      // 场景有效性：编辑前正文就已含 @测试联系人（纯文本 diff 会判成「没新增」→ 旧逻辑漏发）
      c124: editReAt.beforeHasAt === true && editReAt.itemName === '测试联系人',
      // 紧贴前面文字直接输入 @ 也弹下拉（用户 2026-12-01 要求，此前必须先打空格）
      c125: atResult.atAdjacentShown === true && atResult.atAdjacentItems > 0,
      // @提及 chip（蓝底）必须与 #标签 chip（暖棕底）区分开（用户 2026-12-01 要求）
      c126: !!(atResult.atChip && atResult.atChip.atFound && atResult.atChip.tagFound
        && /@测试联系人/.test(atResult.atChip.atText || '')
        && atResult.atChip.atBg !== atResult.atChip.tagBg
        && atResult.atChip.atBg !== 'rgba(0, 0, 0, 0)'),
      // 进入编辑自动弹联想下拉的回归闸门（用户 2026-12-13 报：点编辑标签下拉就出来）
      c127: editResult.atShownOnEnter === false,
      c128: editResult.tagBtnFound === true && editResult.tagShownAfterBtn === true && editResult.tagItemsAfterBtn > 0,
      // 同步带回更新内容后内容区回到顶部（用户 2026-12-17 报：不切 tab 看不到最新卡片）
      c129: !scrollStep1.err && !scrollStep2.err
        && scrollStep1.beforeScroll > 0                              // 场景有效：确实停在列表中部
        && scrollStep2.cardsAfter > scrollStep1.cardsBefore          // 同步确实带回了新笔记
        && scrollStep2.firstIsRemoteNew === true                      // 新笔记渲染在首位
        && scrollStep2.afterScroll === 0                              // 同步后已回到顶部
        && scrollStep2.cardsClean === 2,                              // 临时笔记按 id 清理干净（不影响 c71）
      // 转发到 Q助理会话（用户 2026-12-17 要求）：菜单项 / 默认最近 10 条 / 搜索 / 按所选会话发送
      c130: shareStep.modalHiddenAtStart === true
        && shareStep.menuHasShare === true
        && shareStep.menuText === '编辑,转发,展示到桌面,删除',
      c131: shareStep.modalShown === true
        && shareStep.items === 10                                    // mock 有 14 条，默认只展示最近 10 条
        && shareStep.firstTitle === '测试联系人',
      c132: shareStep.filteredItems === 1 && shareStep.filteredTitle === '项目讨论群',
      c133: (() => {
        if (cliState.shareCalls.length !== 1) return false;
        const call = cliState.shareCalls[0];
        // 发到用户点选的那个会话 + 带分享页链接 + 正文非空
        if (call.conversationId !== shareStep.clickedCid) return false;
        if (!/smoke_abc123/.test(String(call.pageUrl || ''))) return false;
        if (!String(call.text || '').trim()) return false;
        // 定稿文案：正文 + 「转发自XXX的灵感笔记，查看完整笔记：URL」；不要「【灵感笔记】…@了你：」
        const body = makeShareText(call.senderName, call.text, call.pageUrl);
        if (/@了你|【灵感笔记】/.test(body)) return false;
        return /转发自.+的灵感笔记，查看完整笔记：https:\/\/ideanote\.7373\.com\.cn\/notes\/smoke_abc123$/.test(body);
      })(),
      c134: shareStep.modalClosedAfterShare === true
        && shareStep.toastVisible === true
        && /已转发到/.test(String(shareStep.toastText || '')),
      c135: shareStep.emptyItems === 0 && /没有匹配的会话/.test(String(shareStep.emptyText || '')),
      c136: shareStep.closedByEsc === true && !shareStep.err,
      // @ 下拉搜索框（用户 2026-12-17 要求）：在浮层里直接搜，不靠正文继续输入
      c139: atResult.atSearchExists === true
        && atResult.atStillShownWhileTyping === true          // 在搜索框里打字不会把下拉关掉
        && atResult.atSearchItems === 1                        // 25 个联系人里只有 Pitt 命中
        && /Pitt/.test(String(atResult.atSearchFirst || '')),
      c140: /@Pitt\s*$/.test(String(atResult.atSearchPickedText || ''))  // 用打开时的锚点插入，位置不丢
        && atResult.atClosedAfterSearchPick === true
        && atResult.atSearchCleared === true,
      // 输入框位置稳定：列表 10 条 / 1 条 / 0 条（含无命中空态）时位置必须一致，不能上下串
      c137: Number.isFinite(shareStep.searchTopFull)
        && Math.abs(shareStep.searchTopFull - shareStep.searchTopFiltered) < 1
        && Math.abs(shareStep.searchTopFull - shareStep.searchTopEmpty) < 1
        && shareStep.cardHeightFull === shareStep.cardHeightEmpty,
      // 头像不融合：有图只显示图（首字隐藏），无图只显示首字（不挂 img）
      c138: Array.isArray(shareStep.avatars) && shareStep.avatars.length === 10
        && shareStep.avatars[0].hasImg === true
        && shareStep.avatars[0].imgCount === 1
        && shareStep.avatars[0].textVisible === false
        && shareStep.avatars.slice(1).every((a) => a.imgCount === 0 && a.textVisible === true),
      // 掉登录治理（2026-12-24 用户报「启动后竟然退出登录了」）：凭证判死也绝不踢回登录页
      c141: !authExpireStep.err && authExpireStep.cardsBefore >= 1 && authExpireStep.barHiddenBefore === true,
      c142: authExpireStep.loginStillHidden === true && authExpireStep.appStillVisible === true,
      c143: authExpireStep.authBarShown === true
        && authExpireStep.cardsAfter === authExpireStep.cardsBefore   // 笔记一张都不能少
        && authExpireStep.barZIndex >= 250
        && /登录已过期/.test(String(authExpireStep.authBarText || '')),
      c144: authExpireStep.reauthClicked === true
        && authExpireStep.barStillShownAfterReauth === true
        && authRecovered.barHidden === true                            // 重新授权成功：提示条收起
        && authRecovered.loginHidden === true && authRecovered.appVisible === true
        && authRecovered.cards === authExpireStep.cardsBefore,
      // 输入框草稿（QFlow 需求 2026-12-27）：未发送内容本地保留、重启回显、清空后删除
      c145: !draftTyped.err && String(draftTyped.composerText || '').indexOf(DRAFT_TEXT) !== -1,
      c146: !!(draftOnDisk && draftOnDisk.text === DRAFT_TEXT),        // 防抖后已真实落盘且逐字一致
      c147: !draftRestored.err && String(draftRestored.text || '').indexOf(DRAFT_TEXT) !== -1, // 重启回显
      c148: draftRestored.suggestOpen === 0,                           // 回填不自动弹联想下拉
      c149: draftExistsAfterEsc === false && draftRestored.textAfterEsc === '', // Esc 清空输入=丢弃草稿
    };
    const failed = Object.keys(checks).filter((k) => !checks[k]);
    if (failed.length) console.log('SMOKE_FAILED=' + JSON.stringify(failed));
    const pass = failed.length === 0;
    console.log('SMOKE_PASS=' + pass);
    app.exit(pass ? 0 : 1);
  } catch (err) {
    console.error('SMOKE_ERROR=' + (err && err.stack || err));
    app.exit(1);
  }
});
