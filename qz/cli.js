/**
 * qz/cli.js —— 本机 qz CLI 封装（@ 提及通知用）
 *
 * 思路：灵感笔记开放平台没有「给联系人发消息」的接口，而 qz CLI
 * （内部网关 client.qzhuli.com 的登录态，~/.qzhuli-cli/）可以发私信，因此 @ 提及通知
 * 通过 spawn qz CLI 完成：friend list 拿联系人 → conversation search 找会话
 * → message send 发私信。
 *
 * @ 通知规则（用户拍板，通用产品全量生效）：
 *  - 消息必须发在「我 + 我的默认助理 + 对方 + 对方的默认助理」的双人会话中：
 *    owner 侧 agent.id === 我的默认助理 agent.id（user search 自己的 uid 返回 agent），
 *    且对方侧 agent.id === 对方的默认助理 agent.id（user search 对方 uid 返回 agent）；
 *    只有双方默认助理都在的双人会话才发，群聊/数字员工会话一律不选。
 *  - 没有这样的会话时自动创建：conversation create <对方uid> --agent-id <对方agent.id>
 *    （create 的 agent-id 是 friend_agent_id，即对方的默认助理；owner 侧默认就是自己的默认助理）。
 *  - 始终以本人名义发出（--role 1）。
 *  - 所有用户安装产品都捆绑 qzhuliCLI；用户已装 qz CLI 时优先用用户自己的（探测顺序：
 *    固定路径 / PATH / 应用捆绑目录）。
 *
 * 对外暴露：
 *  - isAvailable()            qz CLI 是否存在且已登录
 *  - listContacts()           联系人列表 [{uid, nickname, remark, avatar}]
 *  - notifyMentions(text, senderName)  解析 @昵称 → 逐人发私信，返回结果数组
 *  - 纯函数 extractMentions / resolveMentions / pickConversation / makeNotifyText（单测用）
 */
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

/** macOS/Linux GUI 应用启动 PATH 不含 /opt/homebrew/bin，必须按固定路径探测 */
const POSIX_CANDIDATE_BINS = ['/opt/homebrew/bin/qz', '/usr/local/bin/qz', '/usr/bin/qz'];
/**
 * Windows 固定路径：只认可直接 spawn 的 .exe。
 * npm 全局安装生成的是 qz.cmd / qz.ps1（批处理与脚本），spawn 不能直调，
 * 走 cmd.exe /c 又会让「想法全文」进 shell（& | % 都是注入面）——所以一律不用。
 */
const WIN_QZ_EXE_NAMES = ['qz.exe'];
/** 子进程 PATH 补充（防止 qz 依赖的同名命令找不到） */
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin'];
/** qz CLI 缓存库（SQLite，macOS 自带 sqlite3 直读；Windows 无 sqlite3 → 降级为不排序） */
const SQLITE3_BIN = '/usr/bin/sqlite3';
/** 缓存同步新鲜度：12 小时内同步过就不再 cache sync（避免每次 @ 都等几秒） */
const SYNC_FRESH_MS = 12 * 3600 * 1000;
/** 转发面板：默认展示最近多少个会话（用户要求 10 条）/ 单次最多返回多少条 */
const SHARE_CONV_LIMIT = 10;
const SHARE_CONV_MAX = 30;
/** 会话候选池内存缓存：面板内搜索时不必反复读 90MB 的缓存库 */
const CONV_POOL_TTL_MS = 60 * 1000;
/** 没有 sqlite3 的平台（Windows）：`conversation list` 取多少个会话当候选池 */
const CONV_CLI_POOL = 30;
/** 候选池为空时补名字的并发度（每次 profile 都是一次 CLI spawn） */
const CONV_PROFILE_CONCURRENCY = 6;
/**
 * 扫码登录「多久没出二维码就判该候选不可用」。
 * Windows 下捆绑版要走 ELECTRON_RUN_AS_NODE 冷启动 Electron + 读 asar 里的 CLI，
 * 实测比 macOS 慢得多（杀毒软件/机械盘再叠加），3 秒会误杀可用候选。
 */
const QR_PROBE_MS_POSIX = 3000;
const QR_PROBE_MS_WIN = 12000;


/** 应用捆绑 qzhuliCLI 的入口（electron-builder 把 dependencies 打进 asar，此处探测 dist/cmd.js） */
function bundledCliEntry(appPath) {
  if (!appPath) return '';
  const p = path.join(appPath, 'node_modules', '@qzhuli', 'qzhuli-cli', 'dist', 'cmd.js');
  return fs.existsSync(p) ? p : '';
}

class QzCli {
  /**
   * @param {object} opts
   * @param {string} [opts.binPath] qz 可执行文件绝对路径（测试/特殊安装场景）
   * @param {string} [opts.cwd] 子进程工作目录（默认主目录，确保读生产 ~/.qzhuli-cli/）
   * @param {number} [opts.timeoutMs] 单条命令超时
   * @param {string} [opts.appPath] 应用根目录（Electron app.getAppPath()），用于探测捆绑 qzhuliCLI
   */
  constructor(opts = {}) {
    this.binPath = opts.binPath || '';
    this.cwd = opts.cwd || os.homedir();
    this.timeoutMs = opts.timeoutMs || 15000;
    this.appPath = opts.appPath || '';
    /** 平台可注入（单测用）：Windows 与 POSIX 的候选探测规则不同 */
    this.platform = opts.platform || process.platform;
    /** 诊断日志文件（Windows 安装版没有终端，console.warn 用户看不到） */
    this.logFile = opts.logFile || '';
    /** 扫码登录出码等待时间（可注入，单测用） */
    this.qrProbeMs = Number(opts.qrProbeMs) > 0
      ? Number(opts.qrProbeMs)
      : (this.platform === 'win32' ? QR_PROBE_MS_WIN : QR_PROBE_MS_POSIX);
  }

  /** 设置诊断日志文件（主进程按 userData 传入；每次写前做体积上限保护） */
  setLogFile(file) {
    this.logFile = String(file || '');
    // 立刻写一行：否则「正常路径不写日志」时文件永远不存在，用户按指示找不到、没法回传。
    if (this.logFile) {
      let brief = 'probe-error';
      try {
        const c = this.resolveCandidates();
        brief = c.length ? c.map((x) => (x.bundled ? 'bundled' : path.basename(x.bin))).join(',') : 'none';
      } catch (e) { /* 探针失败不影响主流程 */ }
      this._log('诊断日志启用 platform=' + this.platform + ' 候选=' + brief + ' appPath=' + (this.appPath || '-'));
    }
    return this;
  }

  /** 命令标签：只取前两个参数（命令 + 子命令），绝不记录参数值（可能含笔记正文/@昵称） */
  _cmdLabel(args) {
    const a = Array.isArray(args) ? args : [];
    return a.slice(0, 2).map((x) => String(x)).join(' ');
  }

  /** 写诊断日志：始终 console.warn，能写文件时一并落盘（失败静默，绝不影响主流程） */
  _log(msg) {
    const line = '[qz-cli] ' + msg;
    try { console.warn(line); } catch (e) { /* noop */ }
    if (!this.logFile) return;
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 256 * 1024) {
        fs.renameSync(this.logFile, this.logFile + '.1');
      }
      fs.appendFileSync(this.logFile, new Date().toISOString() + ' ' + line + '\n', 'utf-8');
    } catch (e) { /* noop */ }
  }

  /**
   * 候选 qz CLI（按优先级）。
   *
   * POSIX（mac/linux）：用户已装（固定路径 > PATH）→ 应用捆绑（asar 内 dist/cmd.js）。
   * 保留「用户已装优先」（版本可能更新），但它依赖系统 node 的 ABI：打包版从 Finder 启动时
   * PATH 里只有 /opt/homebrew 的 node（ABI 137），而 qz 的 better_sqlite3.node 可能按别的
   * node 编译（ABI 147）→ 子进程一跑就 NODE_MODULE_VERSION 崩溃。所以 run() 会按顺序降级到
   * 下一个候选：捆绑版走 ELECTRON_RUN_AS_NODE，ABI 与 Electron 一致，不依赖系统 node。
   *
   * Windows：**捆绑版优先**。用户 npm 全局装的 qz 是 qz.cmd 批处理（spawn 不能直调，
   * 经 cmd.exe /c 会把想法全文交给 shell 解析），且其 better_sqlite3.node 按系统 node 编译，
   * 与 Electron ABI 不匹配；捆绑版（ELECTRON_RUN_AS_NODE）实测可运行、读同一份
   * ~/.qzhuli-cli 登录态。不带扩展名的 `qz`（npm 生成的 POSIX 脚本）在 Windows 上永远不可执行。
   * @returns {{bin: string, bundled: boolean}[]}
   */
  resolveCandidates() {
    const out = [];
    const push = (bin, bundled) => {
      if (!bin) return;
      if (out.some((c) => c.bin === bin)) return;
      out.push({ bin, bundled });
    };
    const bundled = bundledCliEntry(this.appPath);
    if (this.platform === 'win32') {
      push(bundled, true);
      if (this.binPath && fs.existsSync(this.binPath)) push(this.binPath, false);
      const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
      for (const dir of pathDirs) {
        for (const name of WIN_QZ_EXE_NAMES) {
          const p = path.join(dir, name);
          if (fs.existsSync(p)) push(p, false);
        }
      }
      return out;
    }
    if (this.binPath && fs.existsSync(this.binPath)) push(this.binPath, false);
    for (const p of POSIX_CANDIDATE_BINS) {
      try {
        fs.accessSync(p, fs.constants.X_OK);
        push(p, false);
      } catch (e) { /* continue */ }
    }
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      const p = path.join(dir, 'qz');
      if (fs.existsSync(p)) {
        try {
          fs.accessSync(p, fs.constants.X_OK);
          push(p, false);
        } catch (e) { /* continue */ }
      }
    }
    push(bundled, true);
    return out;
  }

  /**
   * 首选 qz CLI（顺序与 resolveCandidates 一致：mac/linux 用户已装优先，Windows 绑定捆绑版优先）。
   * 注意：这是「第一个候选」，不代表可用；run() 会按候选顺序降级。
   * @returns {{bin: string, bundled: boolean}|null} null 表示完全找不到
   */
  resolveBin() {
    return this.resolveCandidates()[0] || null;
  }

  /** 执行一条 qz 命令：按候选顺序尝试，首个候选「起不来/崩了」自动降级到下一个。
   *  业务错误（qz 正常返回 status=error 的 JSON）不降级，原样返回。
   *  @returns {Promise<{status:string, code:string, message?:string, data:any}>} 不 throw */
  async run(args, timeoutMs) {
    if (!this._badBins) this._badBins = new Set();
    const all = this.resolveCandidates();
    const cands = all.filter((c) => !this._badBins.has(c.bin));
    if (!cands.length) {
      // 「没装」和「装了但起不来」要分开：Windows 打包版曾因一次慢启动被永久标坏，
      // 用户看到「未找到 qz CLI」完全误导（日志里才有真因）
      if (all.length) {
        this._log('候选全部不可用（进程内已标记坏）: ' + Array.from(this._badBins).join(' | '));
        return { status: 'error', code: 'CLI_UNAVAILABLE', message: 'qz CLI 启动失败（候选均不可用）', data: null };
      }
      return { status: 'error', code: 'CLI_NOT_FOUND', message: '未找到可用的 qz CLI', data: null };
    }
    let last = null;
    const label = this._cmdLabel(args);
    for (let i = 0; i < cands.length; i++) {
      const found = cands[i];
      const via = found.bundled ? 'bundled' : path.basename(found.bin);
      const t0 = Date.now();
      const r = await this._runOnce(found, args, timeoutMs);
      const ms = Date.now() - t0;
      if (r.data && r.data.status) {
        this._lastBin = found.bin;
        // 成功路径也落日志：用户回传后能一眼确认「哪个 CLI、哪种调用、多快」
        this._log('run ' + label + ' → qz应答 status=' + r.data.status + ' via ' + via + ' ' + ms + 'ms');
        return r; // qz 正常应答（含业务错误），不再降级
      }
      if (r.status === 'success') {
        this._lastBin = found.bin;
        this._log('run ' + label + ' → ok via ' + via + ' ' + ms + 'ms');
        return r;
      }
      last = r;
      // 起不来 / 环境级失败才换下一个；并记录坏候选，避免每次都重试（本次进程内）
      // CLI_EXIT 只算「进程起来了但没拿到正常 JSON」——qz 用退出码 1 表示业务失败（未登录、
      // 笔记不存在），且 --jq 在错误路径上会把 stdout 打成字面量 undefined。这类失败绝不能
      // 永久标坏候选：Windows 只有捆绑候选，一次 note get 失败就会把它踢掉，扫码登录/图片/
      // @ 提及全瘫（2026-11-28 用户机器实测）。只有 ABI 不匹配/模块缺失/文件不可执行才算真坏。
      const broken = r.code === 'CLI_SPAWN'
        || (r.code === 'CLI_EXIT' && /NODE_MODULE_VERSION|Cannot find module|ENOENT|EACCES/.test(r.message || ''));
      if (broken) {
        this._badBins.add(found.bin);
        const hint = /NODE_MODULE_VERSION/.test(r.message || '') ? '（原生模块 ABI 与运行 node 不匹配）' : '';
        this._log('候选不可用，降级到下一个: ' + found.bin + hint + ' / ' + (r.message || '').split('\n').slice(0, 3).join(' '));
      }
    }
    if (last) this._log('run ' + label + ' → 全部候选失败 ' + (last.code || 'unknown'));
    return last;
  }

  /** 用指定候选执行一次（内部） */
  _runOnce(found, args, timeoutMs) {
    const env = {
      ...process.env,
      PATH: [process.env.PATH, ...EXTRA_PATH].filter(Boolean).join(path.delimiter)
    };
    // 捆绑版：cmd.js 是 Node 脚本，用当前 Electron 可执行文件以纯 Node 模式运行
    const bin = found.bundled ? process.execPath : found.bin;
    const runArgs = found.bundled ? [found.bin, ...args] : args;
    if (found.bundled) env.ELECTRON_RUN_AS_NODE = '1';
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(bin, runArgs, {
          cwd: this.cwd,
          env
        });
      } catch (err) {
        resolve({ status: 'error', code: 'CLI_SPAWN', message: (err && err.message) || String(err), data: null });
        return;
      }
      let out = '';
      let errOut = '';
      child.stdout.on('data', (c) => { out += String(c); });
      child.stderr.on('data', (c) => { errOut += String(c); });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch (e) { /* noop */ }
        resolve({ status: 'error', code: 'CLI_TIMEOUT', message: 'qz CLI 响应超时', data: null });
      }, timeoutMs || this.timeoutMs);
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'error', code: 'CLI_SPAWN', message: (err && err.message) || String(err), data: null });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        let data = null;
        try { data = JSON.parse(out); } catch (e) { data = null; }
        if (data && data.status) { resolve(data); return; }
        if (code === 0) { resolve({ status: 'success', code: 'OK', data }); return; }
        const rawOut = out.trim();
        // qz 的 --jq 在错误路径上把 `JSON.stringify(undefined)` 直接打到 stdout，即字面量 undefined
        const outText = rawOut === 'undefined' ? 'qz 命令失败（--jq 无值，stdout=undefined）' : rawOut;
        resolve({ status: 'error', code: 'CLI_EXIT', message: errOut.trim() || outText || 'qz CLI 执行失败(exit ' + code + ')', data });
      });
    });
  }

  /**
   * 登录态变化后重置进程内缓存（qz CLI 刚扫码登录成功时调用）。
   * 不清缓存的话：联系人仍按「未登录时的空 uid」过滤、默认助理仍查不到，
   * 用户必须重启应用才能恢复——正是「登录后图片和 @ 列表都不刷新」的一半原因。
   */
  resetAuthCache() {
    this._ownerUidCache = null;
    this._defaultAgent = null;
    // 转发面板的会话候选池也按账号缓存，换账号后必须重读
    this._convPool = null;
    this._friendAgentCache = null;
    // 登录成功说明候选本身能用：把此前因冷启动/超时误标的坏候选一并恢复
    if (this._badBins) this._badBins.clear();
    return this;
  }

  /** qz CLI 是否可用（存在 + 已登录） */
  async isAvailable() {
    const all = this.resolveCandidates();
    if (!all.length) return { ok: false, reason: 'cli_not_found', binPath: '' };
    const r = await this.run(['auth', 'status']);
    if (r.status === 'success' && r.data && r.data.uid) {
      // 报告实际应答的那份 CLI（可能是降级后的捆绑版，不是首选候选）
      return { ok: true, binPath: this._lastBin || all[0].bin };
    }
    return { ok: false, reason: r.code || 'auth_failed', message: r.message || 'qz CLI 未登录' };
  }

  /**
   * 扫码登录（qz auth login --method qr-code）：把终端二维码通过 onEvent 交给渲染层。
   * 为什么不等用户自己去终端跑：桌面端用户不知道 qz CLI 存在；未登录时应用直接发起登录，
   * 二维码显示在应用内（白底黑字即可扫），扫码成功后 CLI 自己落盘 ~/.qzhuli-cli/ 凭据。
   *
   * 候选降级：首选用户已装 CLI，起不来（ABI 崩/未安装）时换捆绑版；
   * 3 秒内没有任何二维码输出就判该候选不可用（正常候选几百毫秒就出图）。
   *
   * @param {{onEvent?: (e: {phase: 'qr'|'success'|'error'|'expired', text?: string, message?: string}) => void, timeoutMs?: number}} handlers
   * @returns {{cancel: () => void}}
   */
  startQrLogin(handlers = {}) {
    const emit = (p) => { try { if (typeof handlers.onEvent === 'function') handlers.onEvent(p); } catch (e) { /* noop */ } };
    // 二维码 5 分钟过期（CLI 侧），留 30s 余量后判过期
    const timeoutMs = Number(handlers.timeoutMs) > 0 ? Number(handlers.timeoutMs) : 330000;
    if (!this._badBins) this._badBins = new Set();
    const state = { cancelled: false, done: false, child: null, timer: null };
    const kill = (child) => { try { if (child) child.kill('SIGKILL'); } catch (e) { /* noop */ } };
    const stop = (payload) => {
      if (state.done) return;
      state.done = true;
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      kill(state.child);
      state.child = null;
      if (!state.cancelled) emit(payload);
    };

    const cands = this.resolveCandidates().filter((c) => !this._badBins.has(c.bin));
    let idx = 0;
    const tryNext = () => {
      if (state.cancelled || state.done) return;
      const found = cands[idx];
      idx += 1;
      if (!found) {
        stop({ phase: 'error', message: '未找到可用的 qz CLI，无法发起扫码登录' });
        return;
      }
      let child;
      try {
        child = this._spawnLoginChild(found);
      } catch (e) {
        tryNext();
        return;
      }
      state.child = child;
      let out = '';
      let qrText = '';
      let settled = false;      // 已收到二维码块
      let attemptDone = false;  // 本候选已收尾（超时/退出/错误），防重复 tryNext
      const probeMs = this.qrProbeMs;
      // 超时没出二维码 → 放弃本候选、换下一个。
      // **不标记为坏候选**，且**没有下一个候选时干脆不杀**：Windows 冷启动 Electron +
      // 读 asar 里的 CLI 明显更慢（实测 6s 还没出码），杀一次就把捆绑版永久踢掉，
      // 用户之后每次 @ 都显示「找不到 qz CLI」。唯一候选继续等它自己出码，总超时兜底。
      const probeTimer = setTimeout(() => {
        if (settled || qrText || state.done || attemptDone) return;
        settled = true;
        if (idx >= cands.length) {
          this._log('扫码登录唯一候选 ' + probeMs + 'ms 未出码，继续等待（不杀进程，由总超时兜底）: ' + found.bin);
          return;
        }
        attemptDone = true;
        this._log('扫码登录候选 ' + probeMs + 'ms 未出二维码，尝试下一个: ' + found.bin);
        kill(child);
        tryNext();
      }, probeMs);
      const onChunk = (chunk) => {
        out += String(chunk);
        const block = extractQrBlock(out);
        if (block && block !== qrText) {
          qrText = block;
          if (!settled) { settled = true; clearTimeout(probeTimer); }
          this._lastBin = found.bin;
          emit({ phase: 'qr', text: block });
        }
        if (/"code"\s*:\s*"AUTH_LOGIN_SUCCESS"/.test(out)) {
          clearTimeout(probeTimer);
          stop({ phase: 'success' });
        }
      };
      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      child.on('error', (err) => {
        clearTimeout(probeTimer);
        if (attemptDone || qrText) return;
        attemptDone = true;
        this._badBins.add(found.bin);
        this._log('扫码登录候选无法启动，降级到下一个: ' + found.bin + ' / ' + ((err && err.message) || err));
        tryNext();
      });
      child.on('close', () => {
        clearTimeout(probeTimer);
        if (attemptDone) return;
        attemptDone = true;
        if (qrText) {
          stop({ phase: 'error', message: cliErrorMessage(out) || '扫码登录中断，请重试' });
        } else if (!state.done) {
          this._badBins.add(found.bin);
          this._log('扫码登录候选退出且没有二维码，降级到下一个: ' + found.bin + ' / ' + (cliErrorMessage(out) || ''));
          tryNext();
        }
      });
    };

    state.timer = setTimeout(() => stop({ phase: 'expired' }), timeoutMs);
    tryNext();
    return {
      cancel: () => {
        state.cancelled = true;
        state.done = true;
        if (state.timer) clearTimeout(state.timer);
        kill(state.child);
        state.child = null;
      }
    };
  }

  /** 用指定候选 spawn 扫码登录子进程（内部；与 _runOnce 的 env 规则保持一致） */
  _spawnLoginChild(found) {
    const env = {
      ...process.env,
      PATH: [process.env.PATH, ...EXTRA_PATH].filter(Boolean).join(path.delimiter)
    };
    const bin = found.bundled ? process.execPath : found.bin;
    const args = found.bundled
      ? [found.bin, 'auth', 'login', '--method', 'qr-code']
      : ['auth', 'login', '--method', 'qr-code'];
    if (found.bundled) env.ELECTRON_RUN_AS_NODE = '1';
    return spawn(bin, args, { cwd: this.cwd, env });
  }

  /**
   * 单条笔记的远端图片地址（qz note get <id> → data.images）。
   * 开放平台只给 image_id；内部接口返回真实 CDN URL，用于「本机没有副本」的图兜底展示。
   * 未登录 / 网络失败 / 笔记不存在一律返回 null（调用方静默跳过，不影响列表渲染）。
   * @param {string|number} noteId
   * @returns {Promise<string[]|null>}
   */
  async noteImageUrls(noteId) {
    const id = String(noteId == null ? '' : noteId).trim();
    if (!id || !/^[0-9]+$/.test(id)) return null;
    // 不用 --jq：qz 在错误路径上（未登录/笔记不存在）会往 stdout 打裸 undefined 并退出 1，
    // 拿不到结构化错误；拿完整 JSON 自己取 data.images 更稳。
    const r = await this.run(['note', 'get', id]);
    if (!r || r.status !== 'success') return null;
    const imgs = r.data && Array.isArray(r.data.images) ? r.data.images : null;
    if (!imgs) return [];
    return imgs.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
  }

  /** 联系人列表（qz friend list），按最后沟通时间倒序（越新越靠前）；读不到时间则保持原顺序。 */
  async listContacts() {
    const r = await this.run(['friend', 'list', '--jq', '.data.links']);
    if (r.status !== 'success' || !Array.isArray(r.data)) return [];
    // 0.7.x 起 friend list 的 links 里会带上自己（link_type 0）：@ 自己没有意义且会给自己发私信
    const myUid = await this._ownerUid();
    const contacts = r.data
      .filter((l) => l && l.uid && (!myUid || String(l.uid) !== myUid))
      .map((l) => ({
        uid: l.uid,
        nickname: l.nickname || '',
        remark: l.friend_name || '',
        linkType: l.link_type,
        avatar: l.avatar || ''
      }));
    const lastActiveByUid = await this._lastActiveByUid();
    if (lastActiveByUid) return sortContactsByLastActive(contacts, lastActiveByUid);
    return contacts;
  }

  /**
   * 「最近会话」列表（转发卡片内容时选择目标会话）。
   *
   * 数据源双路：
   *  1) 本机有 sqlite3（macOS/Linux）→ 直读 qz CLI 缓存库 cache-<ownerUid>.db 的
   *     conversation_profiles（会话档案：群名/成员昵称/助理名）与 messages_cache（最近消息时间），
   *     全量会话按最近沟通倒序，最快也最全；
   *  2) Windows 没有 sqlite3 → `qz conversation list` 拿最近会话 ID + 并发 profile 补名字。
   * query 非空时先按「会话名 / 群名 / 成员昵称」过滤；本地没有命中再按联系人昵称、
   * 会话名反查（`conversation search`），保证「搜得到人」。
   *
   * @param {{query?:string, limit?:number}} [opts]
   * @returns {Promise<{ok:boolean, conversations:Array<{conversationId,title,subtitle,isGroup,avatar,members,lastTs}>, error?:string}>}
   */
  async listRecentConversations(opts) {
    const o = opts || {};
    const query = String(o.query == null ? '' : o.query).trim();
    const limit = Math.min(Math.max(Number(o.limit) || SHARE_CONV_LIMIT, 1), SHARE_CONV_MAX);
    try {
      const pool = await this._conversationPool();
      let list = filterConversations(pool, query, limit);
      // 候选池里没有命中（Windows 只有最近 30 条；mac 也可能没同步到新会话）→ CLI 反查
      if (query && !list.length) {
        const extra = await this._searchConversationsByCli(query, limit);
        list = filterConversations(await this._dedupeConversations(extra), query, limit);
      }
      // 内部去重字段不下发给渲染层
      return { ok: true, conversations: list.map(toPublicConversation) };
    } catch (err) {
      this._log('读取会话列表失败: ' + ((err && err.message) || err));
      return { ok: false, conversations: [], error: '读取会话列表失败' };
    }
  }

  /**
   * 会话候选池（按最近沟通倒序，进程内缓存 60 秒）。
   * 优先直读本地 SQLite（快且全）；读不到（无 sqlite3 / 无缓存库 / 未登录）再退回 CLI。
   * @returns {Promise<Array>}
   */
  async _conversationPool() {
    const nowMs = Date.now();
    if (this._convPool && nowMs - this._convPool.ts < CONV_POOL_TTL_MS) return this._convPool.list;
    const ownerUid = await this._ownerUid();
    if (!ownerUid) return [];
    const fromDb = await this._conversationsFromDb(ownerUid, nowMs);
    const raw = fromDb && fromDb.length ? fromDb : await this._conversationsFromCli();
    // 同一对方的多个会话（每个助理一条）合并成一条，否则列表里会出现一串同名「黄捷」
    const list = await this._dedupeConversations(raw);
    this._convPool = { ts: Date.now(), list };
    return list;
  }

  /**
   * 单聊去重：同一个人只保留一条会话。
   *
   * 背景（用户 2026-12-17 实报「选了转发给黄捷却发到别处」）：Q助理里同一个联系人会因「助理」不同
   * 存在多个会话（「和 LosNadie 的会话」「和 日常任务项目小助理 的会话」…），其中还混着业务通知会话。
   * 用户在 App 里日常看到的，是「我的默认助理 + 对方默认助理」那一条；转发必须落到同一条，
   * 否则消息发进了别的会话，用户回 App 里看不到 = 以为没发出去。
   *
   * 选优规则（与 @ 通知 pickConversation 同源）：组内先筛「我方 agent = 我的默认助理」，
   * 再筛「对方 agent = 对方默认助理」；仍有多条或无匹配时取最近沟通的一条。
   * 群聊 / 助理会话（无对方 uid）原样保留。
   * @param {Array} list
   * @returns {Promise<Array>}
   */
  async _dedupeConversations(list) {
    const arr = Array.isArray(list) ? list : [];
    const byUid = new Map();
    const bySelf = new Map();
    const out = [];
    for (const c of arr) {
      if (!c) continue;
      if (c.isGroup) { out.push(c); continue; }
      if (c.otherUid) {
        const key = String(c.otherUid);
        if (!byUid.has(key)) byUid.set(key, []);
        byUid.get(key).push(c);
        continue;
      }
      if (c.selfKey) {
        const key = String(c.selfKey);
        if (!bySelf.has(key)) bySelf.set(key, []);
        bySelf.get(key).push(c);
        continue;
      }
      out.push(c);
    }
    // 助理会话（只有自己 + 助理）：同一个助理每次「新建对话」都是新会话，
    // 缓存里会有几十条同名「我的助理会话」，只保留最近沟通的一条。
    // 标题统一用「当前」助理名：会话档案存的是当时的快照名（默认助理 agent.id=1 既有「官方产品经理」
    // 也有改名后的「李青蓝」），不统一会出现「搜李青蓝一条都搜不到」或一搜一长列同名。
    const myAgent = await this.myDefaultAgent().catch(() => null);
    for (const [key, group] of bySelf) {
      group.sort((a, b) => compareConversationTs(b.lastTs, a.lastTs));
      const best = group[0];
      const renamed = myAgent && myAgent.title && key === 'agent:' + String(myAgent.id)
        ? { ...best, title: String(myAgent.title) }
        : best;
      out.push(renamed);
    }
    if (!byUid.size) return out;
    const myAgentId = myAgent ? myAgent.id : '';

    // 第一轮：只靠「我方默认助理」筛选，能定下来就不必查对方资料（省掉绝大多数 CLI 调用）
    const groups = [];
    const needQuery = [];
    for (const [uid, group] of byUid) {
      if (group.length === 1) { out.push(group[0]); continue; }
      let cands = group;
      if (myAgentId) {
        const mine = cands.filter((c) => String(c.ownerAgentId || '') === String(myAgentId));
        if (mine.length) cands = mine;
      }
      groups.push({ uid, cands });
      if (cands.length > 1) needQuery.push(uid);
    }

    // 第二轮：并发查「对方默认助理」（每个联系人只查一次，_friendAgentIdCached 进程内缓存）
    const friendAgents = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < needQuery.length) {
        const uid = needQuery[cursor++];
        friendAgents.set(uid, await this._friendAgentIdCached(uid));
      }
    };
    if (needQuery.length) {
      await Promise.all(new Array(Math.min(CONV_PROFILE_CONCURRENCY, needQuery.length)).fill(0).map(worker));
    }

    for (const g of groups) {
      let cands = g.cands;
      const friendAgent = friendAgents.get(g.uid);
      if (friendAgent && cands.length > 1) {
        const best = cands.filter((c) => String(c.otherAgentId || '') === String(friendAgent));
        if (best.length) cands = best;
      }
      cands.sort((a, b) => compareConversationTs(b.lastTs, a.lastTs));
      out.push(cands[0]);
    }
    return out;
  }

  /** 对方默认助理 agent.id（进程内缓存：去重时同一个联系人只查一次 user search） */
  async _friendAgentIdCached(uid) {
    if (!this._friendAgentCache) this._friendAgentCache = new Map();
    const key = String(uid);
    if (this._friendAgentCache.has(key)) return this._friendAgentCache.get(key);
    let id = '';
    try { id = await this.friendAgentId(key); } catch (_e) { id = ''; }
    this._friendAgentCache.set(key, id);
    return id;
  }

  /**
   * 直读 qz CLI 缓存库（cache-<ownerUid>.db）拿全部会话档案 + 最近消息时间。
   * 用 sqlite3 的 -json 输出（3.33+），避免用 '|' 拼列时正文里的竖线把行撕断；
   * 老版本 sqlite3 不支持 -json → 抛错返回 null，调用方降级为 CLI 方案。
   * @returns {Promise<Array|null>}
   */
  async _conversationsFromDb(ownerUid, nowMs) {
    try {
      const dbFile = path.join(this.cwd, '.qzhuli-cli', 'cache-' + ownerUid + '.db');
      if (!fs.existsSync(dbFile) || !fs.existsSync(SQLITE3_BIN)) return null;
      // 缓存过期就增量同步一次（与联系人排序同一条规则：12 小时新鲜度）
      const mtimeMs = fs.statSync(dbFile).mtimeMs;
      if (nowMs - mtimeMs > SYNC_FRESH_MS) {
        await this.run(['cache', 'sync'], 60000);
      }
      const sql = [
        'SELECT cp.conversation_id AS conversation_id, cp.data AS data, IFNULL(m.ts, \'\') AS ts,',
        // 群成员总数只认 conversations_index.members：conversation profile 的 users 只回部分成员档案
        // （射手科技全员组真实 58 人，profile.users 只有 13 条），用它算人数会误导用户
        'IFNULL(ci.member_count, 0) AS member_count',
        'FROM conversation_profiles cp LEFT JOIN (',
        "  SELECT conversation_id, MAX(json_extract(data, '$.timestamp')) AS ts",
        '  FROM messages_cache GROUP BY conversation_id',
        ') m ON m.conversation_id = cp.conversation_id',
        'LEFT JOIN (',
        '  SELECT conversation_id, json_array_length(members) AS member_count',
        '  FROM conversations_index',
        ') ci ON ci.conversation_id = cp.conversation_id'
      ].join(' ');
      const out = execFileSync(SQLITE3_BIN, ['-json', dbFile, sql], {
        encoding: 'utf8',
        timeout: 15000,
        maxBuffer: 64 * 1024 * 1024
      });
      const rows = JSON.parse(out || '[]');
      return parseConversationProfiles(rows, ownerUid);
    } catch (err) {
      this._log('读取会话缓存失败，改用 CLI 查询会话: ' + ((err && err.message) || err));
      return null;
    }
  }

  /**
   * Windows（无 sqlite3）的会话候选池：`conversation list` 拿最近会话 ID，
   * 再并发 `conversation profile <id>` 补显示名（单聊对方昵称 / 群名 / 助理名）。
   * 顺序保持 conversation list 的返回顺序（服务端按最近活跃给出）。
   * @returns {Promise<Array>}
   */
  async _conversationsFromCli() {
    const r = await this.run(['conversation', 'list', '--limit', String(CONV_CLI_POOL)]);
    const raw = r && r.status === 'success' && r.data && Array.isArray(r.data.conversations) ? r.data.conversations : [];
    if (!raw.length) return [];
    const ownerUid = await this._ownerUid();
    const slots = new Array(raw.length).fill(null);
    let cursor = 0;
    const worker = async () => {
      while (cursor < raw.length) {
        const i = cursor++;
        const c = raw[i];
        const id = String((c && c.id) || '');
        if (!id) continue;
        const p = await this.run(['conversation', 'profile', id]);
        const prof = p && p.status === 'success' ? p.data : null;
        const item = toConversationItem(prof, id, ownerUid);
        slots[i] = item || {
          conversationId: id,
          title: String((c && c.name) || '会话'),
          subtitle: '',
          isGroup: 0,
          avatar: '',
          members: [],
          lastTs: ''
        };
      }
    };
    await Promise.all(new Array(Math.min(CONV_PROFILE_CONCURRENCY, raw.length)).fill(0).map(worker));
    return slots.filter(Boolean);
  }

  /**
   * 候选池没命中时按关键字反查会话（搜索兜底）：
   *  ① 联系人昵称/备注匹配 → `conversation search <uid> --uid`；
   *  ② 会话名匹配 → `conversation search <name> --name`（群聊/系统会话）。
   * 单条查询失败不影响整体（返回已拿到的部分）。
   * @param {string} query
   * @param {number} limit
   * @returns {Promise<Array>}
   */
  async _searchConversationsByCli(query, limit) {
    const out = [];
    const seen = new Set();
    const push = (item) => {
      if (!item || !item.conversationId || seen.has(item.conversationId)) return;
      seen.add(item.conversationId);
      out.push(item);
    };
    try {
      const contacts = await this.listContacts();
      const q = String(query).toLowerCase();
      const matched = contacts
        .filter((c) => String(c.nickname || '').toLowerCase().includes(q) || String(c.remark || '').toLowerCase().includes(q))
        .slice(0, limit);
      for (const c of matched) {
        const convs = await this.findConversation(c.uid);
        const target = convs.find((x) => !x.isGroup) || convs[0];
        if (!target) continue;
        push({
          conversationId: String(target.conversationId),
          title: c.remark || c.nickname || 'Q助理用户',
          subtitle: '单聊',
          isGroup: 0,
          avatar: c.avatar || '',
          members: [c.nickname].filter(Boolean),
          lastTs: ''
        });
      }
    } catch (err) {
      this._log('按联系人搜索会话失败: ' + ((err && err.message) || err));
    }
    if (out.length >= limit) return out.slice(0, limit);
    try {
      const r = await this.run(['conversation', 'search', String(query), '--name']);
      const convs = normalizeSearchConversations(r && r.status === 'success' ? r.data : null);
      for (const c of convs.slice(0, limit)) {
        if (!c || !c.conversationId) continue;
        const item = toConversationItem(c, c.conversationId, ownerUid);
        if (item) push(item);
      }
    } catch (err) {
      this._log('按会话名搜索失败: ' + ((err && err.message) || err));
    }
    return out.slice(0, limit);
  }

  /**
   * 把内容转发到指定会话（用户在转发面板里选中的会话）。
   * 正文用转发文案 makeShareText（正文 + 「转发自 XXX 的灵感笔记，查看完整笔记：URL」），
   * 以本人名义发送（--role 1），不走 @ 的「双人双默认助理会话」判定——用户已手选会话。
   * @param {string} conversationId
   * @param {string} text 笔记全文
   * @param {string} senderName 发送者昵称
   * @param {string} [pageUrl] 笔记分享页 URL（有则附在末尾，与 @ 通知一致）
   */
  async shareToConversation(conversationId, text, senderName, pageUrl) {
    const cid = String(conversationId == null ? '' : conversationId).trim();
    if (!cid) return { ok: false, error: '缺少会话ID' };
    return this.sendMessage(cid, makeShareText(senderName, text, pageUrl));
  }

  /**
   * 每个联系人的最后沟通时间（读 qz CLI 本地 SQLite 缓存）。
   * 链路：先 cache sync 增量同步 → 直读 cache-<ownerUid>.db 的 messages_cache /
   * conversation_profiles → 每个 uid 取其参与会话的最新消息时间戳。
   * 任何一步失败返回 null（调用方降级为不排序）。
   * @returns {Promise<Map<string, string>|null>} uid → 时间戳字符串（19 位微秒，字符串比较即数值序）
   */
  async _lastActiveByUid() {
    try {
      // 1. 定位缓存库：cache-<ownerUid>.db（ownerUid = auth status 的 uid）
      const ownerUid = await this._ownerUid();
      if (!ownerUid) return null;
      const dbFile = path.join(this.cwd, '.qzhuli-cli', 'cache-' + ownerUid + '.db');
      if (!fs.existsSync(dbFile) || !fs.existsSync(SQLITE3_BIN)) return null;

      // 2. 增量同步缓存（保证时间新鲜）：缓存 12 小时内同步过就跳过，避免每次 @ 都慢
      const mtimeMs = fs.statSync(dbFile).mtimeMs;
      if (Date.now() - mtimeMs > SYNC_FRESH_MS) {
        await this.run(['cache', 'sync'], 30000);
      }

      // 3. 会话级聚合最新消息时间；user_ids 在 JS 侧拆分（逗号分隔）
      const sql = [
        "SELECT cp.user_ids, m.ts FROM (",
        "  SELECT conversation_id, MAX(json_extract(data, '$.timestamp')) AS ts",
        "  FROM messages_cache GROUP BY conversation_id",
        ") m JOIN conversation_profiles cp ON cp.conversation_id = m.conversation_id;"
      ].join(' ');
      const out = execFileSync(SQLITE3_BIN, [dbFile, sql], {
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 32 * 1024 * 1024
      });
      const map = new Map();
      for (const line of out.split('\n')) {
        if (!line) continue;
        const idx = line.indexOf('|');
        if (idx <= 0) continue;
        const uids = line.slice(0, idx).split(',');
        const ts = line.slice(idx + 1).trim();
        if (!ts) continue;
        // 时间戳为 19 位微秒，超出 JS 安全整数范围，全程按字符串比较（等长字典序=数值序）
        for (const u of uids) {
          if (!u) continue;
          const prev = map.get(u);
          if (!prev || ts > prev) map.set(u, ts);
        }
      }
      return map.size ? map : null;
    } catch (err) {
      this._log('读取最后沟通时间失败，联系人按原顺序展示: ' + ((err && err.message) || err));
      return null;
    }
  }

  /** 当前登录账号的 owner uid（qz auth status） */
  async _ownerUid() {
    if (this._ownerUidCache) return this._ownerUidCache;
    const r = await this.run(['auth', 'status']);
    if (r.status === 'success' && r.data && r.data.uid) {
      this._ownerUidCache = String(r.data.uid);
      return this._ownerUidCache;
    }
    return '';
  }

  /** 某 uid 的既有会话（带出 owner 侧与对方侧 agent.id，供「双人双助理会话」判定） */
  async findConversation(uid) {
    if (!uid) return [];
    const ownerUid = await this._ownerUid();
    const r = await this.run(['conversation', 'search', uid, '--uid', '--jq', '.data']);
    if (r.status !== 'success' || !r.data) return [];
    const convs = Array.isArray(r.data.conversations) ? r.data.conversations : [];
    return convs
      .filter((c) => c && c.conversationId)
      .map((c) => {
        let ownerAgentId = null;
        let friendAgentId = null;
        if (Array.isArray(c.users)) {
          for (const u of c.users) {
            if (!u || !u.uid) continue;
            const agentId = u.agent && u.agent.id != null ? String(u.agent.id) : null;
            if (ownerUid && String(u.uid) === String(ownerUid)) {
              ownerAgentId = agentId;
            } else if (String(u.uid) === String(uid)) {
              friendAgentId = agentId;
            }
          }
        }
        return { conversationId: c.conversationId, isGroup: c.isGroup || 0, ownerAgentId, friendAgentId };
      });
  }

  /** 我的默认助理（私人助理）：user search 自己的 uid → data.agent {id, title}；进程内缓存 */
  async myDefaultAgent() {
    if (this._defaultAgent) return this._defaultAgent;
    const ownerUid = await this._ownerUid();
    if (!ownerUid) return null;
    const r = await this.run(['user', 'search', ownerUid, '--uid', '--jq', '.data.agent']);
    if (r.status === 'success' && r.data && r.data.id != null) {
      this._defaultAgent = {
        id: String(r.data.id),
        title: String(r.data.title || '')
      };
      return this._defaultAgent;
    }
    return null;
  }

  /** 我的默认助理（私人助理）agent.id；获取失败返回空串 */
  async myDefaultAgentId() {
    const agent = await this.myDefaultAgent();
    return agent ? agent.id : '';
  }

  /** 某 uid 的默认助理 agent.id（user search 对方 uid）——创建会话时作为 friend_agent_id */
  async friendAgentId(uid) {
    if (!uid) return '';
    const r = await this.run(['user', 'search', uid, '--uid', '--jq', '.data.agent']);
    return r.status === 'success' && r.data && r.data.id != null ? String(r.data.id) : '';
  }

  /** 创建与某 uid 的会话（owner 侧自动是调用者的默认助理），返回 conversationId */
  async createConversation(uid, friendAgentId) {
    if (!uid || !friendAgentId) return { ok: false, code: 'NO_AGENT', error: '缺少联系人助理信息' };
    const r = await this.run(['conversation', 'create', uid, '--agent-id', friendAgentId, '--jq', '.data']);
    if (r.status === 'success' && r.data && r.data.conversationId) {
      return { ok: true, conversationId: String(r.data.conversationId), error: null };
    }
    return { ok: false, code: r.code, error: r.message || '创建会话失败' };
  }

  /** 发一条私信（固定以本人名义 --role 1 发出，不以助理/数字员工身份） */
  async sendMessage(conversationId, content) {
    if (!conversationId) return { ok: false, error: '缺少会话ID' };
    const r = await this.run(['message', 'send', conversationId, content, '--role', '1']);
    if (r.status === 'success') return { ok: true, code: r.code, error: null };
    return { ok: false, code: r.code, error: r.message || '发送失败' };
  }

  /**
   * 通知文本中的全部 @联系人。
   * @param {string} text 想法全文（含 @昵称）
   * @param {string} senderName 发送者昵称
   * @param {string} [pageUrl] 该想法对应的网站分享页 URL（有则附在私信末尾）
   * @param {object} [picks] 用户在 @ 下拉里选中的「昵称小写 → uid」映射（同名不同账号时唯一可靠的判据）
   * @returns {Promise<{ok:boolean, sent:Array, skipped?:string, error?:string, ambiguous?:Array<{name:string,count:number}>}>}
   *   sent 每项 { name, nickname, uid, ok, error, conversationId }
   */
  async notifyMentions(text, senderName, pageUrl, picks) {
    const mentions = extractMentions(String(text == null ? '' : text));
    if (!mentions.length) return { ok: true, sent: [], skipped: 'no_mentions' };

    const av = await this.isAvailable();
    if (!av.ok) {
      return {
        ok: false,
        sent: [],
        error: av.reason === 'cli_not_found' ? '未找到 qz CLI' : (av.message || 'qz CLI 未登录')
      };
    }

    const contacts = await this.listContacts();
    const resolved = resolveMentions(mentions, contacts, picks);
    // 同名多个 Q助理账号且无法判定是谁：宁可不发，也不能发给错的人（用户报过 @王晔 打成陌生人）
    const ambiguous = resolved
      .filter((t) => t && t.ambiguous)
      .map((t) => ({ name: t.name, count: t.candidateCount || 0 }));
    const targets = resolved.filter((t) => t && !t.ambiguous);
    if (!targets.length) return { ok: true, sent: [], skipped: 'no_matched_contact', ambiguous };

    // 我的默认助理（私人助理）：所有目标都发在「owner 侧 = 我的默认助理」的会话里
    const myAgentId = await this.myDefaultAgentId();
    if (!myAgentId) {
      return { ok: false, sent: [], error: '无法获取默认助理信息' };
    }

    const body = makeNotifyText(senderName, text, pageUrl);
    const sent = [];
    for (const t of targets) {
      // 对方默认助理 agent.id：会话必须同时有「我的默认助理」和「对方的默认助理」才发
      const friendAgent = await this.friendAgentId(t.uid);
      if (!friendAgent) {
        sent.push({ name: t.name, nickname: t.contact.nickname || t.name, uid: t.uid, ok: false, error: '无法获取对方默认助理信息', conversationId: '' });
        continue;
      }
      const convs = await this.findConversation(t.uid);
      const conv = pickConversation(convs, myAgentId, friendAgent);
      if (!conv) {
        // 没有「我 + 我的默认助理 + 对方 + 对方的默认助理」的双人会话 → 自动创建
        // （create 的 agent-id 是对方默认助理；owner 侧默认即我的默认助理）
        const cr = await this.createConversation(t.uid, friendAgent);
        if (!cr.ok) {
          sent.push({ name: t.name, nickname: t.contact.nickname || t.name, uid: t.uid, ok: false, error: cr.error || '创建会话失败', conversationId: '' });
          continue;
        }
        const r = await this.sendMessage(cr.conversationId, body);
        sent.push({
          name: t.name,
          nickname: t.contact.nickname || t.name,
          uid: t.uid,
          ok: r.ok,
          error: r.error,
          conversationId: cr.conversationId,
          created: true
        });
        continue;
      }
      const r = await this.sendMessage(conv.conversationId, body);
      sent.push({
        name: t.name,
        nickname: t.contact.nickname || t.name,
        uid: t.uid,
        ok: r.ok,
        error: r.error,
        conversationId: conv.conversationId,
        created: false
      });
    }
    return { ok: sent.some((s) => s.ok), sent, ambiguous };
  }
}

// ---------- 纯函数（单测覆盖） ----------

/** 去掉终端控制序列（清屏 ESC[2J / 定位 ESC[H 等）与回车；保留二维码字符与中文 */
function stripAnsi(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\x1B\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1B\][^\x07]*\x07/g, '')
    .replace(/\r/g, '');
}

/** 二维码行：只由半块字符 █ / ▀ / ▄ 与空格组成（qrcode-terminal small 模式输出） */
const QR_LINE_RE = /^[\u2588\u2580\u2584 ]+$/;

/**
 * 从 qz CLI 的 stdout 里提取二维码文本块（最长的一段连续二维码行）。
 * 取不到返回 ''。渲染层直接用 <pre> 白底黑字显示即可扫（实心字符=黑模块）。
 * @param {string} raw
 * @returns {string}
 */
function extractQrBlock(raw) {
  const lines = stripAnsi(raw).split('\n');
  let run = [];
  let best = [];
  const flush = () => {
    if (run.length > best.length) best = run;
    run = [];
  };
  for (const line of lines) {
    const isQr = line.length >= 15 && QR_LINE_RE.test(line) && /[\u2588\u2580\u2584]/.test(line);
    if (isQr) run.push(line);
    else flush();
  }
  flush();
  return best.length >= 10 ? best.join('\n') : '';
}

/** 从 qz CLI 输出里取错误 message（取不到返回 ''） */
function cliErrorMessage(raw) {
  const m = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(stripAnsi(raw));
  if (!m) return '';
  try { return JSON.parse('"' + m[1] + '"'); } catch (e) { return m[1]; }
}

/**
 * 把「会话归属助理」附加到联系人：agentByUid 为 Map/对象 uid → {title, ts}；
 * 命中则复制一份并加 agentTitle 字段，未命中保持原对象不变。
 * 注意：listContacts 已改为统一显示默认助理名（不调用本函数）；本函数保留作通用工具。
 */
function attachAgentTitles(contacts, agentByUid) {
   if (!Array.isArray(contacts)) return [];
   const map = agentByUid instanceof Map ? agentByUid : new Map(Object.entries(agentByUid || {}));
   return contacts.map((c) => {
     const a = map.get(String(c && c.uid));
     return a && a.title ? { ...c, agentTitle: a.title } : c;
   });
 }

 /** 按最后沟通时间倒序排列联系人（越新越靠前）。
 * @param {object[]} contacts [{uid, nickname, ...}]
 * @param {Map<string,string>|object|null} lastActiveByUid uid → 时间戳字符串（19 位微秒）
 * @returns {object[]} 有记录者按 ts 降序，无记录者保持原顺序排在最后
 */
function sortContactsByLastActive(contacts, lastActiveByUid) {
  if (!Array.isArray(contacts)) return [];
  const map = lastActiveByUid instanceof Map
    ? lastActiveByUid
    : new Map(Object.entries(lastActiveByUid || {}));
  const withTs = [];
  const withoutTs = [];
  for (const c of contacts) {
    const ts = map.get(c.uid);
    if (ts) withTs.push({ ...c, lastActiveTs: ts });
    else withoutTs.push(c);
  }
  withTs.sort((a, b) => (b.lastActiveTs > a.lastActiveTs ? 1 : b.lastActiveTs < a.lastActiveTs ? -1 : 0));
  return withTs.concat(withoutTs);
}

/**
 * 会话档案（conversation_profiles.data / conversation search 的 user.conversations[]）
 * → 转发面板展示项。
 * 显示名规则：群聊用群名、单聊用对方昵称（备注优先 link_name），副标题给「和谁/谁的助理」；
 * 只有自己的系统会话（如与助理的私聊）用会话名或助理名兜底。
 * @param {object} prof {conversation:{conversation_id,is_group,name,avatar}, users:[...]}
 * @param {string} fallbackId 档案里缺 id 时用
 * @param {string} ownerUid 自己的 uid（单聊标题取「对方」）
 * @param {number} [memberCount] 群成员总数（来自 conversations_index.members 的真实条数；
 *   不传或 <=0 时群聊只显示「群聊」——profile.users 只有部分成员档案，用它算人数会误导用户）
 * @returns {object|null} {conversationId,title,subtitle,isGroup,avatar,members,lastTs}
 */
function toConversationItem(prof, fallbackId, ownerUid, memberCount) {
  if (!prof || typeof prof !== 'object') return null;
  const conv = prof.conversation && typeof prof.conversation === 'object' ? prof.conversation : {};
  const conversationId = String(conv.conversation_id || fallbackId || '');
  if (!conversationId) return null;
  const isGroup = Number(conv.is_group) === 1;
  const users = Array.isArray(prof.users) ? prof.users.filter((u) => u && (u.uid || u.nickname)) : [];
  const mine = users.find((u) => ownerUid && String(u.uid) === String(ownerUid)) || null;
  const others = users.filter((u) => !ownerUid || String(u.uid) !== String(ownerUid));
  const members = users
    .map((u) => String(u.link_name || u.nickname || ''))
    .filter(Boolean);
  let title = '';
  let avatar = '';
  let subtitle = '';
  // 单聊去重用的内部字段（渲染层不用，IPC 返回前会裁掉）
  let otherUid = '';
  let ownerAgentId = mine && mine.agent && mine.agent.id != null ? String(mine.agent.id) : '';
  let otherAgentId = '';
  // 「只有自己的会话」（与助理/电脑机器人的对话）去重键：同一个助理会随「新建对话」产生大量会话
  let selfKey = '';
  if (isGroup) {
    title = String(conv.name || conv.team_name || '群聊');
    avatar = String(conv.avatar || '');
    const total = Number(memberCount) > 0 ? Number(memberCount) : 0;
    subtitle = total > 0 ? '群聊 · ' + total + ' 人' : '群聊';
  } else {
    const other = others[0];
    if (other) {
      otherUid = String(other.uid || '');
      otherAgentId = other.agent && other.agent.id != null ? String(other.agent.id) : '';
      title = String(other.link_name || other.nickname || 'Q助理用户');
      avatar = String(other.avatar || '');
      const agentTitle = other.agent && other.agent.title ? String(other.agent.title) : '';
      subtitle = agentTitle ? '和 ' + agentTitle + ' 的会话' : '单聊';
    } else {
      // 只有自己的会话：Q助理电脑机器人用助理名 + 电脑名；自家助理私聊用助理名兜底。
      // 同一个助理每次「新建对话」都会生成新会话，所以这里给 selfKey 供去重（只留最近一条）。
      const self = mine || users[0] || {};
      const agent = self.agent && typeof self.agent === 'object' ? self.agent : null;
      const agentTitle = agent && agent.title ? String(agent.title) : '';
      const assistantName = conv.assistant_name ? String(conv.assistant_name) : '';
      const computerName = conv.computer_name ? String(conv.computer_name) : '';
      if (assistantName) {
        title = assistantName;
        avatar = String(conv.assistant_avatar || (agent && agent.avatar) || '');
        subtitle = computerName ? 'Q助理电脑机器人 · ' + computerName : 'Q助理电脑机器人';
        selfKey = 'bot:' + assistantName;
      } else if (agentTitle) {
        title = agentTitle;
        avatar = String((agent && agent.avatar) || conv.avatar || '');
        subtitle = '我的助理会话';
        selfKey = 'agent:' + (agent && agent.id != null ? String(agent.id) : agentTitle);
      } else {
        // 既没有对方、也没有助理名/会话名：无法识别转发目标，不展示（否则列表里全是「我的会话」）
        const named = String(conv.name || '').trim();
        if (!named) return null;
        title = named;
        avatar = String(conv.avatar || '');
        subtitle = '我的会话';
        selfKey = 'name:' + named;
      }
    }
  }
  return { conversationId, title, subtitle, isGroup, avatar, members, lastTs: '', otherUid, ownerAgentId, otherAgentId, selfKey };
}

/**
 * 两个「最近沟通时间」（19 位微秒的字符串/数字）比较：a>b 返回 1，a<b 返回 -1，相等 0。
 * 无时间的算最小；用 BigInt 比较，避免字符串长度不同时按字典序排错。
 */
function compareConversationTs(a, b) {
  const toNum = (s) => {
    if (s == null || s === '') return null;
    try { return BigInt(String(s)); } catch (_e) { return null; }
  };
  const ta = toNum(a);
  const tb = toNum(b);
  if (ta == null && tb == null) return 0;
  if (ta == null) return -1;
  if (tb == null) return 1;
  if (ta === tb) return 0;
  return ta > tb ? 1 : -1;
}

/** 下发给渲染层的会话项：裁掉去重用的内部字段 */
function toPublicConversation(c) {
  if (!c || typeof c !== 'object') return c;
  const { otherUid, ownerAgentId, otherAgentId, selfKey, ...rest } = c;
  return rest;
}

/**
 * 解析缓存库查询结果（sqlite3 -json 的 [{conversation_id,data,ts}]）→ 会话项，按最近沟通倒序。
 * ts 是 19 位微秒时间戳（可能被 SQLite 当整数返回），按 BigInt 比较；没有消息时间的排后面。
 * @param {Array} rows
 * @param {string} ownerUid
 * @returns {Array}
 */
function parseConversationProfiles(rows, ownerUid) {
  const arr = Array.isArray(rows) ? rows : [];
  const entries = [];
  arr.forEach((row, idx) => {
    if (!row) return;
    let prof = null;
    try {
      prof = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    } catch (_e) {
      prof = null;
    }
    const item = toConversationItem(prof, row.conversation_id, ownerUid, row.member_count);
    if (!item) return;
    item.lastTs = row.ts == null ? '' : String(row.ts);
    entries.push({ item, idx });
  });
  const tsNum = (s) => {
    if (!s) return null;
    try { return BigInt(s); } catch (_e) { return null; }
  };
  entries.sort((a, b) => {
    const ta = tsNum(a.item.lastTs);
    const tb = tsNum(b.item.lastTs);
    if (ta == null && tb == null) return a.idx - b.idx;
    if (ta == null) return 1;
    if (tb == null) return -1;
    if (ta === tb) return a.idx - b.idx;
    return ta > tb ? -1 : 1;
  });
  return entries.map((x) => x.item);
}

/**
 * 会话搜索过滤：命中「标题 / 副标题 / 成员昵称」任一即保留，按传入顺序（已按最近沟通排序）截断。
 * @param {Array} list
 * @param {string} query 关键字（空串 = 不过滤，返回最近的 limit 条）
 * @param {number} limit
 * @returns {Array}
 */
function filterConversations(list, query, limit) {
  const arr = Array.isArray(list) ? list : [];
  const q = String(query == null ? '' : query).trim().toLowerCase();
  const max = Math.max(1, Number(limit) || SHARE_CONV_LIMIT);
  const matched = !q
    ? arr
    : arr.filter((c) =>
      String(c.title || '').toLowerCase().includes(q)
      || String(c.subtitle || '').toLowerCase().includes(q)
      || (Array.isArray(c.members) ? c.members : []).some((n) => String(n || '').toLowerCase().includes(q))
    );
  return matched.slice(0, max);
}

/**
 * `qz conversation search` 的两种返回形状统一成「会话档案」数组：
 *  - --name → data 是 [{uid, nickname, conversations:[...]}]
 *  - --uid  → data 是 {uid, nickname, conversations:[...]}
 * 会话对象是 camelCase（conversationId/isGroup/name/users），这里转成
 * conversation_profiles 的 snake_case 形状，复用 toConversationItem。
 * @param {any} data
 * @returns {Array}
 */
function normalizeSearchConversations(data) {
  let groups = [];
  if (Array.isArray(data)) groups = data;
  else if (data && Array.isArray(data.conversations)) groups = [data];
  const out = [];
  const seen = new Set();
  for (const g of groups) {
    const convs = g && Array.isArray(g.conversations) ? g.conversations : [];
    for (const c of convs) {
      const id = String((c && (c.conversationId || c.conversation_id)) || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        conversation: {
          conversation_id: id,
          is_group: Number(c.isGroup || c.is_group) === 1 ? 1 : 0,
          name: c.name || c.teamName || '',
          avatar: c.avatar || ''
        },
        users: Array.isArray(c.users) ? c.users : []
      });
    }
  }
  return out;
}

/**
 * 该位置的 @ 是否属于邮箱地址（a@b.com / test@example.com）。
 * 判据：@ 前紧跟邮箱本地部分字符，且 @ 后是 name.tld。
 */
const EMAIL_LOCAL_RE = /[A-Za-z0-9._%+-]/;
const EMAIL_DOMAIN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z]{2,}/;
function isEmailAt(text, atIndex) {
  if (typeof text !== 'string' || typeof atIndex !== 'number' || atIndex < 0) return false;
  const prev = atIndex > 0 ? text.charAt(atIndex - 1) : '';
  if (!prev || !EMAIL_LOCAL_RE.test(prev)) return false;
  return EMAIL_DOMAIN_RE.test(text.slice(atIndex + 1));
}

/**
 * 提取正文中的 @提及：昵称字符集为 中文/字母/数字/下划线/连字符。
 * 不要求 @ 前独立成词（用户 2026-12-01 要求紧贴文字也能 @，如「讨论@Pitt」）。
 * 唯一例外是邮箱地址：a@b.com 里的 @ 不算提及，否则会拿域名当昵称去匹配联系人甚至误发私信。
 * 规则必须与 renderer/atsuggest.js 的 mentionNamesIn 保持一致（两处单测覆盖同一组 case）。
 */
function extractMentions(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  const re = /@([\u4e00-\u9fa5A-Za-z0-9_-]+)/g;
  let m;
  while ((m = re.exec(text))) {
    if (isEmailAt(text, m.index)) continue;
    out.push({ raw: m[0], name: m[1] });
  }
  return out;
}

/**
 * @提及名 匹配联系人（昵称或备注，忽略大小写）；去重保序。
 *
 * 同名不同账号（用户实报：下拉里选的是「王晔（朋友）」，通知却发给了「王晔（陌生人）」）：
 * 正文里只有昵称文本、不带 uid，所以必须靠 picks 记忆用户在下拉里到底选了谁。
 *   1. picks[key]（昵称小写 → uid）命中且该 uid 确实对应该昵称/备注 → 用它（唯一可靠依据）；
 *   2. 昵称/备注只命中一个联系人 → 用它；
 *   3. 命中多条 → 「有真实关系」（link_type 非 0）且唯一时用它，否则判歧义：
 *      返回项标记 ambiguous，调用方必须跳过（宁可不发，也不发给错的人）。
 * @param {object[]} mentions [{name}]
 * @param {object[]} contacts [{uid, nickname, remark, linkType}]
 * @param {object} [picks] 昵称小写 → uid
 * @returns {object[]} [{name, uid, contact}] 或 [{name, uid:'', contact:null, ambiguous:true, candidateCount}]
 */
function resolveMentions(mentions, contacts, picks) {
  const list = Array.isArray(contacts) ? contacts : [];
  const lower = (v) => String(v == null ? '' : v).toLowerCase();
  const byUid = new Map();
  const byName = new Map();
  const addName = (key, c) => {
    if (!key) return;
    const arr = byName.get(key) || [];
    if (!arr.some((x) => String(x.uid) === String(c.uid))) arr.push(c);
    byName.set(key, arr);
  };
  for (const c of list) {
    if (!c || c.uid == null || c.uid === '') continue;
    byUid.set(String(c.uid), c);
    addName(lower(c.nickname), c);
    addName(lower(c.remark), c);
  }
  const pickMap = picks && typeof picks === 'object' ? picks : {};
  const seen = new Set();
  const out = [];
  for (const m of mentions || []) {
    const key = lower(m && m.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);

    // 1. 用户在下拉里明确选中的账号
    let c = null;
    const pickedUid = pickMap[key];
    if (pickedUid != null && pickedUid !== '') {
      const cand = byUid.get(String(pickedUid));
      // 联系人在选择之后改名/解绑时，映射视为过期，走下面的昵称匹配
      if (cand && (lower(cand.nickname) === key || lower(cand.remark) === key)) c = cand;
    }

    // 2/3. 按昵称/备注匹配
    let ambiguousCount = 0;
    if (!c) {
      const cands = byName.get(key) || [];
      if (cands.length === 1) {
        c = cands[0];
      } else if (cands.length > 1) {
        const related = cands.filter((x) => Number(x.linkType) > 0);
        if (related.length === 1) c = related[0];
        else ambiguousCount = cands.length;
      }
    }

    if (!c) {
      if (ambiguousCount) out.push({ name: m.name, uid: '', contact: null, ambiguous: true, candidateCount: ambiguousCount });
      continue;
    }
    out.push({ name: m.name, uid: c.uid, contact: c });
  }
  return out;
}

/**
 * 选会话（@ 通知规则）：必须是「我 + 我的默认助理 + 对方 + 对方的默认助理」的双人会话——
 * 即会话里 owner 侧 agent.id === myAgentId（我的默认助理），且对方侧 agent.id === friendAgentId
 * （对方的默认助理），且是单聊（isGroup=0）。群聊/数字员工会话一律不选；
 * 没有匹配的会话返回 null（调用方走创建会话分支）。
 * @param {object[]} convs [{conversationId, isGroup, ownerAgentId, friendAgentId}]
 * @param {string} myAgentId 我的默认助理 agent.id
 * @param {string} friendAgentId 对方的默认助理 agent.id
 */
function pickConversation(convs, myAgentId, friendAgentId) {
  if (!Array.isArray(convs) || !convs.length) return null;
  return convs.find((c) =>
    !c.isGroup &&
    String(c.ownerAgentId) === String(myAgentId) &&
    String(c.friendAgentId) === String(friendAgentId)
  ) || null;
}

/** 通知文案：发送者昵称 + 想法全文 + 分享页链接（有则附在末尾） */
function makeNotifyText(senderName, text, pageUrl) {
  const from = (senderName && String(senderName).trim()) || '你的朋友';
  const base = '【灵感笔记】' + from + ' 在灵感笔记 @了你：\n\n' + String(text == null ? '' : text);
  const url = pageUrl && String(pageUrl).trim();
  if (!url) return base;
  return base + '\n\n查看完整笔记：' + url;
}

/**
 * 转发文案（用户 2026-12-17 定稿）：正文 + 「转发自 XXX 的灵感笔记，查看完整笔记：<URL>」。
 * 与 @ 通知文案的区别：不带「【灵感笔记】XXX 在灵感笔记 @了你：」前缀（转发不是 @ 提及），
 * 结尾改成「转发自 XXX 的灵感笔记」引出分享页链接；无链接时只留前半句。
 * @param {string} senderName 转发人昵称
 * @param {string} text 笔记全文
 * @param {string} [pageUrl] 分享页 URL
 */
function makeShareText(senderName, text, pageUrl) {
  const from = (senderName && String(senderName).trim()) || '我';
  const body = String(text == null ? '' : text);
  const url = pageUrl && String(pageUrl).trim();
  const tail = '转发自' + from + '的灵感笔记' + (url ? '，查看完整笔记：' + url : '');
  if (!body.trim()) return tail;
  return body + '\n\n' + tail;
}

module.exports = {
  QzCli,
  extractMentions,
  isEmailAt,
  resolveMentions,
  pickConversation,
  makeNotifyText,
  makeShareText,
  sortContactsByLastActive,
  attachAgentTitles,
  // 转发到会话：会话项解析 / 搜索过滤（纯函数，单测覆盖）
  toConversationItem,
  parseConversationProfiles,
  filterConversations,
  normalizeSearchConversations,
  compareConversationTs,
  toPublicConversation,
  bundledCliEntry,
  stripAnsi,
  extractQrBlock,
  cliErrorMessage
};
