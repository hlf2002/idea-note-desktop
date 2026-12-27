/**
 * app-core.js —— 应用核心装配（Q助理开放平台版）
 *
 *  - AuthStore / QzOpenApi / IdeaSync 实例化
 *  - 注册全部 IPC（登录态、扫码授权、灵感笔记同步、图片上传）
 * 供 main.js（真实运行）与 smoke-test.js（集成测试）复用
 *
 * 登录链路：
 *   auth:start → 中转服务 /oauth/start 拿 state + 授权地址 → 内嵌窗口打开授权页
 *              → 用户用 Q助理 App 扫码确认 → 平台回调中转服务 → 主进程轮询 /oauth/poll
 *              → 拿到 access_token / refresh_token → 落盘 → 通知渲染层
 * 永续登录：refresh_token 90 天滚动，运行期每 30 分钟检查，快过期就换新并立即落盘。
 */
'use strict';

const { ipcMain, shell, dialog, BrowserWindow, app } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { AuthStore } = require('./qz/auth');
const { QzOpenApi } = require('./qz/openapi');
const { IdeaSync } = require('./qz/sync');
const { MediaStore, validateImage } = require('./qz/media');
const { RemoteMediaStore, pairImageUrls } = require('./qz/media-remote');
// 输入框草稿：未发送内容本地保留，重启自动回显（QFlow 需求 2026-12-27）
const { DraftStore, draftFilePath } = require('./qz/draft-store');
const { QzCli } = require('./qz/cli');
const { publishNotePage, unpublishNotePages } = require('./qz/notes-page');
const {
  RELAY_BASE_URL,
  QZ_APP_KEY,
  RELAY_CLIENT_PIN,
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_POLL_TIMEOUT_MS,
  IMAGE_MAX_COUNT
} = require('./qz/config');

/** 已知数据目录名：flomo-local → idea-note-local → 灵感笔记（应用改名/打包导致 userData 路径变化） */
const KNOWN_DIR_NAMES = ['flomo-local', 'idea-note-local', '灵感笔记'];

function initApp({ authFile, cacheFile, legacyFile, dataDir, apiOverride, qzCliOverride, notesPageOverride, notesUnpublishOverride }) {
  const authStore = new AuthStore(authFile);
  const loaded = authStore.load();
  let legacyNotice = false;

  if (loaded && loaded.legacy) {
    // 旧版内部接口登录态无法续期到开放平台：备份后要求重新扫码一次
    legacyNotice = true;
    try { fs.renameSync(authFile, authFile + '.legacy-' + Date.now()); } catch (e) { /* noop */ }
  }

  /** 登录态落盘 + 镜像到其它已知数据目录（保证任何入口打开都不用重新登录） */
  function persistAuth(auth) {
    const saved = authStore.save(auth);
    mirrorAuthFile(authFile);
    return saved;
  }

  /** 把 auth.json 镜像到所有已知数据目录 */
  function mirrorAuthFile(authFilePath) {
    const base = path.dirname(authFilePath);
    // 仅当当前数据目录是已知目录名时才镜像（临时测试目录等不处理）
    if (!KNOWN_DIR_NAMES.includes(path.basename(base))) return;
    const appData = path.dirname(base); // .../Application Support
    for (const name of KNOWN_DIR_NAMES) {
      const d = path.join(appData, name);
      if (d === base) continue;
      try {
        fs.mkdirSync(d, { recursive: true });
        fs.copyFileSync(authFilePath, path.join(d, 'auth.json'));
        console.log('[idea-note-local] 登录态已镜像: ' + d);
      } catch (e) {
        console.warn('[idea-note-local] 登录态镜像失败 (' + d + '): ' + e.message);
      }
    }
  }

  const api = apiOverride || new QzOpenApi({
    relayUrl: RELAY_BASE_URL,
    appKey: QZ_APP_KEY,
    clientPin: RELAY_CLIENT_PIN,
    // token 轮换必须立即落盘：否则旧 refresh_token 已失效，会导致掉登录
    onTokens: (auth) => persistAuth(auth),
    // 刷新前先看磁盘：另一个入口（flomo-local / 灵感笔记 目录）可能已轮换过 token，
    // 继续用内存里的旧 refresh_token 会被平台判「重放」并作废整族 token
    reloadAuth: () => authStore.peekDisk()
  });
  if (loaded && !loaded.legacy && loaded.access_token) api.setAuth(loaded);

  const sync = new IdeaSync({ api, cacheFile });
  // 本地图片缓存：平台只给 image_id，不给 URL，本机展示靠这份副本
  const baseDir = dataDir || path.dirname(cacheFile);
  const mediaStore = new MediaStore({
    dir: path.join(baseDir, 'media'),
    indexFile: path.join(baseDir, 'media-index.json')
  });
  // 远端图片地址兜底（image_id → CDN URL）：本机副本优先，老数据/其他设备上传的图靠它展示
  const remoteMediaStore = new RemoteMediaStore({
    file: path.join(baseDir, 'media-remote.json')
  });
  // 顶部输入框草稿：用户写了没发送的内容留在本机，重启后回显（发送成功/手动清空即删除）
  const draftStore = new DraftStore({ file: draftFilePath(baseDir) });
  // 本机 qz CLI（@ 提及通知用；spawn 子进程，不可用时不阻塞发布）
  // appPath 用于探测应用捆绑的 qzhuliCLI（asar 内 dist/cmd.js，ELECTRON_RUN_AS_NODE 运行）；
  // 开发态（npm start / smoke）app.getAppPath() 即项目根，node --test 不加载本模块。
  const cli = qzCliOverride || new QzCli({
    appPath: (app && typeof app.getAppPath === 'function') ? app.getAppPath() : process.cwd()
  });
  // 诊断日志落盘：Windows 安装版没有终端，qz CLI 的降级/崩溃原因只能靠文件回传定位
  if (typeof cli.setLogFile === 'function') {
    cli.setLogFile(path.join(baseDir, 'qz-cli.log'));
  }

  // ---------- 登录态 ----------
  ipcMain.handle('auth:get', () => {
    // 不把 token 回传渲染层；只返回展示信息
    const a = authStore.auth;
    if (!a) return null;
    return {
      q_uid: a.q_uid,
      nickname: a.nickname,
      avatar: a.avatar,
      authorized_at: a.authorized_at
    };
  });
  ipcMain.handle('auth:legacyNotice', () => {
    const v = legacyNotice;
    legacyNotice = false; // 只提示一次
    return v;
  });
  ipcMain.handle('auth:logout', async () => {
    cancelLogin();
    authStore.clear();
    api.setAuth(null);
    if (api.stopKeepAlive) api.stopKeepAlive();
    return true;
  });
  // 鉴权探测：判断当前持久化登录态是否还能通过服务端校验（不破坏登录态）
  ipcMain.handle('auth:probe', async () => {
    if (typeof api.probeAuth !== 'function') return { ok: !!api.isAuthed, reason: 'unsupported' };
    return api.probeAuth();
  });
  // 登录态状态（不触发网络）：渲染层据此决定「主界面 + 重新授权提示条」还是登录页。
  // expired=true 表示凭证已被平台判死、但本地登录态与缓存仍保留 —— 此时绝不显示登录页。
  ipcMain.handle('auth:state', () => ({
    authed: !!api.isAuthed,
    expired: !!api.authExpired
  }));

  // ---------- IPC 错误透传 ----------
  // Electron IPC 序列化错误时只保留 message（自定义 code 属性会丢失），
  // 因此鉴权类错误统一用 [AUTH] 前缀标记，渲染层据此识别而不会误判/强制登出。
  function toRendererError(err) {
    if (err && (err.code === 401 || err.authExpired)) {
      return new Error('[AUTH] ' + (err.message || '登录状态异常'));
    }
    return err;
  }
  async function guard(fn) {
    try {
      return await fn();
    } catch (err) {
      throw toRendererError(err);
    }
  }

  // ---------- 扫码授权（内嵌窗口 + 主进程轮询） ----------
  let loginSession = null;
  let authWin = null;

  function notifyAuthEvent(getWindow, payload) {
    const win = getWindow && getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('auth:event', payload);
  }

  function cancelLogin() {
    if (loginSession && loginSession.timer) clearInterval(loginSession.timer);
    loginSession = null;
    if (authWin && !authWin.isDestroyed()) authWin.destroy();
    authWin = null;
  }

  /** 开始登录：拿 state + 授权地址 → 打开内嵌授权窗口 → 轮询结果 */
  async function startLogin(getWindow) {
    cancelLogin();
    const { state, authorizeUrl } = await api.startLogin();

    const parent = getWindow ? getWindow() : undefined;
    authWin = new BrowserWindow({
      width: 430,
      height: 640,
      title: '使用 Q助理 扫码登录',
      autoHideMenuBar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      show: false,
      parent: parent || undefined,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
    });
    authWin.once('ready-to-show', () => { if (authWin) authWin.show(); });
    authWin.loadURL(authorizeUrl);

    const session = { state, timer: null, startedAt: Date.now() };
    loginSession = session;

    session.timer = setInterval(async () => {
      if (!loginSession || loginSession.state !== state) return;
      if (Date.now() - session.startedAt > LOGIN_POLL_TIMEOUT_MS) {
        cancelLogin();
        notifyAuthEvent(getWindow, { type: 'expired', message: '授权超时，请重新发起登录' });
        return;
      }
      try {
        const res = await api.pollLogin(state);
        if (!loginSession || loginSession.state !== state) return;
        if (res.status === 'pending') return;
        if (res.status === 'ok') {
          const savedAuth = await api.acceptLoginResult(res);
          // onTokens 已在真实 api 里落盘；这里用返回值再兜一次，保证注入 mock api 时同样持久化
          if (savedAuth) persistAuth(savedAuth);
          else if (api.auth) persistAuth(api.auth);
          cancelLogin();
          notifyAuthEvent(getWindow, { type: 'success' });
        } else if (res.status === 'error') {
          cancelLogin();
          notifyAuthEvent(getWindow, {
            type: 'error',
            message: res.error === 'access_denied' ? '你已取消授权' : '授权失败，请重试'
          });
        } else {
          cancelLogin();
          notifyAuthEvent(getWindow, { type: 'expired', message: '授权会话已过期，请重新发起登录' });
        }
      } catch (err) {
        // 单次轮询失败不致命（网络抖动），继续等下一次
        console.warn('[auth] 轮询失败: ' + (err && err.message));
      }
    }, LOGIN_POLL_INTERVAL_MS);
    if (session.timer.unref) session.timer.unref();

    return { state };
  }

  // ---------- qz CLI 扫码登录（@ 提及等本机能力依赖 qz 登录态） ----------
  // 用户不知道 qz CLI 存在，未登录时绝不提示「请运行 qz auth login」——应用直接发起扫码登录，
  // 二维码渲染在应用内（终端半块字符，白底黑字即可扫）。扫码成功后 CLI 自己落盘凭据。
  let qzLoginHandle = null;
  function cancelQzLogin() {
    if (qzLoginHandle) {
      try { qzLoginHandle.cancel(); } catch (e) { /* noop */ }
      qzLoginHandle = null;
    }
  }

  /** 注册登录相关 IPC（需要主窗口句柄）：开放平台授权登录 + qz CLI 扫码登录 */
  function registerAuthIpc(getWindow) {
    ipcMain.handle('auth:start', () => guard(() => startLogin(getWindow)));
    ipcMain.handle('auth:cancel', () => { cancelLogin(); return true; });
    // 发起 qz CLI 扫码登录：事件经 qz:login-event 推给渲染层（qr / success / expired / error）
    ipcMain.handle('qz:login', () => {
      if (qzLoginHandle) return { ok: true, already: true };
      if (typeof cli.startQrLogin !== 'function') return { ok: false, error: '当前版本不支持自动登录 qz CLI' };
      const push = (payload) => {
        if (payload && payload.phase !== 'qr') qzLoginHandle = null;
        // 扫码成功：立刻重置 CLI 的进程内登录缓存，否则联系人仍按「未登录时的空 uid」过滤、
        // 默认助理也查不到，用户必须重启应用才能恢复
        if (payload && payload.phase === 'success' && typeof cli.resetAuthCache === 'function') {
          cli.resetAuthCache();
        }
        const win = getWindow && getWindow();
        if (win && !win.isDestroyed()) win.webContents.send('qz:login-event', payload);
      };
      qzLoginHandle = cli.startQrLogin({ onEvent: push });
      return { ok: true };
    });
    // qz CLI 登录态快查：渲染层点「图片占位」时据此决定是否拉起扫码登录
    ipcMain.handle('qz:status', () => guard(async () => {
      const av = await cli.isAvailable();
      return { ok: !!av.ok, reason: String(av.reason || ''), message: String(av.message || '') };
    }));
    ipcMain.handle('qz:login-cancel', () => {
      cancelQzLogin();
      // 取消后统一通知渲染层关闭浮层（不论调用方是「以后再说」还是外部 API）
      const win = getWindow && getWindow();
      if (win && !win.isDestroyed()) win.webContents.send('qz:login-event', { phase: 'cancelled' });
      return true;
    });
  }

  // ---------- 灵感笔记同步（需登录） ----------
  function requireAuth() {
    if (!api.isAuthed) {
      const err = new Error('未登录');
      err.code = 401;
      throw err;
    }
  }
  ipcMain.handle('sync:pull', () => guard(() => { requireAuth(); return sync.pullAll(); }));
  ipcMain.handle('sync:create', (_e, text, imageIds) => guard(() => { requireAuth(); return sync.createFromText(text, imageIds); }));
  ipcMain.handle('sync:update', (_e, id, text, imageIds) => guard(() => { requireAuth(); return sync.update(id, text, imageIds); }));
  ipcMain.handle('sync:delete', (_e, id) => guard(async () => {
    requireAuth();
    // 先删关联分享页（失败不阻塞笔记删除；服务端幂等，重复调用无副作用）
    try {
      const unpub = notesUnpublishOverride || unpublishNotePages;
      const r = await unpub({ ideaId: String(id) });
      if (!r || r.ok !== true) {
        console.warn('[notes] 删除笔记时清理分享页失败（不阻塞）: ' + ((r && r.error) || 'unknown'));
      }
    } catch (err) {
      console.warn('[notes] 删除笔记时清理分享页异常（不阻塞）: ' + ((err && err.message) || err));
    }
    return sync.remove(id);
  }));
  ipcMain.handle('sync:trash', () => guard(() => { requireAuth(); return sync.pullTrash(); }));
  ipcMain.handle('sync:restore', (_e, id) => guard(() => { requireAuth(); return sync.restore(id); }));
  ipcMain.handle('sync:cache', () => sync.loadCache());

  // 旧本地数据一次性导入（登录后可用）
  ipcMain.handle('sync:importLegacy', () => guard(async () => {
    requireAuth();
    if (!legacyFile || !fs.existsSync(legacyFile)) return { imported: 0, skipped: true };
    const raw = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    const memos = Array.isArray(raw) ? raw : [];
    let imported = 0;
    for (const m of memos) {
      if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
      await sync.createFromText(m.content);
      imported++;
    }
    if (imported > 0) {
      // 备份旧文件，避免重复导入
      fs.renameSync(legacyFile, legacyFile + '.imported-' + Date.now());
    }
    return { imported };
  }));
  ipcMain.handle('sync:hasLegacy', () => {
    if (!legacyFile || !fs.existsSync(legacyFile)) return false;
    try {
      const memos = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
      return Array.isArray(memos) && memos.length > 0;
    } catch (e) {
      return false;
    }
  });

  // ---------- 图片上传（申请凭证 → 客户端直传七牛 → 拿 image_id） ----------
  // 多选：返回文件绝对路径数组；用户取消返回空数组
  ipcMain.handle('dialog:openImages', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp'] }]
    });
    if (result.canceled || !Array.isArray(result.filePaths)) return [];
    return result.filePaths.slice(0, IMAGE_MAX_COUNT);
  });

  // 单张上传：校验 → 申请凭证 → 直传七牛 → 本地缓存原图（供本机展示）
  ipcMain.handle('media:upload', (_e, filePath) => guard(async () => {
    requireAuth();
    if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
      throw new Error('图片文件不存在或已被移动');
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('请选择图片文件');
    const { mime, ext } = validateImage(filePath, stat.size);

    // 1. 申请上传凭证（返回 image_id，是后续写入笔记的唯一凭据）
    const ticket = await api.requestUpload({ mime_type: mime, size: stat.size });
    if (!ticket || !ticket.upload_url || !ticket.token || !ticket.image_id) {
      throw new Error('获取图片上传凭证失败');
    }

    // 2. 直传七牛（不要传 key，也不要手动设置 Content-Type）
    const form = new FormData();
    form.append('token', ticket.token);
    form.append('file', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
    let res;
    try {
      res = await fetch(ticket.upload_url, { method: 'POST', body: form });
    } catch (err) {
      throw new Error('图片上传网络失败，请检查网络后重试');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data || data.image_id !== ticket.image_id) {
      throw new Error('图片上传失败' + (data && data.error ? ': ' + data.error : ''));
    }

    // 3. 本机留一份原图：平台不返回图片 URL，桌面端要靠这份副本展示
    let fileName = '';
    let url = '';
    try {
      fileName = mediaStore.save(ticket.image_id, filePath, ext);
      const saved = mediaStore.filePath(fileName);
      if (saved) url = pathToFileURL(saved).toString();
    } catch (err) {
      // 缓存失败不影响笔记写入（服务端已收到图片），只是本机看不到缩略图
      console.warn('[media] 本地缓存失败: ' + ((err && err.message) || err));
    }
    return { imageId: ticket.image_id, fileName, url };
  }));

  // 本地图片映射：image_id -> file:// 绝对地址（渲染层直接给 <img src>）
  // 平台不返回图片 URL，本机副本是唯一可展示来源；文件被清理时 img 会 onerror 降级为占位
  ipcMain.handle('media:index', () => {
    const map = mediaStore.map();
    const out = {};
    for (const id of Object.keys(map)) {
      const p = mediaStore.filePath(map[id]);
      if (p) out[id] = pathToFileURL(p).toString();
    }
    return out;
  });
  // 远端图片地址（image_id -> CDN URL）：本机无副本时的兜底展示
  ipcMain.handle('media:remote', () => remoteMediaStore.map());

  // ---------- 远端图片地址补齐（老数据/其他设备上传的图） ----------
  // 开放平台只给 image_id，没有访问 URL；内部接口（qz CLI `note get <id>`）返回真实 CDN 地址。
  // 只读查询，未登录/失败静默跳过（缺的图继续显示占位，不影响列表）。
  let backfillPromise = null;
  /**
   * 补齐远端图片地址，结果写 media-remote.json（幂等，重复调用只查缺的）。
   * @param {{limit?: number}} [opts] 单次最多处理多少条笔记（默认 20，防一次 500 条全查）
   * @returns {Promise<{ok: boolean, fetched: number, pending: number, error: string, map: object}>}
   */
  function backfillRemoteMedia(opts = {}) {
    if (backfillPromise) return backfillPromise;
    const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 20;
    backfillPromise = (async () => {
      const local = mediaStore.map();
      const remote = remoteMediaStore.map();
      const memos = sync.loadCache();
      const needUrl = (m) => Array.isArray(m.imageIds) && m.imageIds.some((id) => id && !local[id] && !remote[id]);
      const todo = memos.filter(needUrl);
      if (!todo.length) return { ok: true, fetched: 0, pending: 0, error: '', map: remote };
      if (typeof cli.noteImageUrls !== 'function') {
        return { ok: false, fetched: 0, pending: todo.length, error: 'qz CLI 不可用', map: remote };
      }
      let fetched = 0;
      let firstErr = '';
      let done = 0;
      for (const m of todo.slice(0, limit)) {
        done += 1;
        const urls = await cli.noteImageUrls(m.id);
        if (!urls) { if (!firstErr) firstErr = 'qz CLI 未登录或查询失败'; continue; }
        // 必须用完整 imageIds 配对（不是待补的子集）：否则第二次查询时数量恰好相等，
        // 会把「已补齐那张」的 URL 顺序错配给另一张（错位比缺图更糟）
        const paired = pairImageUrls(m.imageIds, urls);
        const missing = m.imageIds.filter((id) => id && !local[id] && !remote[id]);
        const byId = {};
        for (const id of Object.keys(paired.byId)) {
          if (missing.includes(id)) byId[id] = paired.byId[id];
        }
        const n = Object.keys(byId).length;
        if (n) { remoteMediaStore.merge(byId); fetched += n; }
        if (paired.leftovers.length) {
          console.warn('[media] 笔记 ' + m.id + ' 有 ' + paired.leftovers.length + ' 张图无法对应 image_id，已跳过（避免错位）');
        }
      }
      return {
        ok: fetched > 0,
        fetched,
        pending: Math.max(0, todo.length - done),
        error: fetched > 0 ? '' : firstErr,
        map: remoteMediaStore.map()
      };
    })().finally(() => { backfillPromise = null; });
    return backfillPromise;
  }
  ipcMain.handle('media:backfill', () => guard(() => backfillRemoteMedia()));


  // ---------- 其它 ----------
  ipcMain.handle('app:getDataPath', () => path.join(dataDir, 'idea-cache.json'));
  ipcMain.handle('app:openDataPath', () => shell.openPath(dataDir));

  // 顶部输入框草稿：未发送内容本地保留（重启回显 / 发送成功清除）
  // 草稿是尽力而为的辅助能力 —— 读写失败只记日志并返回 ok:false，绝不能打断输入或启动
  ipcMain.handle('draft:get', () => ({ text: draftStore.load() }));
  ipcMain.handle('draft:set', (_e, text) => {
    try {
      return { ok: true, saved: draftStore.save(typeof text === 'string' ? text : '') };
    } catch (err) {
      console.warn('[idea-note-local] 草稿保存失败: ' + ((err && err.message) || err));
      return { ok: false };
    }
  });
  ipcMain.handle('draft:clear', () => {
    try {
      draftStore.clear();
      return { ok: true };
    } catch (err) {
      console.warn('[idea-note-local] 草稿清理失败: ' + ((err && err.message) || err));
      return { ok: false };
    }
  });

  // 桌面小组件：把某条笔记推送到桌面小组件（写入 widget.json，原生宿主 App 监听后刷新 WidgetKit）
  ipcMain.handle('widget:push', (_e, memo) => {
    const widgetFile = path.join(dataDir, 'widget.json');
    const payload = {
      updatedAt: Date.now(),
      memo: {
        id: String((memo && memo.id) || ''),
        content: String((memo && memo.content) || ''),
        createdAt: String((memo && memo.createdAt) || ''),
        tags: Array.isArray(memo && memo.tags) ? memo.tags.map(String) : []
      }
    };
    fs.writeFileSync(widgetFile, JSON.stringify(payload, null, 2), 'utf-8');
    return { ok: true, path: widgetFile };
  });

  // ---------- @ 提及通知 / 转发到会话（本机 qz CLI；不可用/失败不阻塞发布） ----------
  /**
   * qz CLI 不可用时的统一话术：reason 供渲染层判断要不要直接拉起扫码登录，
   * error 是给用户看的文案（绝不出现命令行/原始报错）。
   */
  function qzUnavailable(av) {
    const reason = String((av && av.reason) || '');
    let error = 'qz CLI 不可用';
    if (reason === 'AUTH_FAILED' || /auth login|未登录|sessionExpired/i.test(String((av && av.message) || ''))) {
      error = 'Q助理未登录';
    } else if (reason === 'cli_not_found' || reason === 'CLI_NOT_FOUND') {
      error = '未找到 qz CLI';
    } else if (reason === 'CLI_UNAVAILABLE') {
      error = 'qz CLI 启动失败，请稍后重试';
    } else if (reason === 'CLI_TIMEOUT') {
      error = 'qz CLI 响应超时';
    }
    return { ok: false, reason, error };
  }

  // 联系人列表：@ 联想下拉的数据源（qz friend list）
  ipcMain.handle('mentions:contacts', () => guard(async () => {
    const av = await cli.isAvailable();
    if (!av.ok) {
      // 把失败原因写进主进程日志：用户只看到「暂无联系人」时，靠这行定位是没装/没登录/超时
      console.warn('[mentions] qz CLI 不可用: ' + (av.reason || '') + (av.message ? ' / ' + av.message : ''));
      return qzUnavailable(av);
    }
    const contacts = await cli.listContacts();
    if (!contacts.length) console.warn('[mentions] qz CLI 可用但联系人列表为空（检查 qz 登录态/网络）');
    return { ok: true, contacts };
  }));

  // 转发面板：可选会话列表（默认最近 10 条，query 非空时按会话名/成员昵称搜索）
  ipcMain.handle('mentions:conversations', (_e, query) => guard(async () => {
    const av = await cli.isAvailable();
    if (!av.ok) {
      console.warn('[share] qz CLI 不可用: ' + (av.reason || '') + (av.message ? ' / ' + av.message : ''));
      return qzUnavailable(av);
    }
    return cli.listRecentConversations({ query: String(query == null ? '' : query) });
  }));

  // 转发：把笔记全文发到用户手选的会话（文案=正文 + 「转发自 XXX 的灵感笔记，查看完整笔记：URL」）
  ipcMain.handle('mentions:share', (_e, text, ideaId, conversationId) => guard(async () => {
    const sender = (authStore.auth && authStore.auth.nickname) || '';
    const avatar = (authStore.auth && authStore.auth.avatar) || '';
    let pageUrl = '';
    try {
      const pub = notesPageOverride || publishNotePage;
      pageUrl = await pub({ text, author: sender, avatar, ideaId: String(ideaId || '') }) || '';
    } catch (err) {
      console.warn('[share] 生成分享页失败，本次转发不带链接: ' + ((err && err.message) || err));
    }
    return cli.shareToConversation(conversationId, text, sender, pageUrl);
  }));
  // 发布后通知 @ 的联系人：解析正文 @昵称 → 匹配联系人 → 逐人发私信
  // 通知内容附上网站分享页链接（先生成分享页；失败则降级为不带链接的普通通知）
  // 生成分享页时绑定笔记 id（ideaId）：删除笔记时按 ideaId 联动删除分享页
  // picks：用户在 @ 下拉里选中的「昵称小写 → uid」，同名不同账号时靠它判定发给谁
  ipcMain.handle('mentions:notify', (_e, text, ideaId, picks) => guard(async () => {
    const sender = (authStore.auth && authStore.auth.nickname) || '';
    const avatar = (authStore.auth && authStore.auth.avatar) || '';
    let pageUrl = '';
    try {
      // 测试可注入 notesPageOverride 拦截真实发布；默认走 qz/notes-page.js
      const pub = notesPageOverride || publishNotePage;
      pageUrl = await pub({ text, author: sender, avatar, ideaId: String(ideaId || '') }) || '';
    } catch (err) {
      console.warn('[mentions] 生成分享页失败，本次通知不带链接: ' + ((err && err.message) || err));
    }
    return cli.notifyMentions(text, sender, pageUrl, picks);
  }));

  // 后台保鲜：每 30 分钟检查，access_token 快过期或 refresh_token 需滚动时自动续期
  if (typeof api.startKeepAlive === 'function') api.startKeepAlive();
  // 启动即强制续期一次（用户 2026-12-24 要求「每次启动都自动续期，不要剩 7 天才续」）：
  // refresh_token 的 90 天窗口每次启动都重新起算；失败不影响使用，界面按缓存展示，绝不因此登出
  if (api.isAuthed && typeof api.ensureFresh === 'function') {
    api.ensureFresh({ force: true }).catch((err) => console.warn('[auth] 启动续期失败: ' + (err && err.message)));
  }

  return { authStore, api, sync, registerAuthIpc, cancelLogin, cancelQzLogin, backfillRemoteMedia };
}

module.exports = { initApp };
