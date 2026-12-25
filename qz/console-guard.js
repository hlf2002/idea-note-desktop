/**
 * console-guard.js —— 让日志输出永不因 stdout/stderr 断管而崩溃
 *
 * 背景（2026-12-25 用户报「灵感笔记崩溃了」）：
 *   dev 版常驻托盘后，启动它的终端/父进程被关掉，`process.stdout` 就成了写不通的管道。
 *   此后任何 `console.log` 都会踩 EPIPE：
 *     Error: write EPIPE
 *       at afterWriteDispatched ... at Writable.write ... at console.value ... at console.log
 *       at mirrorAuthFile (app-core.js:69)
 *   没有 `error` 监听时 EventEmitter 会把该错误当未捕获异常抛出 → 主进程直接退出。
 *   实测（`node dist/probe-epipe.js | head -c 40`）：
 *     - 不处理：UNCAUGHT EPIPE，进程被杀
 *     - 只挂 stream error 监听：40 次写失败全部存活，进程正常退出
 *     - 只包装 console：仍崩（错误从 stream 的 error 事件抛出，不经过 console 调用栈）
 *   因此两层都要做：stream 监听（主，事件路径）+ console 包装（同步 throw 路径兜底）。
 *
 * 语义边界：
 *   - 只有「管道已断」类错误被吞（EPIPE / ERR_STREAM_DESTROYED / ERR_STREAM_WRITE_AFTER_END）；
 *     其它 stream 错误与 console 抛错一律按原样抛出，不隐藏真实故障。
 *   - 日志本身是诊断信息，绝不能因为「日志写不出去」杀死应用；业务数据落盘在写日志之前完成。
 */

'use strict';

/** 视为「输出目标已断，可安全忽略」的错误码 */
const PIPE_ERROR_CODES = ['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'];

/**
 * 判断一个错误是否属于「输出管道断开」类，可安全忽略。
 * @param {*} err
 * @returns {boolean}
 */
function isPipeError(err) {
  if (!err || typeof err !== 'object') return false;
  if (PIPE_ERROR_CODES.indexOf(err.code) >= 0) return true;
  // 少数场景只有 message（如 'write EPIPE'）没有 code
  return typeof err.message === 'string' && /write EPIPE/.test(err.message);
}

/**
 * 给可写流挂 error 监听，吞掉断管错误。幂等（重复调用不会重复注册）。
 * 非断管错误仍然抛出，保持「没有监听时的未捕获异常」语义不变。
 * @param {NodeJS.WritableStream} stream
 * @returns {boolean} 本次是否新挂上监听
 */
function guardStream(stream) {
  if (!stream || typeof stream.on !== 'function') return false;
  if (stream.__ideaNotePipeGuarded) return false;
  stream.__ideaNotePipeGuarded = true;
  stream.__ideaNotePipeBroken = false;
  stream.on('error', (err) => {
    if (isPipeError(err)) {
      stream.__ideaNotePipeBroken = true;
      return;
    }
    throw err;
  });
  return true;
}

/** 需要包装的 console 方法 */
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'];

/**
 * 包装 console 方法：同步抛出的断管错误直接吞掉，其它错误照旧上抛。
 * 幂等（重复调用不会叠套多层包装）。
 * @param {object} target 默认 console
 * @returns {boolean} 本次是否发生了包装
 */
function wrapConsole(target) {
  const t = target || console;
  if (!t || t.__ideaNoteSafeConsole) return false;
  let wrapped = 0;
  for (const name of CONSOLE_METHODS) {
    const original = t[name];
    if (typeof original !== 'function') continue;
    t[name] = function safeConsoleMethod(...args) {
      try {
        return original.apply(t, args);
      } catch (err) {
        if (isPipeError(err)) return undefined;
        throw err;
      }
    };
    wrapped += 1;
  }
  if (wrapped > 0) t.__ideaNoteSafeConsole = true;
  return wrapped > 0;
}

/**
 * 安装全局兜底：主进程入口最顶部调用一次（main.js 在 require 业务模块之前）。
 * @param {{streams?: Array, console?: object}} [options]
 * @returns {{guardedStreams: number, wrappedConsole: boolean}}
 */
function installConsoleGuard(options) {
  const opts = options || {};
  const streams = opts.streams || [process.stdout, process.stderr];
  let guardedStreams = 0;
  for (const s of streams) {
    if (guardStream(s)) guardedStreams += 1;
  }
  return { guardedStreams, wrappedConsole: wrapConsole(opts.console || console) };
}

module.exports = {
  PIPE_ERROR_CODES,
  isPipeError,
  guardStream,
  wrapConsole,
  installConsoleGuard
};
