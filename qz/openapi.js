/**
 * qz/openapi.js —— Q助理【开放平台】客户端
 *
 * 与旧 qz/api.js 的区别：
 *   旧：内部接口（/user/qr_login_create + /h5/jump 换 Vue token）—— 已废弃
 *   新：开放平台 OAuth（app_key 扫码授权 → 用户 access_token）+ 签名请求头
 *
 * 架构（AppSecret 只在服务端）：
 *   客户端 --(start/poll/refresh)--> https://ideanote.7373.com.cn/oauth/*  --(签名+AppSecret)--> open.qzhuli.com
 *   业务接口直连 open.qzhuli.com，带 X-QZ-* 签名头 + Authorization: Bearer <access_token>
 *   （业务签名只用 HmacSHA256(app_key/timestamp/nonce/access_token)，不需要 AppSecret）
 *
 * 登录态永续策略：
 *   access_token 2 小时有效；refresh_token 90 天且每次刷新轮换。
 *   只要应用在 90 天内运行过一次，refresh 就会把两个窗口一起续期 → 用户无需再扫码。
 *   刷新成功必须立即持久化（onTokens），否则轮换后的旧 refresh_token 失效会导致掉登录。
 *
 * 设计：可注入 fetch / relayUrl / baseUrl，便于单元测试。
 */
'use strict';

/** 业务 API 基址（实际请求经中转服务转发，此常量仅用于日志/诊断） */
const OPEN_BASE_URL = 'https://open.qzhuli.com';
/** 中转服务基址（AppSecret 只在服务端） */
const RELAY_BASE_URL = 'https://ideanote.7373.com.cn';
/** 刷新提前量：access_token 剩余不足 5 分钟就换新 */
const REFRESH_AHEAD_MS = 5 * 60 * 1000;
/** refresh_token 剩余不足 7 天时也强制刷新（滚动续期） */
const REFRESH_ROTATE_AHEAD_MS = 7 * 24 * 3600 * 1000;
/** refresh_token 兜底 TTL：平台实测不返回 refresh_expires_in，缺省按 90 天滚动，否则 90 天整点必掉登录 */
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
/** 单请求超时 */
const REQUEST_TIMEOUT_MS = 20000;
/**
 * refresh 单独用更长的超时：刷新是「一击定生死」的操作 —— 请求发出但响应没收到时，
 * 平台侧很可能已经完成轮换，客户端手里的 refresh_token 即刻作废（下次再用 = 重放）。
 * 宁可多等 10 秒，也尽量把结果拿到。
 */
const REFRESH_TIMEOUT_MS = 30000;
/** refresh 超时后的静默期：期间不再发刷新请求（避免「发了没收到」反复发生） */
const REFRESH_TIMEOUT_COOLDOWN_MS = 30 * 1000;

class QzApiError extends Error {
  constructor(message, code, payload) {
    super(message);
    this.name = 'QzApiError';
    this.code = code;
    this.payload = payload;
  }
}

function nowMs() {
  return Date.now();
}

class QzOpenApi {
  /**
   * @param {object} opts
   * @param {string} [opts.baseUrl] 开放平台基址
   * @param {string} [opts.relayUrl] 中转服务基址
   * @param {string} [opts.appKey] 开放平台 AppKey（请求头用）
   * @param {string} [opts.clientPin] 中转服务共享密钥
   * @param {Function} [opts.fetchImpl]
   * @param {Function} [opts.onTokens] token 变化回调（必须落盘，返回 Promise 亦可）
   */
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl || OPEN_BASE_URL).replace(/\/+$/, '');
    this.relayUrl = (opts.relayUrl || RELAY_BASE_URL).replace(/\/+$/, '');
    this.appKey = opts.appKey || '';
    this.clientPin = opts.clientPin || '';
    this.fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    this.onTokens = opts.onTokens || null;
    // 跨实例同步：多入口（flomo-local / idea-note-local / 灵感笔记）可能各起一个进程，
    // 共用同一 refresh_token。别的实例轮换后，自己手里的旧 token 再刷新会被平台判「重放」
    // 并作废整个 token 族 —— 所以刷新前必须先读盘采纳最新一份。
    this.reloadAuth = opts.reloadAuth || null;
    // 凭证被平台明确判死后的隔离标志：置位后不再发任何 refresh 请求（防重试风暴），
    // 直到用户重新授权（setAuth）才复位。
    this._deadAuth = false;
    this._refreshTimeoutUntil = 0;
    this.auth = null;
  }

  /** 设置登录态；会补齐 expires_at（毫秒）。重新授权成功必须能解除「凭证已失效」隔离。 */
  setAuth(auth) {
    this._deadAuth = false;
    this._refreshTimeoutUntil = 0;
    if (!auth || !auth.access_token) {
      this.auth = null;
      return;
    }
    this.auth = {
      q_uid: auth.q_uid || '',
      nickname: auth.nickname || '',
      avatar: auth.avatar || '',
      access_token: auth.access_token,
      refresh_token: auth.refresh_token || '',
      expires_at: Number(auth.expires_at) || nowMs() + 2 * 3600 * 1000,
      refresh_expires_at: Number(auth.refresh_expires_at) || 0,
      authorized_at: Number(auth.authorized_at) || nowMs()
    };
  }

  get isAuthed() {
    return !!(this.auth && this.auth.access_token);
  }

  /** 凭证已被平台明确判死（需用户重新授权才能恢复）；此状态下不得再发 refresh 请求 */
  get authExpired() {
    return !!this._deadAuth;
  }

  /** 构造「凭证已失效」错误（统一话术，渲染层据此提示重新授权） */
  _expiredError() {
    const err = new QzApiError('登录凭证已失效，需要重新扫码授权', 401);
    err.authExpired = true;
    return err;
  }

  /** 公开的登录态快照（不含 token） */
  profile() {
    if (!this.auth) return null;
    return {
      q_uid: this.auth.q_uid,
      nickname: this.auth.nickname,
      avatar: this.auth.avatar,
      expires_at: this.auth.expires_at,
      refresh_expires_at: this.auth.refresh_expires_at
    };
  }

  // ---------- 登录流程（经中转服务） ----------
  /**
   * 开始授权：从中转服务拿 state 与授权地址。
   * @returns {Promise<{state:string, authorizeUrl:string}>}
   */
  async startLogin() {
    const data = await this._relay('GET', '/oauth/start');
    if (!data || !data.state || !data.authorizeUrl) {
      throw new QzApiError('授权服务返回异常', -1, data);
    }
    return data;
  }

  /**
   * 轮询授权结果。
   * @returns {Promise<{status:'pending'|'ok'|'error'|'expired', error?:string}>}
   */
  async pollLogin(state) {
    if (!state) throw new QzApiError('缺少 state', -1);
    const data = await this._relay('GET', '/oauth/poll?state=' + encodeURIComponent(state));
    return data || { status: 'expired' };
  }

  /** 把中转服务返回的登录结果转成本地登录态并落盘 */
  async acceptLoginResult(result) {
    if (!result || result.status !== 'ok' || !result.access_token) {
      throw new QzApiError('授权结果无效', -1, result);
    }
    const auth = {
      q_uid: result.q_uid || '',
      nickname: result.nickname || '',
      avatar: result.avatar || '',
      access_token: result.access_token,
      refresh_token: result.refresh_token || '',
      expires_at: nowMs() + (Number(result.expires_in) || 7200) * 1000,
      refresh_expires_at: result.refresh_expires_in
        ? nowMs() + Number(result.refresh_expires_in) * 1000
        : nowMs() + REFRESH_TOKEN_TTL_MS,
      authorized_at: nowMs()
    };
    this.setAuth(auth);
    if (this.onTokens) await this.onTokens(this.auth);
    return this.auth;
  }

  // ---------- token 续期 ----------
  /**
   * 用 refresh_token 换新 token（经中转服务，AppSecret 不出服务器）。
   * 只有中转服务明确返回 401 + invalid 才判定登录失效；网络/5xx 一律按瞬时故障抛错，不踢登录。
   */
  async refresh() {
    if (!this.isAuthed) throw new QzApiError('未登录', 401);
    // 已被判定失效：直接返回同一结论，不再打平台接口（否则每次业务请求都重试一遍，
    // 日志里会出现成串 4000，还可能触发平台风控）
    if (this._deadAuth) throw this._expiredError();
    // 上次刷新超时（请求可能已到平台）：静默期内不再发请求，避免连续「发出未收到」
    if (this._refreshTimeoutUntil && nowMs() < this._refreshTimeoutUntil) {
      throw new QzApiError('登录凭证刷新超时，正在自动重试', -1);
    }
    if (!this.auth.refresh_token) {
      this._deadAuth = true;
      throw this._expiredError();
    }
    // 并发互斥：多个调用者共享同一个在途刷新（keepAlive 与业务 ensureFresh 可能同时触发，
    // 平台对轮换前的旧 refresh_token 二次使用会报「重放」，第二个请求必失败）
    if (!this._refreshPromise) {
      this._refreshPromise = this._doRefresh().finally(() => { this._refreshPromise = null; });
    }
    return this._refreshPromise;
  }

  /**
   * 刷新前采纳磁盘上的最新登录态：另一个实例（不同数据目录入口）可能刚轮换过 token，
   * 继续用内存里的旧 refresh_token 会被平台判「重放」并作废整族 token。
   * 只采纳「refresh_token 不同且更新」的那一份，避免把过期/损坏数据盖到内存。
   */
  _adoptDiskAuth() {
    if (typeof this.reloadAuth !== 'function') return;
    let disk = null;
    try { disk = this.reloadAuth(); } catch (e) { return; }
    if (!disk || !disk.access_token || !disk.refresh_token) return;
    if (disk.refresh_token === this.auth.refresh_token) return;
    const diskExpiry = Number(disk.expires_at) || 0;
    const mineExpiry = Number(this.auth.expires_at) || 0;
    if (diskExpiry > mineExpiry || diskExpiry === 0) {
      console.log('[auth] 采纳磁盘上更新的登录态（其它实例已轮换 token）');
      this.setAuth(disk);
    }
  }

  /** 实际执行 refresh 请求（由 refresh() 互斥保护，不单独调用） */
  async _doRefresh() {
    this._adoptDiskAuth();
    let res;
    try {
      res = await this._rawRelay('POST', '/oauth/refresh', { refresh_token: this.auth.refresh_token }, REFRESH_TIMEOUT_MS);
    } catch (err) {
      if (err && err.timeout) {
        // 请求可能已到平台并完成轮换：记下静默期，等下次（30 秒后）再试；
        // 这期间业务请求按「稍后自动重试」处理，不当成登录失效
        this._refreshTimeoutUntil = nowMs() + REFRESH_TIMEOUT_COOLDOWN_MS;
      }
      throw err;
    }
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      json = null;
    }
    if (res.status === 200 && json && json.code === 0 && json.data && json.data.access_token) {
      const d = json.data;
      this.auth = {
        ...this.auth,
        q_uid: d.q_uid || this.auth.q_uid,
        access_token: d.access_token,
        refresh_token: d.refresh_token || this.auth.refresh_token,
        expires_at: nowMs() + (Number(d.expires_in) || 7200) * 1000,
        refresh_expires_at: d.refresh_expires_in
          ? nowMs() + Number(d.refresh_expires_in) * 1000
          : nowMs() + REFRESH_TOKEN_TTL_MS
      };
      if (this.onTokens) await this.onTokens(this.auth);
      return this.auth;
    }
    if (res.status === 401 && json && json.invalid) {
      // 平台明确判死（含 HTTP 200 + code=4000「refresh_token 已失效/重放」）：
      // 置隔离标志，之后不再重试；界面保持可用，只提示重新授权
      this._deadAuth = true;
      throw this._expiredError();
    }
    throw new QzApiError(
      '刷新登录凭证失败(HTTP ' + res.status + ')' + (json && json.message ? ': ' + json.message : ''),
      res.status >= 500 ? -3 : -1,
      json
    );
  }

  /**
   * 保证 access_token 新鲜：
   *  - 默认：access 剩余不足 5 分钟 → 刷新；refresh_token 剩余不足 7 天 → 主动滚动续期
   *  - opts.force：无条件刷新一次（启动时用，用户 2026-12-24 要求「每次启动都续期」）。
   *    好处是 refresh_token 的 90 天窗口每次启动都重新起算，只要开过应用就不会到期。
   */
  async ensureFresh(opts = {}) {
    if (!this.isAuthed) throw new QzApiError('未登录', 401);
    if (this._deadAuth) throw this._expiredError();
    if (opts && opts.force) return this.refresh();
    const a = this.auth;
    const accessFresh = a.expires_at - nowMs() > REFRESH_AHEAD_MS;
    const refreshFresh = !a.refresh_expires_at || a.refresh_expires_at - nowMs() > REFRESH_ROTATE_AHEAD_MS;
    if (accessFresh && refreshFresh) return a;
    return this.refresh();
  }

  /** 后台保鲜：运行期间每 intervalMs 检查一次（只做本地判断，需要时才发请求） */
  startKeepAlive(intervalMs = 30 * 60 * 1000) {
    this.stopKeepAlive();
    this._keepAliveTimer = setInterval(() => {
      if (!this.isAuthed) return;
      this.ensureFresh().catch(() => { /* 单次失败不致命，下个周期再试 */ });
    }, intervalMs);
    if (this._keepAliveTimer.unref) this._keepAliveTimer.unref();
  }

  stopKeepAlive() {
    if (this._keepAliveTimer) {
      clearInterval(this._keepAliveTimer);
      this._keepAliveTimer = null;
    }
  }

  /**
   * 鉴权探测：判断持久化登录态是否还能用（不改变登录态）。
   * 拿不到网络结果时返回 network，调用方不得据此登出。
   */
  async probeAuth() {
    if (!this.isAuthed) return { ok: false, reason: 'no_auth' };
    try {
      await this.refresh();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        reason: err && err.authExpired ? 'token_invalid' : 'network',
        code: err && err.code
      };
    }
  }

  // ---------- 中转服务请求 ----------
  _relayHeaders(json) {
    const h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (this.clientPin) h['x-ideanote-pin'] = this.clientPin;
    return h;
  }

  async _rawRelay(method, path, body, timeoutMs) {
    const url = this.relayUrl + path;
    const init = { method, headers: this._relayHeaders(body !== undefined) };
    if (body !== undefined) init.body = JSON.stringify(body);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(timeoutMs) > 0 ? Number(timeoutMs) : REQUEST_TIMEOUT_MS);
    init.signal = ctrl.signal;
    try {
      return await this.fetchImpl(url, init);
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || err.code === 20);
      const e = new QzApiError(
        aborted ? '登录服务响应超时，请检查网络后重试' : '无法连接登录服务: ' + ((err && err.message) || err),
        -1
      );
      // 标记「超时」：refresh 侧据此进入静默期（见 REFRESH_TIMEOUT_COOLDOWN_MS）
      if (aborted) e.timeout = true;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async _relay(method, path, body) {
    const res = await this._rawRelay(method, path, body);
    let json = null;
    try {
      json = await res.json();
    } catch (err) {
      throw new QzApiError('登录服务响应异常(HTTP ' + res.status + ')', res.status);
    }
    if (res.status !== 200 || !json || json.code !== 0) {
      throw new QzApiError(
        (json && json.message) || '登录服务错误(HTTP ' + res.status + ')',
        res.status,
        json
      );
    }
    return json.data;
  }

  // ---------- 开放平台业务接口（经中转服务代签名） ----------
  /**
   * 调用开放平台业务接口。
   * 所有请求都经中转服务签名转发：开放平台的业务接口同样用 AppSecret 做 HMAC，
   * 客户端拿不到 AppSecret，因此不能直连 open.qzhuli.com。
   */
  async _open(method, apiPath, { query, body } = {}) {
    if (!this.isAuthed) throw new QzApiError('未登录', 401);
    await this.ensureFresh();

    const res = await this._rawRelay('POST', '/api/open', {
      method,
      path: apiPath,
      query: query || undefined,
      body: body === undefined ? undefined : body,
      access_token: this.auth.access_token
    });

    let json = null;
    try {
      json = await res.json();
    } catch (err) {
      throw new QzApiError('响应解析失败(HTTP ' + res.status + ')', res.status);
    }

    if (res.status === 403) {
      throw new QzApiError('登录服务拒绝访问（客户端密钥不匹配）', -1, json);
    }
    if (res.status >= 500) {
      // 网关/上游瞬时故障：绝不能当成登录失效
      throw new QzApiError('服务暂时不可用(HTTP ' + res.status + ')', -3, json);
    }
    if (json && json.code === 40003) {
      // access_token 失效：交给 _authRetryOnce 用 refresh_token 自愈重试；
      // 只有 refresh 本身被明确判死才真正登出（避免误踢登录）
      throw new QzApiError('登录凭证已过期', 401, json);
    }
    if (json && json.code !== undefined && json.code !== 200) {
      throw new QzApiError(json.msg || '业务错误 ' + json.code, json.code, json);
    }
    if (res.status !== 200) {
      throw new QzApiError('请求失败(HTTP ' + res.status + ')', res.status, json);
    }
    return json ? json.data : null;
  }

  /** 401 自愈：refresh 后重试一次；凭证明确失效则直接抛 */
  async _authRetryOnce(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof QzApiError && err.code === 401 && !err.authExpired) {
        await this.refresh();
        return fn();
      }
      throw err;
    }
  }

  /** 笔记列表（按更新时间倒序） */
  async listNotes({ page = 1, pageSize = 20 } = {}) {
    return this._authRetryOnce(() => this._open('GET', '/open/idea_note/list', {
      query: { page, page_size: pageSize }
    }));
  }

  /** 笔记详情 */
  async getNote(id) {
    return this._authRetryOnce(() => this._open('GET', '/open/idea_note/detail', { query: { id } }));
  }

  /**
   * 笔记正文序列化。
   * 重要：开放平台文档示例给的是嵌套对象，但实测必须传 **JSON 字符串**，
   * 传对象会返回 40002「签名参数无效」（平台把 content_json 当字符串参与签名）。
   */
  _serializeContent(contentJson) {
    if (typeof contentJson === 'string') return contentJson;
    if (!contentJson || typeof contentJson !== 'object') {
      throw new QzApiError('笔记正文格式错误', -1);
    }
    return JSON.stringify(contentJson);
  }

  /** 新建笔记：content_json 必传（对象或字符串），images 为已上传完成的 image_id 数组 */
  async createNote({ content_json, images, record_time }) {
    const body = { content_json: this._serializeContent(content_json) };
    if (Array.isArray(images) && images.length) body.images = images;
    if (record_time) body.record_time = Math.floor(Number(record_time));
    return this._authRetryOnce(() => this._open('POST', '/open/idea_note/create', { body }));
  }

  /** 修改笔记：必须传 id 与完整 content_json；images 不传等于清空 */
  async updateNote({ id, content_json, images }) {
    if (id === undefined || id === null || id === '') throw new QzApiError('修改笔记缺少 id', -1);
    return this._authRetryOnce(() => this._open('POST', '/open/idea_note/update', {
      body: {
        id,
        content_json: this._serializeContent(content_json),
        images: Array.isArray(images) ? images : []
      }
    }));
  }

  /** 删除笔记（软删除） */
  async deleteNote(id) {
    return this._authRetryOnce(() => this._open('POST', '/open/idea_note/delete', { body: { id } }));
  }

  /** 申请图片上传凭证（七牛直传用） */
  async requestUpload({ mime_type, size }) {
    return this._authRetryOnce(() => this._open('POST', '/open/media/upload', {
      body: { mime_type, size }
    }));
  }
}

module.exports = { QzOpenApi, QzApiError, OPEN_BASE_URL, RELAY_BASE_URL, REFRESH_AHEAD_MS };
