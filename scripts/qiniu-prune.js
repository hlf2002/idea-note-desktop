#!/usr/bin/env node
'use strict';

/**
 * 七牛 Kodo `autoupdates/` 旧版本安装包清理（定时任务的执行体）。
 *
 * 用法：
 *   node scripts/qiniu-prune.js --dry-run              # 只体检，打印将删除的清单（默认）
 *   node scripts/qiniu-prune.js --apply                # 真删（保留最新 2 个版本）
 *   node scripts/qiniu-prune.js --apply --keep 3       # 保留最新 3 个版本
 *   node scripts/qiniu-prune.js --dry-run --json       # 机器可读摘要
 *
 * 安全设计（「绝不删新版」是硬约束，改动前先读这一段）：
 *   1. 只处理 `autoupdates/` 前缀下、且能被 `cleanup-artifacts.extractVersion()`
 *      识别出版本号的安装包类对象（.dmg/.zip/.exe/.blockmap 等）。
 *      `latest*.yml`、`builder-*.yml`、日志、解析不出版本号的对象一律**不在候选集**。
 *   2. 保留集合 = 「版本号最高的 keepCount 个版本」∪「线上更新清单声明的版本」∪ `--protect` 指定版本。
 *      只有版本号**严格低于**保留集合中最低版本的版本才会被删 —— 同版本内的所有对象整组保留。
 *   3. 清单版本优先取客户端真实 feed（ideanote.7373.com.cn/autoupdates/latest*.yml）；
 *      拉不到时退回「七牛内最高版本」，仍然保留最新 keepCount 个 → 不会误删。
 *   4. 默认 dry-run，必须显式 `--apply` 才发删除请求；待删对象数超过阈值（默认 400）直接中止，
 *      防「桶被换/前缀配错」导致大批量误删。
 *   5. 删除后重新 list 复核：保留的对象必须都还在、被删的对象必须都消失，否则以非 0 退出。
 *
 * 凭据来源（与 qiniu-upload.js 一致，优先级从高到低）：
 *   环境变量 QINIU_ACCESS_KEY / QINIU_SECRET_KEY / QINIU_BUCKET
 *   > `--env <file>` 指定的 env 文件 > 默认 ~/.hermes/profiles/ideanote-rd/secrets/qiniu.env
 *   > .release.config.json 的 qiniu 段
 *
 * 退出码：0 成功（含「无需清理」）；1 执行/复核失败；2 参数或配置错误。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const up = require('./qiniu-upload');
const ca = require('./cleanup-artifacts');

const LIST_HOST = 'https://rsf.qiniu.com';
const MANIFEST_URLS = [
  'https://ideanote.7373.com.cn/autoupdates/latest.yml',
  'https://ideanote.7373.com.cn/autoupdates/latest-mac.yml'
];
const DEFAULT_KEEP = 2;
const DEFAULT_MAX_DELETE = 400;
const DEFAULT_ENV_FILE = path.join(os.homedir(), '.hermes/profiles/ideanote-rd/secrets/qiniu.env');
const LIST_TIMEOUT_MS = 30000;
const DELETE_TIMEOUT_MS = 30000;

class PruneError extends Error {}

// ---------------------------------------------------------------- 纯函数（可单测）

/**
 * 计算清理计划。纯函数：不触网、不改入参。
 * @param {Array<{key:string, fsize?:number, hash?:string}>} items 七牛 list 结果
 * @returns {{
 *   versions: string[], keepVersions: string[], removeVersions: string[],
 *   removeObjects: Array<{key:string,fsize:number,version:string}>,
 *   keptObjects: Array<{key:string,fsize:number,version:string}>,
 *   unknownKeys: string[],
 *   removeBytes: number, totalBytes: number
 * }}
 */
function planPrune(items, { keepCount = DEFAULT_KEEP, protectVersions = [] } = {}) {
  const groups = new Map(); // version -> [{key, fsize, version}]
  const unknownKeys = [];

  for (const item of Array.isArray(items) ? items : []) {
    const key = String((item && item.key) || '');
    if (!key) continue;
    const fsize = Number.isFinite(Number(item.fsize)) ? Number(item.fsize) : 0;
    const version = ca.extractVersion(path.basename(key));
    if (!version) {
      unknownKeys.push(key);
      continue;
    }
    if (!groups.has(version)) groups.set(version, []);
    groups.get(version).push({ key, fsize, version });
  }

  const versions = [...groups.keys()].sort(ca.compareSemver);
  const keepN = Math.max(1, Math.floor(Number(keepCount)) || DEFAULT_KEEP);

  const keepVersions = new Set(versions.slice(Math.max(0, versions.length - keepN)));
  for (const raw of Array.isArray(protectVersions) ? protectVersions : []) {
    const value = String(raw == null ? '' : raw).trim();
    if (value && ca.parseSemver(value)) keepVersions.add(value);
  }

  const sortedKeep = [...keepVersions].sort(ca.compareSemver);

  const removeVersions = [];
  const removeObjects = [];
  const keptObjects = [];
  let totalBytes = 0;
  let removeBytes = 0;

  for (const version of versions) {
    const objects = groups.get(version);
    // 精确 membership：只有「落在保留集内」的版本被保留，其余整组删除。
    // 最高 keepN 个版本必然在 keepVersions 里（上文 slice 保证），所以新版永不进入删除集合。
    const drop = !keepVersions.has(version);
    for (const obj of objects) {
      totalBytes += obj.fsize;
      if (drop) {
        removeBytes += obj.fsize;
        removeObjects.push(obj);
      } else {
        keptObjects.push(obj);
      }
    }
    if (drop) removeVersions.push(version);
  }

  return {
    versions,
    keepVersions: sortedKeep,
    removeVersions,
    removeObjects,
    keptObjects,
    unknownKeys,
    removeBytes,
    totalBytes
  };
}

/** 从 electron-updater 清单文本里取 version（取不到返回 null） */
function parseManifestVersion(text) {
  const m = /^\s*version:\s*['"]?([0-9][0-9A-Za-z.+-]*)['"]?\s*$/m.exec(String(text || ''));
  if (!m) return null;
  return ca.parseSemver(m[1]) ? m[1] : null;
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    keep: DEFAULT_KEEP,
    protect: [],
    prefix: '',
    envFile: DEFAULT_ENV_FILE,
    json: false,
    noManifest: false,
    maxDelete: DEFAULT_MAX_DELETE,
    help: false
  };
  const list = Array.isArray(argv) ? argv.slice() : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--no-manifest') opts.noManifest = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--keep') opts.keep = Number(list[++i]);
    else if (arg.startsWith('--keep=')) opts.keep = Number(arg.slice(7));
    else if (arg === '--protect') opts.protect.push(...String(list[++i] || '').split(','));
    else if (arg.startsWith('--protect=')) opts.protect.push(...arg.slice(10).split(','));
    else if (arg === '--prefix') opts.prefix = String(list[++i] || '');
    else if (arg.startsWith('--prefix=')) opts.prefix = arg.slice(9);
    else if (arg === '--env') opts.envFile = String(list[++i] || '');
    else if (arg.startsWith('--env=')) opts.envFile = arg.slice(6);
    else if (arg === '--max-delete') opts.maxDelete = Number(list[++i]);
    else if (arg.startsWith('--max-delete=')) opts.maxDelete = Number(arg.slice(13));
    else throw new PruneError(`未知参数：${arg}`);
  }
  opts.keep = Math.max(1, Math.floor(Number(opts.keep)) || DEFAULT_KEEP);
  opts.maxDelete = Math.max(1, Math.floor(Number(opts.maxDelete)) || DEFAULT_MAX_DELETE);
  opts.protect = opts.protect.map((v) => String(v).trim()).filter(Boolean);
  return opts;
}

// ---------------------------------------------------------------- 七牛操作

/** 把 KEY=VALUE 形式的 env 文件读进 process.env（已存在的变量不覆盖） */
function loadEnvFile(file) {
  if (!file || !fs.existsSync(file)) return false;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const idx = s.indexOf('=');
    if (idx <= 0) continue;
    const key = s.slice(0, idx).trim();
    const value = s.slice(idx + 1).trim();
    if (key && process.env[key] == null) process.env[key] = value;
  }
  return true;
}

async function listObjects({ cfg, prefix, fetchImpl = globalThis.fetch }) {
  const items = [];
  let marker = '';
  for (let page = 0; page < 100; page += 1) {
    const query =
      `/list?bucket=${encodeURIComponent(cfg.bucket)}&prefix=${encodeURIComponent(prefix)}&limit=1000` +
      (marker ? `&marker=${encodeURIComponent(marker)}` : '');
    const res = await fetchImpl(LIST_HOST + query, {
      method: 'POST',
      headers: { Authorization: up.managementToken({ ...cfg, path: query }) },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS)
    });
    const text = await res.text();
    if (!res.ok) throw new PruneError(`列举对象失败 HTTP ${res.status}：${text.slice(0, 300)}`);
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new PruneError(`列举对象返回非 JSON：${text.slice(0, 300)}`);
    }
    for (const it of data.items || []) items.push(it);
    if (!data.marker) return items;
    marker = data.marker;
  }
  throw new PruneError('列举对象分页超过 100 页，已中止');
}

async function deleteObject({ cfg, key, fetchImpl = globalThis.fetch }) {
  const requestPath = `/delete/${up.encodedEntry(cfg.bucket, key)}`;
  const res = await fetchImpl(cfg.rsHost + requestPath, {
    method: 'POST',
    headers: { Authorization: up.managementToken({ ...cfg, path: requestPath }) },
    signal: AbortSignal.timeout(DELETE_TIMEOUT_MS)
  });
  if (res.ok) return;
  const text = await res.text();
  // 已不存在视为成功（幂等）
  if (res.status === 612 || /no such file|not found/i.test(text)) return;
  throw new PruneError(`删除 ${key} 失败 HTTP ${res.status}：${text.slice(0, 200)}`);
}

async function fetchManifestVersions({ fetchImpl = globalThis.fetch, urls = MANIFEST_URLS } = {}) {
  const versions = [];
  const notes = [];
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        notes.push(`${url} → HTTP ${res.status}`);
        continue;
      }
      const version = parseManifestVersion(await res.text());
      if (version) versions.push(version);
      else notes.push(`${url} → 未解析到 version`);
    } catch (e) {
      notes.push(`${url} → ${e && e.message ? e.message : e}`);
    }
  }
  return { versions, notes };
}

// ---------------------------------------------------------------- 主流程

function say(msg) {
  process.stdout.write(`${msg}\n`);
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    say('用法: node scripts/qiniu-prune.js [--apply] [--keep N] [--protect v1,v2] [--prefix p/] [--env file] [--json]');
    return 0;
  }

  const envLoaded = loadEnvFile(opts.envFile);
  const cfg = up.resolveConfig();
  const prefix = up.normalizePrefix(opts.prefix || cfg.prefix);

  const manifest = opts.noManifest
    ? { versions: [], notes: ['已用 --no-manifest 跳过'] }
    : await fetchManifestVersions();
  const protectVersions = [...manifest.versions, ...opts.protect];

  const items = await listObjects({ cfg, prefix });
  const plan = planPrune(items, { keepCount: opts.keep, protectVersions });

  const human = (bytes) => `${ca.formatBytes(bytes)}（${bytes} 字节）`;
  const summary = {
    prefix,
    bucket: cfg.bucket,
    apply: opts.apply,
    keepCount: opts.keep,
    envFile: envLoaded ? opts.envFile : '（未找到，用环境变量）',
    manifestVersions: manifest.versions,
    manifestNotes: manifest.notes,
    protectVersions: opts.protect,
    totalObjects: items.length,
    versions: plan.versions,
    keepVersions: plan.keepVersions,
    removeVersions: plan.removeVersions,
    removeObjectCount: plan.removeObjects.length,
    removeBytes: plan.removeBytes,
    unknownCount: plan.unknownKeys.length,
    deleted: [],
    failures: [],
    verified: null
  };

  if (!opts.json) {
    if (!plan.removeObjects.length) {
      // 无事可做时只留一行（每周定时回执不该刷屏）
      say(
        `[qiniu-prune] 无需清理：${prefix} 共 ${items.length} 个对象，版本 ${plan.versions.join(', ') || '（无）'}` +
          `，保留 keep=${opts.keep}`
      );
    } else {
      say(`[qiniu-prune] 桶=${cfg.bucket} 前缀=${prefix} 模式=${opts.apply ? 'APPLY（真删）' : 'DRY-RUN（不删）'}`);
      say(`[qiniu-prune] 对象 ${items.length} 个，版本 ${plan.versions.length} 个：${plan.versions.join(', ')}`);
      say(`[qiniu-prune] 清单版本：${manifest.versions.join(', ') || '未取到'}${manifest.notes.length ? ' | ' + manifest.notes.join('; ') : ''}`);
      say(`[qiniu-prune] 保留版本（最新 ${opts.keep} 个 + 清单/指定版本）：${plan.keepVersions.join(', ') || '（无）'}`);
      say(`[qiniu-prune] 待删版本 ${plan.removeVersions.length} 个 / 对象 ${plan.removeObjects.length} 个 / ${human(plan.removeBytes)}`);
      if (plan.unknownKeys.length) {
        say(`[qiniu-prune] 未识别对象 ${plan.unknownKeys.length} 个（一律保留）：${plan.unknownKeys.join(', ')}`);
      }
    }
  }

  if (!plan.keepVersions.length && plan.removeObjects.length) {
    throw new PruneError('保留集合为空但存在待删对象，已中止（安全闸门）');
  }
  if (plan.removeObjects.length > opts.maxDelete) {
    throw new PruneError(`待删对象 ${plan.removeObjects.length} 个超过阈值 ${opts.maxDelete}，已中止（安全闸门）`);
  }

  if (!plan.removeObjects.length) {
    if (opts.json) say(JSON.stringify({ ...summary, result: 'nothing-to-prune' }));
    return 0;
  }

  if (!opts.apply) {
    if (opts.json) {
      say(JSON.stringify({ ...summary, result: 'dry-run', removeObjects: plan.removeObjects.map((o) => o.key) }));
    } else {
      for (const obj of plan.removeObjects) say(`  - ${obj.key}  ${obj.version}  ${ca.formatBytes(obj.fsize)}`);
      say('[qiniu-prune] DRY-RUN：未删除任何对象（加 --apply 才真删）');
    }
    return 0;
  }

  const removeKeys = plan.removeObjects.map((o) => o.key);
  const keptKeys = plan.keptObjects.map((o) => o.key);
  for (let i = 0; i < plan.removeObjects.length; i += 1) {
    const obj = plan.removeObjects[i];
    try {
      await deleteObject({ cfg, key: obj.key });
      summary.deleted.push(obj.key);
      if (!opts.json) say(`[qiniu-prune] 已删除 ${i + 1}/${plan.removeObjects.length} ${obj.key}`);
    } catch (e) {
      summary.failures.push({ key: obj.key, error: e && e.message ? e.message : String(e) });
      if (!opts.json) say(`[qiniu-prune] 删除失败 ${obj.key}：${e && e.message ? e.message : e}`);
    }
  }

  // 复核：保留的还在、删掉的没了
  const after = await listObjects({ cfg, prefix });
  const afterKeys = new Set(after.map((it) => String(it.key)));
  const missingKept = keptKeys.filter((k) => !afterKeys.has(k));
  const survivorRemoved = removeKeys.filter((k) => afterKeys.has(k));
  summary.verified = {
    afterCount: after.length,
    missingKept,
    survivorRemoved,
    ok: missingKept.length === 0 && survivorRemoved.length === 0 && summary.failures.length === 0
  };

  if (!opts.json) {
    say(`[qiniu-prune] 复核：剩余对象 ${after.length} 个；保留对象缺失 ${missingKept.length} 个；待删对象残留 ${survivorRemoved.length} 个；删除失败 ${summary.failures.length} 个`);
    if (!summary.verified.ok) {
      say(`[qiniu-prune] 复核未通过：missingKept=${missingKept.join(',') || '无'} survivorRemoved=${survivorRemoved.join(',') || '无'}`);
    } else {
      say(`[qiniu-prune] 完成：删除 ${summary.deleted.length} 个对象，释放 ${ca.formatBytes(plan.removeBytes)}`);
    }
  } else {
    say(JSON.stringify({ ...summary, result: summary.verified.ok ? 'applied' : 'verify-failed' }));
  }

  return summary.verified.ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      process.stderr.write(`[qiniu-prune][ERROR] ${err && err.message ? err.message : err}\n`);
      process.exitCode = err instanceof PruneError ? 2 : 1;
    });
}

module.exports = {
  PruneError,
  DEFAULT_KEEP,
  DEFAULT_MAX_DELETE,
  MANIFEST_URLS,
  planPrune,
  parseManifestVersion,
  parseArgs,
  loadEnvFile,
  listObjects,
  deleteObject,
  fetchManifestVersions,
  main
};
