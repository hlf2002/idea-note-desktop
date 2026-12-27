/**
 * preload.js —— 通过 contextBridge 安全暴露能力给渲染进程
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ideaNote', {
  // 登录态
  auth: {
    get: () => ipcRenderer.invoke('auth:get'),
    logout: () => ipcRenderer.invoke('auth:logout'),
    // 打开授权窗口并开始轮询（结果由主进程通过 onEvent 推送）
    start: () => ipcRenderer.invoke('auth:start'),
    cancel: () => ipcRenderer.invoke('auth:cancel'),
    probe: () => ipcRenderer.invoke('auth:probe'),
    // 登录态快照（不触发网络）：{ authed, expired }
    state: () => ipcRenderer.invoke('auth:state'),
    // 旧版内部接口登录态无法迁移时的提示（只返回一次 true）
    legacyNotice: () => ipcRenderer.invoke('auth:legacyNotice'),
    // 订阅登录事件：{ type: 'success'|'error'|'expired', message? }
    onEvent: (cb) => {
      ipcRenderer.on('auth:event', (_e, payload) => cb(payload));
    }
  },
  // 灵感笔记同步
  sync: {
    pull: () => ipcRenderer.invoke('sync:pull'),
    create: (text, imageIds) => ipcRenderer.invoke('sync:create', text, imageIds),
    update: (id, text, imageIds) => ipcRenderer.invoke('sync:update', id, text, imageIds),
    remove: (id) => ipcRenderer.invoke('sync:delete', id),
    trash: () => ipcRenderer.invoke('sync:trash'),
    restore: (id) => ipcRenderer.invoke('sync:restore', id),
    cache: () => ipcRenderer.invoke('sync:cache'),
    importLegacy: () => ipcRenderer.invoke('sync:importLegacy'),
    hasLegacy: () => ipcRenderer.invoke('sync:hasLegacy')
  },
  // 图片：选图 → 上传 → 本地映射（平台只给 image_id，本机展示靠本地缓存）
  media: {
    choose: () => ipcRenderer.invoke('dialog:openImages'),
    upload: (filePath) => ipcRenderer.invoke('media:upload', filePath),
    index: () => ipcRenderer.invoke('media:index'),
    // 远端地址兜底（老数据/其他设备上传的图）：image_id -> CDN URL，以及按需补齐
    remote: () => ipcRenderer.invoke('media:remote'),
    backfill: () => ipcRenderer.invoke('media:backfill')
  },
  // qz CLI 扫码登录（@ 提及依赖本机 qz 登录态；未登录时应用直接发起扫码）
  qzLogin: {
    start: () => ipcRenderer.invoke('qz:login'),
    cancel: () => ipcRenderer.invoke('qz:login-cancel'),
    // qz CLI 登录态快查：{ ok, reason, message }（点图片占位时判断要不要拉起扫码）
    status: () => ipcRenderer.invoke('qz:status'),
    // 订阅登录事件：{ phase: 'qr'|'success'|'expired'|'error', text?, message? }
    onEvent: (cb) => {
      ipcRenderer.on('qz:login-event', (_e, payload) => cb(payload));
    }
  },
  // 桌面小组件：推送某条笔记内容到桌面小组件
  widget: {
    push: (memo) => ipcRenderer.invoke('widget:push', memo)
  },
  // @ 提及通知：本机 qz CLI 联系人 + 发布后通知
  mentions: {
    contacts: () => ipcRenderer.invoke('mentions:contacts'),
    notify: (text, ideaId, picks) => ipcRenderer.invoke('mentions:notify', text, ideaId, picks),
    // 转发到 Q助理会话：最近会话列表（query 非空 = 搜索）+ 把笔记全文发到所选会话
    conversations: (query) => ipcRenderer.invoke('mentions:conversations', query),
    share: (text, ideaId, conversationId) => ipcRenderer.invoke('mentions:share', text, ideaId, conversationId)
  },
  // 应用
  app: {
    getDataPath: () => ipcRenderer.invoke('app:getDataPath'),
    openDataPath: () => ipcRenderer.invoke('app:openDataPath'),
    // 全局快捷键/托盘唤起时，聚焦输入框
    onFocusInput: (cb) => {
      ipcRenderer.on('app:focus-input', () => cb());
    }
  },
  // 顶部输入框草稿：未发送内容本地保留，重启回显；发送成功/手动清空后清除
  draft: {
    get: () => ipcRenderer.invoke('draft:get'),
    set: (text) => ipcRenderer.invoke('draft:set', text),
    clear: () => ipcRenderer.invoke('draft:clear')
  },
  // 自动化升级
  updater: {
    getInfo: () => ipcRenderer.invoke('updater:getInfo'),
    check: () => ipcRenderer.invoke('updater:check'),
    download: () => ipcRenderer.invoke('updater:download'),
    install: () => ipcRenderer.invoke('updater:install'),
    // 订阅升级事件：{ event, ...payload }，event ∈ checking/available/not-available/downloading/downloaded/error
    onStatus: (cb) => {
      ipcRenderer.on('updater:event', (_e, payload) => cb(payload));
    }
  },
  // 无边框窗口：右上角自绘三按钮（Windows/Linux）
  windowControls: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
    // 最大化/还原状态（用于切换按钮图标）
    onMaximized: (cb) => {
      ipcRenderer.on('window:maximized', (_e, maximized) => cb(Boolean(maximized)));
    },
    // 边缘拖拽缩放：渲染层热区按下 → 主进程按屏幕坐标换算 bounds
    resizeStart: (edge, x, y) => ipcRenderer.send('window:resize-start', { edge, x, y }),
    resizeMove: (x, y) => ipcRenderer.send('window:resize-move', { x, y }),
    resizeEnd: () => ipcRenderer.send('window:resize-end'),
    // macOS：隐藏/恢复原生交通灯（DOM 蒙层盖不住原生绘制，大图浮层期间要藏起来）
    setButtonsVisible: (visible) => ipcRenderer.send('window:buttons-visible', visible !== false)
  },
  // 渲染层据此决定是否显示自绘三按钮（macOS 走原生交通灯）
  // IDEA_NOTE_FORCE_WIN_CONTROLS=1 可在 macOS 上预览/冒烟测试这套按钮
  platform: process.env.IDEA_NOTE_FORCE_WIN_CONTROLS === '1' ? 'win32' : process.platform
});
