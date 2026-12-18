'use strict';

/**
 * scripts/qiniu-prune.js 的单测：清理计划（版本排序、保留集、未知对象、保护版本）、
 * 清单版本解析、参数解析、以及 list/delete 的网络层（注入假 fetch，不发真实请求）。
 *
 * 重点锁住「绝不删新版」这条硬约束：任何用例都不允许出现「待删版本 > 保留集中最低版本」。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const prune = require('../scripts/qiniu-prune');

function obj(key, size = 100) {
  return { key: `autoupdates/${key}`, fsize: size };
}

function response(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

// ------------------------------------------------------------ 版本识别与保留策略

test('空列表：没有可删对象', () => {
  const plan = prune.planPrune([], { keepCount: 2 });
  assert.deepEqual(plan.versions, []);
  assert.deepEqual(plan.removeObjects, []);
  assert.deepEqual(plan.keepVersions, []);
  assert.equal(plan.removeBytes, 0);
});

test('版本数不足 keepCount：一个都不删', () => {
  const items = [obj('idea-note-Setup-1.3.7.exe'), obj('idea-note-Setup-1.3.6.exe')];
  const plan = prune.planPrune(items, { keepCount: 2 });
  assert.deepEqual(plan.versions, ['1.3.6', '1.3.7']);
  assert.deepEqual(plan.removeVersions, []);
  assert.deepEqual(plan.removeObjects, []);
});

test('keep=2：只删最旧版本的整组对象，同版本对象不拆散', () => {
  const items = [
    obj('idea-note-Setup-1.3.7.exe', 10),
    obj('idea-note-Setup-1.3.7.exe.blockmap', 1),
    obj('idea-note-Setup-1.3.6.exe', 20),
    obj('idea-note-Setup-1.3.6.exe.blockmap', 2),
    obj('idea-note-Setup-1.3.5.exe', 30),
    obj('idea-note-Setup-1.3.5.exe.blockmap', 3)
  ];
  const plan = prune.planPrune(items, { keepCount: 2 });
  assert.deepEqual(plan.removeVersions, ['1.3.5']);
  assert.deepEqual(
    plan.removeObjects.map((o) => o.key).sort(),
    ['autoupdates/idea-note-Setup-1.3.5.exe', 'autoupdates/idea-note-Setup-1.3.5.exe.blockmap']
  );
  assert.equal(plan.removeBytes, 33);
  assert.equal(plan.totalBytes, 66);
  assert.equal(plan.keptObjects.length, 4);
});

test('版本按数值比较：1.2.15 > 1.2.10 > 1.2.9（不能按字符串排序）', () => {
  const items = [
    obj('idea-note-Setup-1.2.9.exe'),
    obj('idea-note-Setup-1.2.10.exe'),
    obj('idea-note-Setup-1.2.15.exe')
  ];
  const plan = prune.planPrune(items, { keepCount: 2 });
  assert.deepEqual(plan.versions, ['1.2.9', '1.2.10', '1.2.15']);
  assert.deepEqual(plan.keepVersions, ['1.2.10', '1.2.15']);
  assert.deepEqual(plan.removeVersions, ['1.2.9']);
});

test('真实命名全谱：dmg(中文)/zip/blockmap/exe 都能识别出版本', () => {
  const items = [
    obj('灵感笔记-1.3.7.dmg'),
    obj('灵感笔记-1.3.7-arm64.dmg'),
    obj('idea-note-1.3.7-mac.zip'),
    obj('idea-note-1.3.7-mac.zip.blockmap'),
    obj('idea-note-1.3.7-arm64-mac.zip'),
    obj('idea-note-1.3.7-arm64-mac.zip.blockmap'),
    obj('idea-note-1.3.7-win.zip'),
    obj('idea-note-Setup-1.3.7.exe'),
    obj('idea-note-Setup-1.3.7.exe.blockmap')
  ];
  const plan = prune.planPrune(items, { keepCount: 1 });
  assert.deepEqual(plan.unknownKeys, []);
  assert.deepEqual(plan.versions, ['1.3.7']);
  assert.equal(plan.keptObjects.length, 9);
  assert.deepEqual(plan.removeObjects, []);
});

test('latest*.yml 永不进入候选集；无版本对象一律保留', () => {
  const items = [
    obj('latest.yml', 347),
    obj('latest-mac.yml', 821),
    obj('README.txt', 10),
    obj('idea-note-Setup-1.3.7.exe', 10),
    obj('idea-note-Setup-1.3.6.exe', 10),
    obj('idea-note-Setup-1.3.5.exe', 10)
  ];
  const plan = prune.planPrune(items, { keepCount: 1 });
  const removeKeys = plan.removeObjects.map((o) => o.key);
  assert.equal(removeKeys.some((k) => k.includes('latest')), false);
  assert.equal(removeKeys.some((k) => k.endsWith('README.txt')), false);
  assert.deepEqual(plan.unknownKeys.sort(), [
    'autoupdates/README.txt',
    'autoupdates/latest-mac.yml',
    'autoupdates/latest.yml'
  ]);
  assert.deepEqual(plan.removeVersions, ['1.3.5', '1.3.6']);
});

test('清单/指定版本进入保留集：即使不是最新也会被保住', () => {
  const items = [
    obj('idea-note-Setup-1.3.7.exe'),
    obj('idea-note-Setup-1.3.6.exe'),
    obj('idea-note-Setup-1.3.5.exe'),
    obj('idea-note-Setup-1.3.4.exe')
  ];
  const plan = prune.planPrune(items, { keepCount: 1, protectVersions: ['1.3.4'] });
  assert.deepEqual(plan.keepVersions, ['1.3.4', '1.3.7']);
  assert.deepEqual(plan.removeVersions, ['1.3.5', '1.3.6']);
});

test('非法的保护版本被忽略，不影响保留集', () => {
  const items = [obj('idea-note-Setup-1.3.7.exe'), obj('idea-note-Setup-1.3.6.exe')];
  const plan = prune.planPrune(items, { keepCount: 1, protectVersions: ['', 'latest', 'abc', null] });
  assert.deepEqual(plan.keepVersions, ['1.3.7']);
  assert.deepEqual(plan.removeVersions, ['1.3.6']);
});

test('keepCount 非法值回落到默认 2', () => {
  const items = [
    obj('idea-note-Setup-1.3.7.exe'),
    obj('idea-note-Setup-1.3.6.exe'),
    obj('idea-note-Setup-1.3.5.exe')
  ];
  const plan = prune.planPrune(items, { keepCount: 'abc' });
  assert.deepEqual(plan.keepVersions, ['1.3.6', '1.3.7']);
  assert.deepEqual(plan.removeVersions, ['1.3.5']);
});

test('planPrune 不修改入参', () => {
  const items = [obj('idea-note-Setup-1.3.7.exe'), obj('idea-note-Setup-1.3.6.exe')];
  const snapshot = JSON.stringify(items);
  prune.planPrune(items, { keepCount: 1 });
  assert.equal(JSON.stringify(items), snapshot);
});

test('硬约束：删除集合不得包含保留集内的任何版本，最高版本永不删', () => {
  const items = [];
  for (const v of ['1.2.4', '1.2.9', '1.2.10', '1.3.0', '1.3.7']) {
    items.push(obj(`idea-note-Setup-${v}.exe`, 1));
    items.push(obj(`idea-note-Setup-${v}.exe.blockmap`, 1));
  }
  const plan = prune.planPrune(items, { keepCount: 2 });
  for (const v of plan.removeVersions) {
    assert.equal(plan.keepVersions.includes(v), false, `${v} 在保留集里却被列入删除`);
  }
  const maxVersion = plan.versions[plan.versions.length - 1];
  assert.equal(plan.removeVersions.includes(maxVersion), false);
  // 最高 2 个版本必须都保留
  assert.deepEqual(plan.keepVersions, ['1.3.0', '1.3.7']);
});

// ------------------------------------------------------------ 清单解析

test('parseManifestVersion 取 version 行，取不到返回 null', () => {
  assert.equal(prune.parseManifestVersion('version: 1.3.7\nfiles:\n  - url: x\n'), '1.3.7');
  assert.equal(prune.parseManifestVersion('version: "1.3.7"\n'), '1.3.7');
  assert.equal(prune.parseManifestVersion('files:\n  - url: x\n'), null);
  assert.equal(prune.parseManifestVersion('version: latest\n'), null);
  assert.equal(prune.parseManifestVersion(''), null);
});

// ------------------------------------------------------------ 参数解析

test('parseArgs：默认 dry-run、keep=2', () => {
  const opts = prune.parseArgs([]);
  assert.equal(opts.apply, false);
  assert.equal(opts.keep, 2);
  assert.deepEqual(opts.protect, []);
  assert.equal(opts.json, false);
});

test('parseArgs：--apply / --keep / --protect / --prefix', () => {
  const opts = prune.parseArgs(['--apply', '--keep', '3', '--protect', '1.2.15,1.2.14', '--prefix', 'autoupdates/']);
  assert.equal(opts.apply, true);
  assert.equal(opts.keep, 3);
  assert.deepEqual(opts.protect, ['1.2.15', '1.2.14']);
  assert.equal(opts.prefix, 'autoupdates/');
});

test('parseArgs：--keep=abc 回落默认 2；未知参数抛错', () => {
  assert.equal(prune.parseArgs(['--keep=abc']).keep, 2);
  assert.throws(() => prune.parseArgs(['--nope']), /未知参数/);
});

// ------------------------------------------------------------ 网络层（假 fetch）

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers });
    for (const [match, handler] of routes) {
      if (String(url).includes(match)) return handler(url, init);
    }
    return response(404, { error: 'no route' });
  };
  impl.calls = calls;
  return impl;
}

const CFG = {
  accessKey: 'AK_test',
  secretKey: 'SK_test',
  bucket: 'res-7373',
  prefix: 'autoupdates/',
  rsHost: 'https://rs.qiniu.com'
};

test('listObjects：POST /list 带签名，分页拼接 marker', async () => {
  const fetchImpl = fakeFetch([
    ['marker=m2', () => response(200, { items: [{ key: 'autoupdates/b.exe', fsize: 2 }] })],
    ['/list?', (url) => {
      assert.match(url, /bucket=res-7373/);
      assert.match(url, /prefix=autoupdates%2F/);
      return response(200, { items: [{ key: 'autoupdates/a.exe', fsize: 1 }], marker: 'm2' });
    }]
  ]);
  const items = await prune.listObjects({ cfg: CFG, prefix: 'autoupdates/', fetchImpl });
  assert.deepEqual(items.map((it) => it.key), ['autoupdates/a.exe', 'autoupdates/b.exe']);
  assert.equal(fetchImpl.calls[0].method, 'POST');
  assert.match(fetchImpl.calls[0].headers.Authorization, /^QBox AK_test:/);
});

test('listObjects：HTTP 失败抛 PruneError', async () => {
  const fetchImpl = fakeFetch([['/list?', () => response(401, { error: 'bad token' })]]);
  await assert.rejects(() => prune.listObjects({ cfg: CFG, prefix: 'autoupdates/', fetchImpl }), /列举对象失败/);
});

test('deleteObject：命中 612/不存在视为幂等成功，其他错误抛出', async () => {
  const ok = fakeFetch([['/delete/', () => response(200, {})]]);
  await prune.deleteObject({ cfg: CFG, key: 'autoupdates/a.exe', fetchImpl: ok });
  assert.match(ok.calls[0].url, /https:\/\/rs\.qiniu\.com\/delete\//);

  const gone = fakeFetch([['/delete/', () => response(612, 'no such file or directory')]]);
  await prune.deleteObject({ cfg: CFG, key: 'autoupdates/a.exe', fetchImpl: gone });

  const err = fakeFetch([['/delete/', () => response(403, 'denied')]]);
  await assert.rejects(() => prune.deleteObject({ cfg: CFG, key: 'autoupdates/a.exe', fetchImpl: err }), /删除 .* 失败/);
});

test('fetchManifestVersions：两端清单取版本，失败只记 note', async () => {
  const fetchImpl = fakeFetch([
    ['latest-mac.yml', () => response(200, 'version: 1.3.7\nfiles: []\n')],
    ['latest.yml', () => response(200, 'version: 1.3.7\n')]
  ]);
  const got = await prune.fetchManifestVersions({ fetchImpl, urls: ['https://x/latest.yml', 'https://x/latest-mac.yml'] });
  assert.deepEqual(got.versions, ['1.3.7', '1.3.7']);
  assert.deepEqual(got.notes, []);

  const broken = fakeFetch([['latest.yml', () => response(500, 'boom')]]);
  const bad = await prune.fetchManifestVersions({ fetchImpl: broken, urls: ['https://x/latest.yml'] });
  assert.deepEqual(bad.versions, []);
  assert.match(bad.notes[0], /HTTP 500/);
});

test('loadEnvFile：读取 KEY=VALUE，不覆盖已有变量', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-prune-'));
  const file = path.join(dir, 'qiniu.env');
  fs.writeFileSync(file, '# comment\nQINIU_TEST_A=aaa\nQINIU_TEST_B=bbb\n');
  process.env.QINIU_TEST_A = 'from-env';
  try {
    prune.loadEnvFile(file);
    assert.equal(process.env.QINIU_TEST_A, 'from-env');
    assert.equal(process.env.QINIU_TEST_B, 'bbb');
  } finally {
    delete process.env.QINIU_TEST_A;
    delete process.env.QINIU_TEST_B;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
