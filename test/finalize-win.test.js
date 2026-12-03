'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { signatureVerdict, parsePublisherNames } = require('../scripts/finalize-win');

test('parsePublisherNames: 打包机实际产出（列表形式）', () => {
  const yml = 'provider: generic\nurl: https://ideanote.7373.com.cn/autoupdates/\n'
    + 'updaterCacheDirName: idea-note-local-updater\npublisherName:\n  - 射手科技（珠海）有限公司\n';
  assert.deepEqual(parsePublisherNames(yml), ['射手科技（珠海）有限公司']);
});

test('parsePublisherNames: 单值形式 / 缺失 / 非字符串', () => {
  assert.deepEqual(parsePublisherNames('publisherName: Acme Inc\nurl: x\n'), ['Acme Inc']);
  assert.deepEqual(parsePublisherNames('provider: generic\nurl: x\n'), []);
  assert.deepEqual(parsePublisherNames(null), []);
  // 列表项后面的其它顶层键不能被当成 publisherName
  assert.deepEqual(parsePublisherNames('publisherName:\n  - A\nurl: x\n  - B\n'), ['A']);
});

test('签名状态：PowerShell 输出枚举名 Valid', () => {
  assert.equal(signatureVerdict('Valid'), 'valid');
});

test('签名状态：ConvertTo-Json 把枚举序列化成数字 0（打包机实测回归）', () => {
  // 2026-11-24 实测：签名真实通过，Status 输出 0、StatusMessage「签名已通过验证。」，
  // 旧代码比字符串 'Valid' 失败，报「签名状态异常：0 签名已通过验证。」并 exit 1
  assert.equal(signatureVerdict(0), 'valid');
  assert.equal(signatureVerdict('0'), 'valid');
});

test('签名状态：NotSigned 的枚举名与数字 2', () => {
  assert.equal(signatureVerdict('NotSigned'), 'notsigned');
  assert.equal(signatureVerdict(2), 'notsigned');
});

test('签名状态：未知值不乐观放行（HashMismatch 等必须走 fail）', () => {
  assert.equal(signatureVerdict('HashMismatch'), 'unknown');
  assert.equal(signatureVerdict('NotTrusted'), 'unknown');
  assert.equal(signatureVerdict(3), 'unknown');
  assert.equal(signatureVerdict(null), 'unknown');
  assert.equal(signatureVerdict(''), 'unknown');
});

test('finalize-win 端到端收尾：dist 仅留最近 2 个版本，package-win 投放目录清空重建只留当前版本', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-note-finalize-win-'));
  const distDir = path.join(tmpRoot, 'dist');
  const outDir = path.join(distDir, 'package-win');
  fs.mkdirSync(outDir, { recursive: true });

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const productName = pkg.build.productName;
  const ver = '1.3.4';
  const exeName = `${productName}-Setup-${ver}.exe`;
  const exePayload = Buffer.from('mock-win-setup-binary-1.3.4');
  const sha512 = crypto.createHash('sha512').update(exePayload).digest('base64');

  // 写入 3 个版本的 dist/ 产物（1.3.2 应被清理，1.3.3 与 1.3.4 保留）
  fs.writeFileSync(path.join(distDir, `${productName}-Setup-1.3.2.exe`), 'old-1.3.2');
  fs.writeFileSync(path.join(distDir, `${productName}-Setup-1.3.2.exe.blockmap`), 'bm-1.3.2');
  fs.writeFileSync(path.join(distDir, `${productName}-Setup-1.3.3.exe`), 'keep-1.3.3');
  fs.writeFileSync(path.join(distDir, exeName), exePayload);
  fs.writeFileSync(path.join(distDir, `${exeName}.blockmap`), 'bm-1.3.4');
  fs.writeFileSync(
    path.join(distDir, 'latest.yml'),
    `version: ${ver}\nfiles:\n  - url: ${exeName}\n    sha512: ${sha512}\n    size: ${exePayload.length}\npath: ${exeName}\nsha512: ${sha512}\n`
  );

  // 写入 package-win 中遗留的旧版本（重建后应全部清除，只留当前 1.3.4）
  fs.writeFileSync(path.join(outDir, 'idea-note-Setup-1.3.2.exe'), 'old-out-1.3.2');
  fs.writeFileSync(path.join(outDir, 'idea-note-Setup-1.3.2.exe.blockmap'), 'old-out-bm-1.3.2');
  fs.writeFileSync(path.join(outDir, 'idea-note-Setup-1.3.3.exe'), 'old-out-1.3.3');

  try {
    const stdout = execFileSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'scripts', 'finalize-win.js'),
        '--dist', distDir,
        '--out', outDir,
        '--expect-version', ver,
        '--skip-sign'
      ],
      { encoding: 'utf8' }
    );
    assert.match(stdout, /\[cleanup\]/);

    // dist/ 只留 1.3.3、1.3.4 与 latest.yml，1.3.2 已删
    assert.equal(fs.existsSync(path.join(distDir, `${productName}-Setup-1.3.2.exe`)), false);
    assert.equal(fs.existsSync(path.join(distDir, `${productName}-Setup-1.3.2.exe.blockmap`)), false);
    assert.equal(fs.existsSync(path.join(distDir, `${productName}-Setup-1.3.3.exe`)), true);
    assert.equal(fs.existsSync(path.join(distDir, exeName)), true);
    assert.equal(fs.existsSync(path.join(distDir, 'latest.yml')), true);

    // dist/package-win/ 投放目录只留当前版本 1.3.4 与 latest.yml，不残留旧版本
    assert.equal(fs.existsSync(path.join(outDir, 'idea-note-Setup-1.3.2.exe')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'idea-note-Setup-1.3.2.exe.blockmap')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'idea-note-Setup-1.3.3.exe')), false);
    assert.equal(fs.existsSync(path.join(outDir, `idea-note-Setup-${ver}.exe`)), true);
    assert.equal(fs.existsSync(path.join(outDir, `idea-note-Setup-${ver}.exe.blockmap`)), true);
    assert.equal(fs.existsSync(path.join(outDir, 'latest.yml')), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
