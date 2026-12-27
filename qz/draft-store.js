/**
 * qz/draft-store.js —— 输入框草稿本地持久化（未发送内容重启回显）
 *
 * 背景（QFlow 需求 2026-12-27）：用户写了笔记但没发送，要留在本地；
 * 关掉软件再打开，内容仍要显示在顶部输入框里；发送成功后必须清掉，
 * 不能下次打开又冒出来。
 *
 * 设计约定：
 *  - 单个文件 `<userData>/composer-draft.json`，内容 `{ text, savedAt }`，原子写（tmp + rename）
 *  - **空白内容 = 没有草稿**：保存空白等价于删除文件。用户手动清空、Esc 清空、
 *    发送成功三条路径都落到这里，避免出现「空草稿文件」和「回显空白」
 *  - 读盘必须容错：文件不存在 / JSON 损坏 / 结构不对 / text 不是字符串，
 *    一律当「没有草稿」返回 ''，绝不把异常抛给渲染层（草稿是尽力而为，不能影响启动）
 *
 * 用法：new DraftStore({ file }).load() / .save(text) / .clear()
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** 空白草稿判定（纯函数）：null/undefined/非字符串/纯空白都算空 */
function isEmptyDraft(text) {
  return typeof text !== 'string' || text.trim() === '';
}

/** 草稿文件路径（纯函数） */
function draftFilePath(dataDir) {
  return path.join(dataDir, 'composer-draft.json');
}

class DraftStore {
  constructor(opts) {
    opts = opts || {};
    if (!opts.file) throw new Error('DraftStore 需要 file');
    this.file = opts.file;
  }

  /** 读草稿：任何异常都降级成 ''（无草稿） */
  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      return ''; // 不存在 / 无权限：都当没有草稿
    }
    try {
      const obj = JSON.parse(raw);
      const text = obj && typeof obj.text === 'string' ? obj.text : '';
      return isEmptyDraft(text) ? '' : text;
    } catch (e) {
      return ''; // 损坏文件：忽略，下次保存会整份覆盖
    }
  }

  /**
   * 保存草稿：空白 → 删除文件并返回 false；有内容 → 原子写入并返回 true。
   * 写盘失败会抛错，由 IPC 层降级（渲染层忽略失败，不打断输入）。
   */
  save(text) {
    if (isEmptyDraft(text)) {
      this.clear();
      return false;
    }
    const payload = JSON.stringify({ text, savedAt: new Date().toISOString() }, null, 2);
    // 目录可能被用户手动清过：写之前补建
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.file);
    return true;
  }

  /** 删除草稿文件（不存在视为成功） */
  clear() {
    try {
      fs.unlinkSync(this.file);
    } catch (e) {
      if (e && e.code === 'ENOENT') return true;
      throw e;
    }
    return true;
  }
}

module.exports = { DraftStore, isEmptyDraft, draftFilePath };
