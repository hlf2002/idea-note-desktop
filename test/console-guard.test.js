'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const {
  PIPE_ERROR_CODES,
  isPipeError,
  guardStream,
  wrapConsole,
  installConsoleGuard
} = require('../qz/console-guard');

test('isPipeError 只认断管类错误', () => {
  for (const code of PIPE_ERROR_CODES) {
    const err = new Error('boom');
    err.code = code;
    assert.equal(isPipeError(err), true, code + ' 应被视为断管');
  }
  // 只有 message 没有 code（真实 EPIPE 在部分链路上是这样）
  assert.equal(isPipeError(new Error('write EPIPE')), true);
  // 无关错误不得被吞
  const other = new Error('write ECONNRESET');
  other.code = 'ECONNRESET';
  assert.equal(isPipeError(other), false);
  assert.equal(isPipeError(new TypeError('x')), false);
  assert.equal(isPipeError(null), false);
  assert.equal(isPipeError(undefined), false);
  assert.equal(isPipeError('EPIPE'), false);
});

test('guardStream 吞掉 EPIPE、保留其它错误、幂等', () => {
  const s = new EventEmitter();
  assert.equal(guardStream(s), true);
  // 幂等：重复挂载不新增监听
  assert.equal(guardStream(s), false);
  assert.equal(s.listenerCount('error'), 1);

  // 断管错误被吞（不抛）
  const epipe = new Error('write EPIPE');
  epipe.code = 'EPIPE';
  assert.doesNotThrow(() => s.emit('error', epipe));
  assert.equal(s.__ideaNotePipeBroken, true);

  // 非断管错误照旧上抛（保持原有未捕获语义）
  const other = new Error('disk gone');
  other.code = 'EIO';
  assert.throws(() => s.emit('error', other), /disk gone/);
});

test('guardStream 对非法输入返回 false', () => {
  assert.equal(guardStream(null), false);
  assert.equal(guardStream({}), false);
});

test('wrapConsole 吞同步 EPIPE、保留其它抛错、幂等', () => {
  const calls = [];
  const fake = {
    log(...args) {
      calls.push(['log', args]);
      const err = new Error('write EPIPE');
      err.code = 'EPIPE';
      throw err;
    },
    warn(...args) {
      calls.push(['warn', args]);
      throw new TypeError('real bug');
    },
    info(...args) { calls.push(['info', args]); return 'ok'; }
  };
  assert.equal(wrapConsole(fake), true);
  assert.equal(wrapConsole(fake), false, '重复包装应为 no-op');
  assert.equal(fake.__ideaNoteSafeConsole, true);

  // EPIPE 被吞，返回 undefined，参数仍透传给原方法
  assert.equal(fake.log('a', 1), undefined);
  assert.deepEqual(calls[0], ['log', ['a', 1]]);

  // 非断管错误照旧抛
  assert.throws(() => fake.warn('x'), /real bug/);

  // 正常返回值不被改写
  assert.equal(fake.info('y'), 'ok');
});

test('installConsoleGuard 两层都装上且幂等', () => {
  const out = new EventEmitter();
  const err = new EventEmitter();
  const fakeConsole = { log() {} };
  const first = installConsoleGuard({ streams: [out, err], console: fakeConsole });
  assert.equal(first.guardedStreams, 2);
  assert.equal(first.wrappedConsole, true);

  const second = installConsoleGuard({ streams: [out, err], console: fakeConsole });
  assert.equal(second.guardedStreams, 0, '重复调用不应重复注册');
  assert.equal(second.wrappedConsole, false);

  const e = new Error('write EPIPE');
  e.code = 'EPIPE';
  assert.doesNotThrow(() => out.emit('error', e));
  assert.doesNotThrow(() => err.emit('error', e));
});

test('installConsoleGuard 跳过不存在的流', () => {
  const r = installConsoleGuard({ streams: [null, undefined], console: {} });
  assert.equal(r.guardedStreams, 0);
  assert.equal(r.wrappedConsole, false);
});
