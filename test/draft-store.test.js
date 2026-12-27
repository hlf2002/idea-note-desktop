/**
 * draft-store.test.js —— qz/draft-store.js 输入框草稿持久化单测
 * 覆盖：空白判定、读写往返、空白=删除、损坏文件容错、原子写残留、路径规则
 * 运行：npm test
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DraftStore, isEmptyDraft, draftFilePath } = require('../qz/draft-store');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-note-draft-'));
  return { dir, file: draftFilePath(dir), store: new DraftStore({ file: draftFilePath(dir) }) };
}

// ============ isEmptyDraft ============
test('isEmptyDraft: null / undefined / 空串 / 纯空白都算空', () => {
  assert.strictEqual(isEmptyDraft(null), true);
  assert.strictEqual(isEmptyDraft(undefined), true);
  assert.strictEqual(isEmptyDraft(''), true);
  assert.strictEqual(isEmptyDraft('   \n\t '), true);
});

test('isEmptyDraft: 非字符串算空（防 IPC 传对象/数字）', () => {
  assert.strictEqual(isEmptyDraft(123), true);
  assert.strictEqual(isEmptyDraft({ text: 'x' }), true);
  assert.strictEqual(isEmptyDraft(['x']), true);
});

test('isEmptyDraft: 有内容不算空（首尾空白保留判断）', () => {
  assert.strictEqual(isEmptyDraft('a'), false);
  assert.strictEqual(isEmptyDraft('  #标签  '), false);
  assert.strictEqual(isEmptyDraft('\n第二行'), false);
});

// ============ draftFilePath ============
test('draftFilePath: 落在 userData 目录下 composer-draft.json', () => {
  assert.strictEqual(draftFilePath('/tmp/x'), path.join('/tmp/x', 'composer-draft.json'));
});

// ============ 读写往返 ============
test('save → load: 正文原样回读（含换行、标签、@、emoji）', () => {
  const { file, store } = tmpStore();
  const text = '第一行 #灵感\n第二行 @某人 🙂\n\n- 列表项';
  assert.strictEqual(store.save(text), true);
  assert.ok(fs.existsSync(file));
  assert.strictEqual(store.load(), text);
});

test('save: 文件内容为 { text, savedAt } 且 savedAt 是 ISO 时间', () => {
  const { file, store } = tmpStore();
  store.save('草稿');
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(obj.text, '草稿');
  assert.strictEqual(typeof obj.savedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(obj.savedAt)));
});

test('save: 覆盖写（第二次保存替换第一次，不留旧内容）', () => {
  const { file, store } = tmpStore();
  store.save('旧内容');
  store.save('新内容');
  assert.strictEqual(store.load(), '新内容');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).text, '新内容');
});

test('save: 不留 tmp 临时文件（原子写 rename 收尾）', () => {
  const { dir, store } = tmpStore();
  store.save('草稿');
  const left = fs.readdirSync(dir).filter((f) => f.indexOf('.tmp-') !== -1);
  assert.deepStrictEqual(left, []);
});

// ============ 空白 = 删除 ============
test('save 空白：删除已存在的草稿文件并返回 false', () => {
  const { file, store } = tmpStore();
  store.save('要删掉');
  assert.ok(fs.existsSync(file));
  assert.strictEqual(store.save('   '), false);
  assert.strictEqual(fs.existsSync(file), false);
  assert.strictEqual(store.load(), '');
});

test('clear: 文件不存在也算成功（幂等）', () => {
  const { store } = tmpStore();
  assert.strictEqual(store.clear(), true);
  assert.strictEqual(store.clear(), true);
});

// ============ 读盘容错 ============
test('load: 文件不存在返回空串', () => {
  const { store } = tmpStore();
  assert.strictEqual(store.load(), '');
});

test('load: JSON 损坏返回空串，不抛错', () => {
  const { file, store } = tmpStore();
  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
  assert.strictEqual(store.load(), '');
});

test('load: 结构不对（无 text / text 非字符串）返回空串', () => {
  const { file, store } = tmpStore();
  fs.writeFileSync(file, JSON.stringify({ hello: 1 }), 'utf8');
  assert.strictEqual(store.load(), '');
  fs.writeFileSync(file, JSON.stringify({ text: 42 }), 'utf8');
  assert.strictEqual(store.load(), '');
});

test('load: 文件里是纯空白文本按无草稿处理', () => {
  const { file, store } = tmpStore();
  fs.writeFileSync(file, JSON.stringify({ text: '  \n ' }), 'utf8');
  assert.strictEqual(store.load(), '');
});

test('load: 损坏文件可被下一次 save 正常覆盖', () => {
  const { file, store } = tmpStore();
  fs.writeFileSync(file, 'broken', 'utf8');
  store.save('新草稿');
  assert.strictEqual(store.load(), '新草稿');
});

// ============ 目录边界 ============
test('save: 目标目录不存在时自动创建（用户清过 userData 也能写）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-note-draft-'));
  const file = draftFilePath(path.join(root, 'nested', 'dir'));
  const store = new DraftStore({ file });
  assert.strictEqual(store.save('深层目录'), true);
  assert.strictEqual(store.load(), '深层目录');
});

test('构造：缺少 file 参数直接报错（防误用）', () => {
  assert.throws(() => new DraftStore({}), /需要 file/);
});
