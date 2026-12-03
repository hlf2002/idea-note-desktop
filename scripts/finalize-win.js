'use strict';

/**
 * Windows 产物收尾 + 校验（对齐 electron-release 技能 §3.2 的三条断言）：
 *   ① dist/latest.yml 已生成          —— 缺失说明更新链路无从谈起
 *   ② 清单 version == 本次构建版本     —— 不一致客户端不会触发升级
 *   ③ 每个 files[].url 对应产物存在且 sha512/size 配对 —— 否则客户端下载后校验失败
 *
 * 收尾动作与 mac 侧 release.sh 对齐：
 *   - 中文产物改名 ASCII（灵感笔记-Setup-x.y.z.exe → idea-note-Setup-x.y.z.exe）
 *   - 清单 YAML 解析后改写 url（禁止逐行文本替换，见技能铁律 2）
 *   - 逐条校验 sha512 / 字节数
 *
 * 附加断言：
 *   - NSIS 引导 exe 恒为 x86，不对其比对架构；改校验 win-unpacked 载荷的 PE machine 字段
 *     （缺 win-unpacked 时记 SKIP，不得把「没校验」写成通过）
 *   - 签名状态：Windows 宿主上用 PowerShell 查 Authenticode；非 Windows 宿主记 SKIP。
 *     未签名默认 FAIL，--allow-unsigned 显式接受后记 SKIP
 *
 * 用法：
 *   node scripts/finalize-win.js [--dist dist] [--out dist/package-win]
 *        [--expect-version 1.2.3] [--expect-arch x64|arm64]
 *        [--allow-unsigned] [--strict] [--skip-sign]
 *
 * 退出码：0 通过；1 有 FAIL；2 用法错误；3 --strict 下存在 SKIP
 * 产物目录默认 dist/package-win（与 mac 的 dist/package 隔离，避免互相覆盖）。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  asciiName,
  buildRelativeManifest,
  verifyDigests
} = require('./release-manifest');
const { cleanupOldArtifacts } = require('./cleanup-artifacts');

const ROOT = path.resolve(__dirname, '..');

function usage() {
  console.error('用法: node scripts/finalize-win.js [--dist dist] [--out dist/package-win]');
  console.error('                   [--expect-version <v>] [--expect-arch x64|arm64]');
  console.error('                   [--allow-unsigned] [--strict] [--skip-sign]');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    dist: path.join(ROOT, 'dist'),
    out: path.join(ROOT, 'dist', 'package-win'),
    expectVersion: null,
    expectArch: 'x64',
    allowUnsigned: false,
    strict: false,
    skipSign: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dist') opts.dist = path.resolve(argv[++i]);
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--expect-version') opts.expectVersion = argv[++i];
    else if (a === '--expect-arch') opts.expectArch = argv[++i];
    else if (a === '--allow-unsigned') opts.allowUnsigned = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--skip-sign') opts.skipSign = true;
    else usage();
  }
  return opts;
}

const results = [];
function pass(msg) { results.push(['PASS', msg]); console.log('  \u2713 ' + msg); }
function skip(msg) { results.push(['SKIP', msg]); console.log('  ! ' + msg + '（SKIP）'); }
function fail(msg) { results.push(['FAIL', msg]); console.error('  \u2717 ' + msg); }

/** 读 PE 头 machine 字段，判断载荷架构 */
function peMachine(exePath) {
  const fd = fs.openSync(exePath, 'r');
  try {
    const head = Buffer.alloc(64 * 1024);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    if (read < 64 || head.readUInt16LE(0) !== 0x5A4D) throw new Error('不是 PE 文件（缺 MZ）');
    const eLfanew = head.readUInt32LE(0x3c);
    if (eLfanew + 6 > read || head.readUInt32LE(eLfanew) !== 0x00004550) {
      throw new Error('缺 PE 签名');
    }
    return head.readUInt16LE(eLfanew + 4);
  } finally {
    fs.closeSync(fd);
  }
}

const MACHINE_NAMES = { 0x8664: 'x64', 0xAA64: 'arm64', 0x014c: 'x86' };

function checkPayloadArch(distDir, productName, expectArch) {
  const payload = path.join(distDir, 'win-unpacked', productName + '.exe');
  if (!fs.existsSync(payload)) {
    skip('载荷架构未确认，需补验：win-unpacked/' + productName + '.exe 不存在');
    return;
  }
  const machine = peMachine(payload);
  const actual = MACHINE_NAMES[machine] || '0x' + machine.toString(16);
  if (actual === expectArch) {
    pass('NSIS 引导 x86（正常）+ 载荷 ' + actual + '（期望 ' + expectArch + '）');
  } else {
    fail('载荷架构 ' + actual + ' ≠ 期望 ' + expectArch + '（win-unpacked/' + productName + '.exe）');
  }
}

/** 纯函数：把 Get-AuthenticodeSignature 的 Status 归一化。
 *
 *  Status 是 .NET 枚举 SignatureStatus。PowerShell 用 Select-Object 取属性再
 *  ConvertTo-Json 时会把它序列化成**数字**（Valid = 0），而不是枚举名。2026-11-24
 *  打包机实测：签名真实通过，却因为 0 !== 'Valid' 被判成「签名状态异常」并 exit 1。
 *  这里同时接受枚举名与数字，其余值一律交给调用方 fail —— 校验不做乐观猜测。
 */
function signatureVerdict(raw) {
  const text = String(raw == null ? '' : raw).trim().toLowerCase();
  if (text === 'valid' || text === '0') return 'valid';
  if (text === 'notsigned' || text === '2') return 'notsigned';
  return 'unknown';
}

function checkSignature(opts) {
  if (opts.skipSign) { skip('签名检查已按要求跳过（--skip-sign）'); return; }
  if (process.platform !== 'win32') {
    skip('签名未确认：Authenticode 校验需在 Windows 宿主执行（当前 ' + process.platform + '）');
    return;
  }
  const exe = fs.readdirSync(opts.out).find((f) => f.endsWith('.exe'));
  if (!exe) { skip('产物目录里没有 exe，签名未确认'); return; }
  const target = path.join(opts.out, exe);
  let info;
  try {
    const json = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' +
      `(Get-AuthenticodeSignature -LiteralPath "${target}" | ` +
      // 显式 [string]：不让 ConvertTo-Json 把枚举写成数字
      'Select-Object @{n="Status";e={[string]$_.Status}},StatusMessage,' +
      '@{n="Signer";e={$_.SignerCertificate.Subject}},' +
      '@{n="Timestamp";e={$_.TimeStamperCertificate.Subject}} | ConvertTo-Json -Compress)'
    ], { encoding: 'utf8', timeout: 60000 });
    info = JSON.parse(json);
  } catch (e) {
    skip('签名校验未能执行（PowerShell 失败：' + String(e.message).split('\n')[0] + '）');
    return;
  }
  const verdict = signatureVerdict(info.Status);
  if (verdict === 'valid') {
    pass('Authenticode 有效 · 签发者 ' + (info.Signer || '(未知)') +
      ' · 时间戳 ' + (info.Timestamp ? '有' : '无（证书过期即失效）'));
  } else if (verdict === 'notsigned') {
    if (opts.allowUnsigned) {
      skip('未签名（--allow-unsigned 已显式接受）：首次安装会被 SmartScreen 拦截，需手动"仍要运行"，升级推的新包同样会被拦');
    } else {
      fail('产物未签名：构建成功 ≠ 能分发。确属无证书环境请加 --allow-unsigned 或在 .electron-release.json 声明 method=none');
    }
  } else {
    fail('签名状态异常：' + info.Status + ' ' + (info.StatusMessage || ''));
  }
}

/**
 * 纯函数：从 app-update.yml 文本取 publisherName 列表（缺失返回 []）。
 * 只支持 electron-builder 产出的两种写法：`publisherName: xxx` 与列表形式。
 */
function parsePublisherNames(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  let inList = false;
  for (const raw of text.split(/\r?\n/)) {
    const inline = /^\s*publisherName\s*:\s*(.+)$/.exec(raw);
    if (inline) {
      out.push(inline[1].trim());
      inList = false;
      continue;
    }
    if (/^\s*publisherName\s*:\s*$/.test(raw)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const item = /^\s*-\s+(.+)$/.exec(raw);
    if (item) {
      out.push(item[1].trim());
      continue;
    }
    if (/^\s*$/.test(raw)) continue;
    inList = false;
  }
  return out.filter((s) => s !== '');
}

/**
 * 附加断言④：app-update.yml 的 publisherName 必须是「能跟证书 Subject CN 比对上」的值。
 * electron-updater 在 Windows 下载完成后会拿它比 Authenticode Subject 的 CN，
 * 含 U+FFFD 的坏编码必然比对失败（ERR_UPDATER_INVALID_SIGNATURE，用户侧表现为
 * 「下载 100% 后提示更新失败」）。
 */
function checkPublisherName(opts) {
  const yml = path.join(opts.dist, 'win-unpacked', 'resources', 'app-update.yml');
  if (!fs.existsSync(yml)) {
    skip('断言④ app-update.yml 不存在（' + path.relative(ROOT, yml) + '），无法校验 publisherName');
    return;
  }
  let names;
  try {
    names = parsePublisherNames(fs.readFileSync(yml, 'utf8'));
  } catch (e) {
    fail('断言④ 读取 app-update.yml 失败：' + e.message);
    return;
  }
  if (names.length === 0) {
    skip('断言④ app-update.yml 未配置 publisherName：客户端会跳过签名主体校验（仍校验 sha512）');
    return;
  }
  const broken = names.filter((n) => n.includes('\uFFFD'));
  if (broken.length > 0) {
    fail('断言④ app-update.yml 的 publisherName 编码损坏（含 U+FFFD）：' + JSON.stringify(broken)
      + ' —— 证书 CN 是 UTF-8 中文时，客户端签名校验必然失败，Windows 自动更新会 100% 下载后报错');
    return;
  }
  pass('断言④ app-update.yml publisherName 可用：' + names.join(' | '));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const productName = pkg.build.productName;
  const expectVersion = opts.expectVersion || pkg.version;
  const manifestSrc = path.join(opts.dist, 'latest.yml');

  console.log('[finalize-win] ' + pkg.name + ' v' + expectVersion + '（win 收尾 + 校验）');

  // 断言① 清单已生成
  if (!fs.existsSync(manifestSrc)) {
    fail('断言① ' + manifestSrc + ' 不存在：electron-builder 未产出更新清单，先构建（npm run build:win）');
    finish(opts);
    return;
  }
  pass('断言① dist/latest.yml 已生成');

  // 先确认主安装包存在，再清空并重建投放目录（对齐 release.sh 的 stage_assets：
  // 投放目录只保留本次待发布版本，避免七牛重复扫旧包、IPA 多候选警告与 Jenkins 归档翻倍）
  const exeExpected = productName + '-Setup-' + expectVersion + '.exe';
  if (!fs.existsSync(path.join(opts.dist, exeExpected))) {
    fail('dist/ 里没有 ' + exeExpected + '：产物版本与期望版本不符，或构建未成功');
    finish(opts, expectVersion);
    return;
  }

  if (path.resolve(opts.out) !== path.resolve(opts.dist)) {
    fs.rmSync(opts.out, { recursive: true, force: true });
  }
  fs.mkdirSync(opts.out, { recursive: true });

  // 收集本版本产物并 ASCII 改名
  const wanted = [
    exeExpected,
    exeExpected + '.blockmap'
  ];
  const zipName = fs.readdirSync(opts.dist)
    .find((f) => f.endsWith('-' + expectVersion + '-win.zip'));
  if (zipName) wanted.push(zipName);

  let copied = 0;
  for (const name of wanted) {
    const src = path.join(opts.dist, name);
    if (!fs.existsSync(src)) continue;
    fs.copyFileSync(src, path.join(opts.out, asciiName(name)));
    copied++;
  }
  pass('已收齐 ' + copied + ' 个产物（ASCII 名：' + wanted.map(asciiName).join(', ') + '）');

  // 断言② + 改写清单（YAML 解析改写，非文本替换）
  let manifestText;
  try {
    manifestText = buildRelativeManifest(
      fs.readFileSync(manifestSrc, 'utf8'), { version: expectVersion });
  } catch (e) {
    fail('断言② 清单校验失败：' + e.message);
    finish(opts);
    return;
  }
  const manifestOut = path.join(opts.out, 'latest.yml');
  fs.writeFileSync(manifestOut, manifestText);
  pass('断言② 清单版本与发布版本一致（v' + expectVersion + '），已改写为 ASCII 相对地址 → ' + path.relative(ROOT, manifestOut));

  // 断言③ sha512 / size 逐条配对
  try {
    const lines = verifyDigests({ manifestText, dir: opts.out });
    pass('断言③ 清单与产物配对：\n    ' + lines.join('\n    '));
  } catch (e) {
    fail('断言③ ' + e.message);
  }

  // 附加：载荷架构
  checkPayloadArch(opts.dist, productName, opts.expectArch);

  // 附加：签名状态
  checkSignature(opts);

  // 附加：app-update.yml 的 publisherName 可用性（Windows 自动更新签名校验的前提）
  checkPublisherName(opts);

  finish(opts, expectVersion);
}

function finish(opts, expectVersion) {
  const nFail = results.filter((r) => r[0] === 'FAIL').length;
  const nSkip = results.filter((r) => r[0] === 'SKIP').length;
  const nPass = results.filter((r) => r[0] === 'PASS').length;
  console.log('\n[finalize-win 结果] PASS ' + nPass + ' · SKIP ' + nSkip + ' · FAIL ' + nFail +
    '（脚本确实执行到此处，成功必有本行输出）');
  if (nFail > 0) process.exit(1);
  if (opts.strict && nSkip > 0) {
    console.error('[finalize-win] --strict：存在 SKIP，按发布门禁视为失败');
    process.exit(3);
  }
  try {
    // 投放目录 opts.out 每次重建只留当前版本；历史版本按最近 2 个保留在 dist/ 根目录
    cleanupOldArtifacts([opts.dist], {
      keepCount: 2,
      protectVersions: expectVersion ? [expectVersion] : []
    });
  } catch (e) {
    console.warn('[cleanup][WARN] 清理历史产物异常（已忽略，不影响本次打包结果）: ' +
      (e && e.message ? e.message : e));
  }
  console.log('[finalize-win] 产物目录 ' + path.relative(ROOT, opts.out) + '/ 可直接投放');
}

module.exports = { peMachine, MACHINE_NAMES, signatureVerdict, parsePublisherNames };
if (require.main === module) main();
