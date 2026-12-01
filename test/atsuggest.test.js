/**
 * atsuggest.test.js —— @联系人联想纯函数单元测试（detectAtQuery / filterContacts）
 * 运行：npm test
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { detectAtQuery, filterContacts, limitContacts, linkTypeLabel, invalidateAll, mentionNamesIn, isEmailAt } = require('../renderer/atsuggest');

// ============ detectAtQuery ============
test('detectAtQuery: 行首 @ 后中文昵称', () => {
  assert.deepStrictEqual(detectAtQuery('@施展 你好', 3), { query: '施展', start: 0 });
});

test('detectAtQuery: 空白后的 @', () => {
  assert.deepStrictEqual(detectAtQuery('今天 @Pitt 确认', 8), { query: 'Pitt', start: 3 });
});

test('detectAtQuery: 刚输入 @ 显示全部', () => {
  assert.deepStrictEqual(detectAtQuery('你好 @', 4), { query: '', start: 3 });
});

test('detectAtQuery: 邮箱 a@b 也进入输入态（紧贴文字即可触发，邮箱误弹是有意接受）', () => {
  assert.deepStrictEqual(detectAtQuery('a@b.com', 5), { query: 'b.c', start: 1 });
});

test('detectAtQuery: 紧贴中文文字直接输入 @ 也触发（用户 2026-12-01 要求）', () => {
  // 「讨论@Pitt」不再被当成邮箱而拒绝；用户不必先敲空格
  assert.deepStrictEqual(detectAtQuery('讨论@Pitt', 7), { query: 'Pitt', start: 2 });
  assert.deepStrictEqual(detectAtQuery('你好@', 3), { query: '', start: 2 });
  assert.deepStrictEqual(detectAtQuery('今天想找@施展确认', 7), { query: '施展', start: 4 });
});

test('detectAtQuery: 标签后空格 @ 仍可触发（@ 独立成词）', () => {
  assert.deepStrictEqual(detectAtQuery('#标签 @', 5), { query: '', start: 4 });
});

test('detectAtQuery: 光标在 @ 输入态之外不触发', () => {
  assert.strictEqual(detectAtQuery('@Pitt 结束', 7), null);
  assert.strictEqual(detectAtQuery('普通文本', 2), null);
  assert.strictEqual(detectAtQuery('', 0), null);
  assert.strictEqual(detectAtQuery(null, 0), null);
});

test('detectAtQuery: 中文标点中断 @ 输入态', () => {
  // "今天 @施展。" 光标停在句号后：不再处于输入态
  assert.strictEqual(detectAtQuery('今天 @施展。', 7), null);
});

// ============ mentionNamesIn / isEmailAt（与 qz/cli.js extractMentions 同一套规则） ============
test('mentionNamesIn: 紧贴文字也算提及', () => {
  assert.deepStrictEqual(mentionNamesIn('讨论@Pitt 定一下'), ['Pitt']);
  assert.deepStrictEqual(mentionNamesIn('@施展 你好'), ['施展']);
  assert.deepStrictEqual(mentionNamesIn('hi@Pitt 看下'), ['Pitt']);
});

test('mentionNamesIn: 邮箱地址不算提及', () => {
  assert.deepStrictEqual(mentionNamesIn('邮件 a@b.com 不算'), []);
  assert.deepStrictEqual(mentionNamesIn('发到 test@example.com 抄送'), []);
});

test('mentionNamesIn: 空白/标点分隔、非字符串', () => {
  assert.deepStrictEqual(mentionNamesIn('@a 和 @b 还有 @a'), ['a', 'b', 'a']);
  assert.deepStrictEqual(mentionNamesIn('@a，你好'), ['a']);
  assert.deepStrictEqual(mentionNamesIn(null), []);
});

test('isEmailAt: 只认 name.tld 形态', () => {
  assert.strictEqual(isEmailAt('a@b.com', 1), true);
  assert.strictEqual(isEmailAt('hi@Pitt', 2), false);
  assert.strictEqual(isEmailAt('你好@张三', 2), false);
  assert.strictEqual(isEmailAt('@Pitt', 0), false);
});

// ============ filterContacts ============
const CONTACTS = [
  { uid: 'u1', nickname: '施展', remark: '老施' },
  { uid: 'u2', nickname: 'Pitt', remark: '' },
  { uid: 'u3', nickname: '李超然', remark: '超然' }
];

test('filterContacts: 空 query 返回全部（保持顺序）', () => {
  assert.strictEqual(filterContacts(CONTACTS, '').length, 3);
});

test('filterContacts: 按昵称子串匹配', () => {
  const r = filterContacts(CONTACTS, '施');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].uid, 'u1');
});

test('filterContacts: 按备注匹配', () => {
  const r = filterContacts(CONTACTS, '老施');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].uid, 'u1');
});

test('filterContacts: 忽略大小写', () => {
  const r = filterContacts(CONTACTS, 'pitt');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].uid, 'u2');
});

test('filterContacts: 无匹配返回空数组', () => {
  assert.deepStrictEqual(filterContacts(CONTACTS, '不存在'), []);
});

test('filterContacts: 非法输入', () => {
  assert.deepStrictEqual(filterContacts(null, 'a'), []);
  assert.deepStrictEqual(filterContacts([], 'a'), []);
});

// ============ limitContacts（@ 下拉菜单项上限 20） ============
test('limitContacts: 超过 20 条截断为 20', () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ uid: 'u' + i, nickname: 'N' + i }));
  const r = limitContacts(many);
  assert.strictEqual(r.length, 20);
  assert.strictEqual(r[0].uid, 'u0');
  assert.strictEqual(r[19].uid, 'u19'); // 保留前 20 条（按排序截断）
});

test('limitContacts: 少于 20 返回全部', () => {
  const r = limitContacts(CONTACTS);
  assert.strictEqual(r.length, 3);
  assert.strictEqual(r[0].uid, 'u1');
});

test('limitContacts: 恰好 20 条不截断', () => {
  const exact = Array.from({ length: 20 }, (_, i) => ({ uid: 'u' + i, nickname: 'N' + i }));
  assert.strictEqual(limitContacts(exact).length, 20);
});

test('limitContacts: 非法输入返回空数组', () => {
  assert.deepStrictEqual(limitContacts(null), []);
  assert.deepStrictEqual(limitContacts(undefined), []);
  assert.deepStrictEqual(limitContacts('x'), []);
});

// ============ linkTypeLabel ============
test('linkTypeLabel: 关系映射', () => {
  assert.strictEqual(linkTypeLabel(0), '陌生人');
  assert.strictEqual(linkTypeLabel(1), '家人');
  assert.strictEqual(linkTypeLabel(2), '朋友');
  assert.strictEqual(linkTypeLabel(3), '前同事');
  assert.strictEqual(linkTypeLabel(4), '同学');
  assert.strictEqual(linkTypeLabel(5), '在职同事');
});

test('linkTypeLabel: 未知类型返回空', () => {
  assert.strictEqual(linkTypeLabel(99), '');
  assert.strictEqual(linkTypeLabel(null), '');
  assert.strictEqual(linkTypeLabel(undefined), '');
});

// ============ invalidateAll（qz CLI 登录成功后联系人缓存失效入口） ============
test('invalidateAll: 已导出且无挂载实例时调用不抛错', () => {
  assert.strictEqual(typeof invalidateAll, 'function');
  assert.doesNotThrow(() => invalidateAll());
});
