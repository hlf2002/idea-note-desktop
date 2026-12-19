/**
 * Rust ↔ 线上 JS 的「影子比对」。
 *
 * 用真实缓存（只读）里的全部笔记，同时跑：
 *   · Rust 版 ideanote_core（通过 ideanote-core-cli）
 *   · 桌面端现有实现（renderer/tags.js、qz/cli.js）
 * 逐条比对标签提取、标签/日期/搜索筛选、导出回写，输出差异报告。
 *
 * 只读缓存、不写任何用户数据；报告只含 id 与数量，不含笔记正文。
 *
 * 用法：
 *   node rattle-ideanote/scripts/shadow-compare.js
 *   node rattle-ideanote/scripts/shadow-compare.js --cache <路径> --verbose
 *   node rattle-ideanote/scripts/shadow-compare.js --limit 50       # 只比前 50 条
 *
 * 退出码：0 = 全一致；1 = 有差异；2 = 环境/参数问题。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PROJECT = path.resolve(__dirname, '../..');
const DEFAULT_BIN = path.join(PROJECT, 'rattle-ideanote/rust-core/target/debug/ideanote-core-cli');
const DEFAULT_CACHE = path.join(os.homedir(), 'Library/Application Support/idea-note-local/idea-cache.json');

function parseArgs(argv) {
  const out = { cache: DEFAULT_CACHE, bin: DEFAULT_BIN, limit: 0, verbose: false, out: '' };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--cache') out.cache = argv[++i];
    else if (a === '--bin') out.bin = argv[++i];
    else if (a === '--limit') out.limit = Number(argv[++i]) || 0;
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--verbose') out.verbose = true;
    else {
      console.error('未知参数：' + a);
      process.exit(2);
    }
  }
  return out;
}

const opts = parseArgs(process.argv);
if (!fs.existsSync(opts.bin)) {
  console.error('找不到 Rust 二进制：' + opts.bin + '\n先在 rattle-ideanote/rust-core 跑 cargo build');
  process.exit(2);
}
if (!fs.existsSync(opts.cache)) {
  console.error('找不到缓存文件：' + opts.cache);
  process.exit(2);
}

// 线上实现（直接 require，不是重写）
const Tags = require(path.join(PROJECT, 'renderer/tags.js'));
const cli = require(path.join(PROJECT, 'qz/cli.js'));

const TZ_OFFSET_MINUTES = 480;

// ---------------------------------------------------------------------------
// 数据准备
// ---------------------------------------------------------------------------

const cache = JSON.parse(fs.readFileSync(opts.cache, 'utf8'));
let memos = Array.isArray(cache.memos) ? cache.memos : [];
if (opts.limit > 0) memos = memos.slice(0, opts.limit);

const skipped = memos.filter((m) => !m || typeof m.content !== 'string' || !m.id);
// 真实缓存里的 id 可能是数字：统一成字符串，否则 Map 键与 Rust 输出必然对不上
memos = memos
  .filter((m) => m && typeof m.content === 'string' && m.id)
  .map((m) => ({ ...m, id: String(m.id) }));

function escField(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r?\n/g, '\\n');
}

const tsv = memos.map((m) => `${m.id}\t${Number(m.createdAt) || 0}\t${escField(m.content)}`).join('\n') + '\n';

function runRust(args) {
  return execFileSync(opts.bin, args, { input: tsv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// 解析 `命中 N 条：` + `  [id] 正文`
function parseHits(text) {
  const lines = text.split('\n');
  const header = (lines[0] || '').trim();
  const ids = [];
  for (const line of lines.slice(1)) {
    const m = line.trim().match(/^\[([^\]]+)\]/);
    if (m) ids.push(m[1]);
  }
  return { header, ids };
}

const pad = (n) => String(n).padStart(2, '0');
// 与 renderer/app.js 的 dayKey 逐字一致（app.js 是 IIFE，无法直接 require）
function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// ---------------------------------------------------------------------------
// 比对
// ---------------------------------------------------------------------------

const report = [];
const failures = [];
function check(name, ok, detail) {
  report.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
}

report.push('== 影子比对报告 ==');
report.push('缓存：' + opts.cache);
report.push('笔记：' + memos.length + ' 条' + (skipped.length ? `（跳过 ${skipped.length} 条缺字段）` : ''));
report.push('Rust：' + opts.bin + '（' + fs.statSync(opts.bin).mtime.toISOString() + '）');
report.push('');

// 1. 导出回写逐字节一致（验证转义对称）
const exported = runRust(['export']);
check('导出回写逐字节一致', exported === tsv);

// 2. 统计行（标签一次算好，后面复用，避免 O(标签数×笔记数) 重复提取）
const jsTagsById = new Map(memos.map((m) => [m.id, Tags.extractTags(m.content)]));
const jsTagSet = new Set();
for (const tags of jsTagsById.values()) for (const t of tags) jsTagSet.add(t);
const jsDaySet = new Set(memos.map((m) => dayKey(Number(m.createdAt) || 0)));
const statsLine = runRust(['stats']).split('\n')[0].trim();
const expectStats = `笔记 ${memos.length} 条 / 标签 ${jsTagSet.size} 个 / 有记录 ${jsDaySet.size} 天`;
check('统计行', statsLine === expectStats, statsLine === expectStats ? statsLine : `rust=${statsLine} js=${expectStats}`);

// 3. 逐条标签提取
const rustTags = new Map();
for (const line of runRust(['tags']).split('\n')) {
  if (!line.trim()) continue;
  const [id, joined] = line.split('\t');
  rustTags.set(id, joined ? joined.split('|') : []);
}
const tagDiffs = [];
for (const m of memos) {
  const js = jsTagsById.get(m.id) || [];
  const rs = rustTags.get(m.id) || [];
  if (js.length !== rs.length || js.some((t, i) => t !== rs[i])) {
    tagDiffs.push({ id: m.id, js, rust: rs });
  }
}
check(
  '逐条标签提取',
  tagDiffs.length === 0,
  `${memos.length} 条中不一致 ${tagDiffs.length} 条`
);
if (opts.verbose) {
  for (const d of tagDiffs.slice(0, 10)) report.push(`      #${d.id} js=${JSON.stringify(d.js)} rust=${JSON.stringify(d.rust)}`);
}

// 4. 标签筛选：每个出现过的标签都比命中集合
const allTags = [...jsTagSet].sort();
let tagSelDiffs = 0;
for (const tag of allTags) {
  const jsIds = memos.filter((m) => (jsTagsById.get(m.id) || []).includes(tag)).map((m) => m.id);
  const { ids: rustIds, header } = parseHits(runRust(['tag', tag]));
  const sameCount = header === `命中 ${jsIds.length} 条：`;
  const sameIds = rustIds.length === jsIds.length && rustIds.every((id, i) => id === jsIds[i]);
  if (!sameCount || !sameIds) {
    tagSelDiffs += 1;
    if (opts.verbose && tagSelDiffs <= 10) report.push(`      #${tag} rust=${rustIds.length} js=${jsIds.length}`);
  }
}
check('标签筛选（全部标签）', tagSelDiffs === 0, `${allTags.length} 个标签，不一致 ${tagSelDiffs}`);

// 5. 日期筛选：每个出现过的日期都比命中集合
const allDays = [...jsDaySet].sort();
let daySelDiffs = 0;
for (const day of allDays) {
  const jsIds = memos.filter((m) => dayKey(Number(m.createdAt) || 0) === day).map((m) => m.id);
  const { ids: rustIds, header } = parseHits(runRust(['day', day]));
  const sameCount = header === `命中 ${jsIds.length} 条：`;
  const sameIds = rustIds.length === jsIds.length && rustIds.every((id, i) => id === jsIds[i]);
  if (!sameCount || !sameIds) {
    daySelDiffs += 1;
    if (opts.verbose && daySelDiffs <= 10) report.push(`      #${day} rust=${rustIds.length} js=${jsIds.length}`);
  }
}
check('日期筛选（全部日期）', daySelDiffs === 0, `${allDays.length} 天，不一致 ${daySelDiffs}`);

// 6. 搜索：取每条笔记第一个词（长度 ≥2）做样本，最多 40 个不同词
//    桌面端 app.js 是 `state.search.trim().toLowerCase()` 后做 includes，
//    所以样本不能带空白，比对时也必须 trim（Rust 侧已 trim）。
const queries = [];
const seenQ = new Set();
for (const m of memos) {
  const token = m.content.trim().split(/\s+/)[0] || '';
  if (token.length >= 2 && !seenQ.has(token)) {
    seenQ.add(token);
    queries.push(token);
  }
  if (queries.length >= 40) break;
}
let searchDiffs = 0;
for (const q of queries) {
  const needle = q.trim().toLowerCase();
  const jsIds = memos.filter((m) => m.content.toLowerCase().includes(needle)).map((m) => m.id);
  const { ids: rustIds, header } = parseHits(runRust(['search', q]));
  const sameCount = header === `命中 ${jsIds.length} 条：`;
  const sameIds = rustIds.length === jsIds.length && rustIds.every((id, i) => id === jsIds[i]);
  if (!sameCount || !sameIds) {
    searchDiffs += 1;
    if (opts.verbose && searchDiffs <= 10) {
      report.push(
        `      #${JSON.stringify(q)} rust=${rustIds.length} js=${jsIds.length}` +
          ` rustIds=${JSON.stringify(rustIds.slice(0, 3))} jsIds=${JSON.stringify(jsIds.slice(0, 3))}`
      );
    }
  }
}
check('搜索筛选（抽样）', searchDiffs === 0, `${queries.length} 个词，不一致 ${searchDiffs}`);

// 7. @ 提及：逐条比对（对比线上 extractMentions 的去重语义）
const mentionDiffs = [];
for (const m of memos) {
  const js = [];
  const seen = new Set();
  for (const mention of cli.extractMentions(m.content)) {
    const k = mention.name.toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    js.push(mention.name);
  }
  const rsOut = execFileSync(opts.bin, ['mentions', m.content], { input: '', encoding: 'utf8' });
  const rs = rsOut.trim().replace(/^@ 提及 \d+ 人：/, '');
  const rsList = rs ? rs.split(', ') : [];
  if (js.length !== rsList.length || js.some((n, i) => n !== rsList[i])) {
    mentionDiffs.push({ id: m.id, js, rust: rsList });
  }
}
check('@ 提及（逐条，邮箱排除）', mentionDiffs.length === 0, `${memos.length} 条中不一致 ${mentionDiffs.length} 条`);
if (opts.verbose) {
  for (const d of mentionDiffs.slice(0, 10)) report.push(`      #${d.id} js=${JSON.stringify(d.js)} rust=${JSON.stringify(d.rust)}`);
}

// 8. 附注：服务端下发的 tags 与客户端规则提取的差异（信息项，不计入失败）
let serverTagDiff = 0;
for (const m of memos) {
  if (!Array.isArray(m.tags)) continue;
  const js = (jsTagsById.get(m.id) || []).slice().sort();
  const sv = m.tags.slice().sort();
  if (js.length !== sv.length || js.some((t, i) => t !== sv[i])) serverTagDiff += 1;
}
report.push(`info 服务端 tags 与客户端规则不同：${serverTagDiff} 条（不计入失败，历史数据可能由旧规则产生）`);

report.push('');
report.push('PARITY_PASS=' + (failures.length === 0) + ' checks=' + report.filter((l) => /^(ok|FAIL)/.test(l)).length + ' fail=' + failures.length);
if (failures.length) report.push('FAILED=' + JSON.stringify(failures));

const text = report.join('\n');
console.log(text);
if (opts.out) {
  fs.writeFileSync(opts.out, text + '\n');
  console.log('\n报告已写入 ' + opts.out);
}
process.exit(failures.length === 0 ? 0 : 1);
