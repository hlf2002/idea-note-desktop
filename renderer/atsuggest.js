/**
 * atsuggest.js —— 灵感笔记 @联系人联想下拉（UMD，可在 Node 与浏览器中复用）
 *
 * 与 tagsuggest.js 同一套交互范式：
 *  - 输入 @ 或点击工具栏 @ 按钮后，在输入框下方弹出下拉，展示 Q助理联系人
 *  - 继续输入字符时按昵称/备注子串筛选（不区分大小写）
 *  - ↑/↓ 选择、Enter 确认（替换已输入的 @query 为 @昵称 ）、Esc 关闭、点击选择、点击外部关闭
 *
 * 与 # 标签联想共存：触发符不同（@ vs #），同一光标位置只会命中一种输入态，
 * 两个联想各自检查自己的浮层可见性，不会互相抢占键盘事件。
 *
 * 用法（浏览器）：
 *   var detach = AtSuggester.attach(composer, {
 *     loadContacts: function () { return Promise.resolve([{ uid, nickname, remark, avatar }]); }
 *   });
 *   // detach() 在输入框销毁时调用，释放浮层与监听
 *
 * 纯函数（Node require 使用）：
 *   detectAtQuery(text, offset) -> { query, start } | null
 *   filterContacts(contacts, query) -> contact[]
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AtSuggester = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** @ 输入态的边界字符：空白 / @ / #（# 留给标签）+ 常见中文标点（输入态在标点处中断） */
  var BOUND_RE = /[\s@#，。！？、；：""''()【】《》]/;

  /**
   * 邮箱形态判定：`@` 前紧跟邮箱本地部分字符，且 `@` 后是 `name.tld`。
   * 只在「提取正文里的 @昵称」时使用（避免把邮箱地址发给联系人）；
   * 联想下拉不设这条限制——用户要求紧贴文字输入 @ 也要弹（2026-12-01）。
   */
  var EMAIL_LOCAL_RE = /[A-Za-z0-9._%+-]/;
  var EMAIL_DOMAIN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z]{2,}/;

  /**
   * 该位置的 @ 是否属于邮箱地址。
   * @param {string} text
   * @param {number} atIndex @ 的偏移
   * @returns {boolean}
   */
  function isEmailAt(text, atIndex) {
    if (typeof text !== 'string' || typeof atIndex !== 'number' || atIndex < 0) return false;
    var prev = atIndex > 0 ? text.charAt(atIndex - 1) : '';
    if (!prev || !EMAIL_LOCAL_RE.test(prev)) return false;
    return EMAIL_DOMAIN_RE.test(text.slice(atIndex + 1));
  }

  /**
   * 正文里的 @昵称（与 qz/cli.js extractMentions 同一套规则）。
   * 用于渲染层判断「有没有 @ 人」/「编辑时是否新增了 @ 人」。
   * @param {string} text
   * @returns {string[]} 昵称片段（按出现顺序，可重复）
   */
  function mentionNamesIn(text) {
    if (typeof text !== 'string') return [];
    var out = [];
    var re = /@([\u4e00-\u9fa5A-Za-z0-9_-]+)/g;
    var m;
    while ((m = re.exec(text))) {
      if (isEmailAt(text, m.index)) continue;
      out.push(m[1]);
    }
    return out;
  }

  /** @ 下拉限制：菜单项最多 20 条；浮层可见高度最多 10 行（超出滚动） */
  var MAX_ITEMS = 20;
  var MAX_VISIBLE_ROWS = 10;
  /** 量不到首行高度时的兜底行高（padding 7px*2 + 13.5px 字号行高） */
  var ROW_HEIGHT_FALLBACK = 33;

  /**
   * 检测光标是否处于「@ 输入态」：光标前最近的 @ 与光标之间只有非边界字符。
   *
   * 不校验 @ 前一个字符（用户 2026-12-01 明确要求）：中文正文里写着突然想 @ 人，
   * 不该被迫先敲一个空格。「你好@」「讨论@Pitt」都算 @ 输入态。
   * 邮箱 a@b.com 打到一半也会弹一次下拉，这是有意接受的代价——多看一个浮层无害，
   * 而通知阶段仍由 isEmailAt/mentionNamesIn 挡掉邮箱，不会误发私信。
   * @param {string} text 原始逻辑文本（未 cleanText，偏移与光标一致）
   * @param {number} offset 光标偏移
   * @returns {{query: string, start: number} | null} query=已输入的昵称片段（可为空串），start=@ 的位置
   */
  function detectAtQuery(text, offset) {
    if (typeof text !== 'string' || typeof offset !== 'number' || offset <= 0) return null;
    var i = offset - 1;
    // 从光标往前扫过昵称字符（非边界），停在 @ 上
    while (i >= 0 && !BOUND_RE.test(text.charAt(i))) i--;
    if (i < 0 || text.charAt(i) !== '@') return null;
    var query = text.slice(i + 1, offset);
    return { query: query, start: i };
  }

  /**
   * 按昵称/备注子串筛选联系人（不区分大小写）；query 为空返回全部。
   * @param {object[]} contacts [{ uid, nickname, remark, avatar }]
   * @param {string} query
   * @returns {object[]}
   */
  function filterContacts(contacts, query) {
    if (!Array.isArray(contacts)) return [];
    var q = String(query == null ? '' : query).toLowerCase();
    if (!q) return contacts.slice();
    return contacts.filter(function (c) {
      if (!c) return false;
      if (String(c.nickname || '').toLowerCase().indexOf(q) !== -1) return true;
      if (String(c.remark || '').toLowerCase().indexOf(q) !== -1) return true;
      return false;
    });
  }

  /**
   * 截断联系人列表：@ 下拉菜单项最多 20 条（超出截断，不滚动出更多）。
   * @param {object[]} contacts
   * @param {number} [max] 上限，默认 20
   * @returns {object[]}
   */
  function limitContacts(contacts, max) {
    if (!Array.isArray(contacts)) return [];
    var n = typeof max === 'number' && max >= 0 ? max : MAX_ITEMS;
    return contacts.slice(0, n);
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /** link_type → 关系文案（qz friend list 字段，与 qzhuli-cli relation type 一致） */
  var LINK_TYPE_LABELS = { 0: '陌生人', 1: '家人', 2: '朋友', 3: '前同事', 4: '同学', 5: '在职同事' };
  function linkTypeLabel(linkType) {
    return LINK_TYPE_LABELS[linkType] || '';
  }

  var liveInstances = []; // 已挂载实例的联系人缓存失效钩子（qz CLI 登录成功后要重新拉取）

  /**
   * 给 MarkdownComposer 实例挂载 @联系人联想。
   * composer 需具备：el / value() / rawValue() / caretOffset() / replaceText(start,end,text) / focus()
   * @param {object} composer
   * @param {{loadContacts?: function(): Promise<object[]>}} opts
   * @returns {function} detach —— 卸载浮层与全部监听
   */
  function attach(composer, opts) {
    opts = opts || {};
    var loadContacts = opts.loadContacts || function () { return Promise.resolve([]); };
    // 空列表提示：可为字符串或函数（函数用于把「为什么没有联系人」带出来，如 qz CLI 未登录）
    var emptyText = opts.emptyText || '暂无联系人';
    function emptyTextNow() {
      return typeof emptyText === 'function' ? emptyText() : emptyText;
    }

    var box = null;        // 浮层元素（fixed 定位，挂在 body，独立于编辑器 DOM，reflow 不破坏）
    var searchRow = null;  // 顶部搜索行（常驻，不随列表重建，否则打字时焦点会丢）
    var searchInput = null;
    var itemsWrap = null;  // 列表容器（只重建它）
    var searchQuery = '';  // 搜索框里的关键字（独立于正文 @ 后的片段）
    var anchor = null;     // 替换区间快照 { start, end }：点搜索框后编辑器选区会移走，插入时靠它
    var queryState = null; // 当前 { query, start }
    var activeIndex = 0;
    var contacts = null;   // 已加载的联系人缓存（只在拿到非空列表时缓存）
    var loading = false;
    var lastAttemptAt = 0; // 上次拉取时间（空结果重试冷却用）
    var RETRY_COOLDOWN_MS = 1500;
    var detached = false;

    function ensureBox() {
      if (box) return box;
      box = document.createElement('div');
      box.className = 'tag-suggest at-suggest hidden';
      box.setAttribute('role', 'listbox');
      document.body.appendChild(box);
      // 阻止 mousedown 默认行为，避免点击浮层时输入框失焦导致 blur 抢先关闭
      box.addEventListener('mousedown', function (e) { e.preventDefault(); });
      box.addEventListener('click', function (e) {
        var item = e.target.closest ? e.target.closest('.tag-suggest-item') : null;
        if (!item || item.classList.contains('disabled')) return;
        activeIndex = Array.prototype.indexOf.call(box.querySelectorAll('.tag-suggest-item'), item);
        pick();
      });
      return box;
    }

    /** 浮层内部结构：顶部搜索框 + 下方列表容器（列表重建时不动搜索框，保证输入焦点不丢） */
    function ensureParts() {
      ensureBox();
      if (itemsWrap) return;
      searchRow = document.createElement('div');
      searchRow.className = 'at-suggest-search-row';
      searchInput = document.createElement('input');
      searchInput.type = 'text';
      searchInput.className = 'at-suggest-search';
      searchInput.placeholder = '搜索联系人';
      searchInput.setAttribute('autocomplete', 'off');
      searchInput.setAttribute('spellcheck', 'false');
      // box 上统一 mousedown preventDefault（防止点浮层让编辑器失焦）：搜索框要能聚焦，先拦住冒泡
      searchInput.addEventListener('mousedown', function (e) { e.stopPropagation(); });
      searchInput.addEventListener('input', function () {
        searchQuery = searchInput.value;
        if (!queryState) return;
        var list = limitContacts(filterContacts(contacts || [], effectiveQuery()), MAX_ITEMS);
        render(list, list.length ? '' : (contacts && contacts.length ? '没有匹配的联系人' : emptyTextNow()));
        position();
      });
      searchInput.addEventListener('keydown', onSearchKeydown);
      searchRow.appendChild(searchInput);
      box.appendChild(searchRow);
      itemsWrap = document.createElement('div');
      itemsWrap.className = 'at-suggest-items';
      box.appendChild(itemsWrap);
    }

    /** 当前生效的过滤关键字：搜索框有内容优先，否则用正文里 @ 之后已输入的片段 */
    function effectiveQuery() {
      var s = String(searchQuery == null ? '' : searchQuery).trim();
      if (s) return s;
      return queryState ? String(queryState.query || '') : '';
    }

    /** 搜索框内的键盘操作与正文一致：↑/↓ 选择、Enter 确认、Esc 关闭 */
    function onSearchKeydown(e) {
      if (!box || box.classList.contains('hidden')) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); move(-1); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); pick(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); composer.focus(); }
    }

    /** 光标（插入符）的视口矩形；无选区或选区不在输入框内时返回 null */
    function caretRect() {
      var sel = window.getSelection && window.getSelection();
      if (!sel || !sel.rangeCount) return null;
      var range = sel.getRangeAt(0);
      if (!composer.el.contains(range.startContainer)) return null;
      var r = range.getBoundingClientRect();
      if (!r || (r.left === 0 && r.top === 0 && r.width === 0 && r.height === 0)) return null;
      return r;
    }

    /** 浮层定位：显示在输入光标正下方；光标矩形不可用时回退到输入框底部 */
    function position() {
      if (!box) return;
      var r = caretRect();
      if (!r) {
        r = composer.el.getBoundingClientRect();
        if (!r || (!r.width && !r.height)) return;
      }
      var left = Math.max(8, Math.min(r.left, window.innerWidth - box.offsetWidth - 8));
      var top = (r.bottom || r.top) + 4;
      box.style.left = left + 'px';
      box.style.top = top + 'px';
      // 可见高度最多 10 行（量首行 item 高度 + 浮层上下 padding 12px），且不超出视口
      var first = box.querySelector('.tag-suggest-item');
      var rowH = first && first.offsetHeight ? first.offsetHeight : ROW_HEIGHT_FALLBACK;
      // 搜索行常驻在顶部，算可用高度时要扣掉它，否则 10 行会被顶出视口
      var searchH = searchRow && searchRow.offsetHeight ? searchRow.offsetHeight : 0;
      var tenRows = rowH * MAX_VISIBLE_ROWS + 12 + searchH;
      var viewportMax = window.innerHeight - top - 12;
      box.style.maxHeight = Math.max(120, Math.min(tenRows, viewportMax)) + 'px';
    }

    function render(list, emptyText) {
      ensureParts();
      itemsWrap.innerHTML = '';
      if (!list.length) {
        var empty = document.createElement('div');
        empty.className = 'tag-suggest-empty';
        empty.textContent = emptyText || '没有匹配的联系人';
        itemsWrap.appendChild(empty);
        return;
      }
      list.forEach(function (c, idx) {
        var item = document.createElement('div');
        item.className = 'tag-suggest-item' + (idx === activeIndex ? ' active' : '');
        item.setAttribute('role', 'option');
        // name 用于插入正文（无昵称时退化为备注）；uid 只在内存里区分同名账号，绝不插入正文
        item.dataset.name = c.nickname || c.remark || '';
        item.dataset.uid = c.uid == null ? '' : String(c.uid);
        var at = document.createElement('span');
        at.className = 'at-sign';
        at.textContent = '@';
        var name = document.createElement('span');
        name.textContent = c.nickname || c.remark || '';
        item.appendChild(at);
        item.appendChild(name);
        if (c.remark && c.remark !== c.nickname) {
          var remark = document.createElement('span');
          remark.className = 'at-remark';
          remark.textContent = c.remark;
          item.appendChild(remark);
        }
        var rel = linkTypeLabel(c.linkType);
        if (rel) {
          var relSpan = document.createElement('span');
          relSpan.className = 'at-relation';
          relSpan.textContent = rel;
          item.appendChild(relSpan);
        }
        itemsWrap.appendChild(item);
      });
    }

    function open(list, state, emptyText) {
      ensureParts();
      queryState = state;
      activeIndex = 0;
      // 记录「@ 起点 → 光标」区间：用户点搜索框后编辑器选区会移走，
      // 确认联系人时靠这份快照替换，避免在搜索框里打字就把插入位置弄丢
      anchor = { start: state.start, end: composer.caretOffset() };
      render(list, emptyText);
      box.classList.remove('hidden');
      position();
    }

    function close() {
      queryState = null;
      anchor = null;
      searchQuery = '';
      if (searchInput) searchInput.value = '';
      if (box) box.classList.add('hidden');
    }

    function move(dir) {
      var items = box.querySelectorAll('.tag-suggest-item');
      if (!items.length) return;
      activeIndex = Math.max(0, Math.min(items.length - 1, activeIndex + dir));
      items.forEach(function (it, idx) { it.classList.toggle('active', idx === activeIndex); });
    }

    function pick() {
      if (!queryState || !box) return;
      var items = box.querySelectorAll('.tag-suggest-item');
      var item = items[activeIndex];
      if (!item) { close(); return; }
      var name = item.dataset.name || '';
      if (!name) { close(); return; } // 无昵称也无备注：插入空 @ 没有意义
      var start = anchor && typeof anchor.start === 'number' ? anchor.start : queryState.start;
      var end = anchor && typeof anchor.end === 'number' ? anchor.end : composer.caretOffset();
      composer.replaceText(start, end, '@' + name + ' ');
      // 记住「用户到底选了哪个账号」：正文里只有昵称文本，同名不同 Q助理账号时
      // 通知环节只能靠这份映射判定，否则会按 friend list 顺序随机发给另一个人。
      if (typeof opts.onPick === 'function' && item.dataset.uid) {
        try { opts.onPick({ nickname: name, uid: item.dataset.uid }); } catch (e) { /* 回调异常不影响插入 */ }
      }
      close();
      composer.focus();
    }

    /** 联系人准备就绪后按当前 query 刷新列表；加载失败显示占位 */
    function renderWithContacts(state) {
      if (detached || !queryState || queryState.start !== state.start) return; // 光标已移动，丢弃过期结果
      var list = limitContacts(filterContacts(contacts, effectiveQuery()), MAX_ITEMS);
      if (list.length) open(list, state);
      else open([], state, contacts && contacts.length ? '没有匹配的联系人' : emptyTextNow());
    }

    /** 打开前确保联系人已加载（首次异步拉取，成功后缓存） */
    function ensureContacts(state) {
      if (contacts) { renderWithContacts(state); return; }
      if (loading) return;
      var now = Date.now();
      // 空结果/失败不缓存：冷却 1.5s 内沿用上次结果，超过则重新拉取。
      // 否则 qz CLI 一次抽风（未登录 / 超时 / 冷启动未就绪）会让整个会话永久显示「暂无联系人」。
      if (now - lastAttemptAt < RETRY_COOLDOWN_MS) { renderWithContacts(state); return; }
      lastAttemptAt = now;
      loading = true;
      Promise.resolve()
        .then(function () { return loadContacts(); })
        .then(function (list) {
          loading = false;
          if (!Array.isArray(list)) list = [];
          contacts = list.length ? list : null; // 空列表不缓存，下次触发重新拉取
          renderWithContacts(state);
        })
        .catch(function (err) {
          loading = false;
          if (detached || !queryState || queryState.start !== state.start) return;
          open([], state, '联系人加载失败' + (err && err.message ? '：' + err.message : ''));
        });
    }

    /** 重新检测光标位置并刷新下拉；不在 @ 输入态则关闭 */
    function refresh() {
      if (detached) return;
      var text = composer.rawValue();
      var off = composer.caretOffset();
      var st = detectAtQuery(text, off);
      if (!st) { close(); return; }
      // 先记录输入态：联系人异步加载完成前 queryState 也要可用，
      // 否则 renderWithContacts 的过期守卫会误判（加载完前 queryState 恒为 null）
      queryState = st;
      ensureContacts(st);
    }

    function onKeydown(e) {
      if (!box || box.classList.contains('hidden')) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault(); e.stopPropagation(); move(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation(); move(-1);
      } else if (e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation(); pick();
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); close();
      }
    }

    var rafId = null;
    function onReposition() {
      if (rafId) return;
      rafId = window.requestAnimationFrame(function () {
        rafId = null;
        if (detached) return;
        // 下拉处于关闭状态（Esc/失焦/选中后）时，光标移动不重新打开
        if (!box || box.classList.contains('hidden')) return;
        // 正在搜索框里打字：选区必然不在编辑器内，此时不能当成「光标离开 @ 输入态」
        var ae = document.activeElement;
        if (ae && box && box.contains(ae)) return;
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount || !composer.el.contains(sel.getRangeAt(0).startContainer)) {
          close();
          return;
        }
        refresh();
      });
    }

    function onBlur() {
      setTimeout(function () {
        if (detached) return;
        if (!box || box.classList.contains('hidden')) return;
        var ae = document.activeElement;
        if (ae && (composer.el.contains(ae) || box.contains(ae))) return;
        close();
      }, 120);
    }

    function onInput(ev) {
      if (ev && ev.isComposing) return; // IME 组合期间不干扰
      // 用户在正文继续输入：搜索框关键字作废（否则会出现「正文打了 @黄，列表还是搜索框的旧词」）
      if (searchQuery) {
        searchQuery = '';
        if (searchInput) searchInput.value = '';
      }
      refresh();
    }

    composer.el.addEventListener('input', onInput);
    composer.el.addEventListener('compositionend', onInput);
    composer.el.addEventListener('keydown', onKeydown, true); // 捕获阶段先于 composer 自身处理
    composer.el.addEventListener('blur', onBlur);
    document.addEventListener('selectionchange', onReposition);
    window.addEventListener('scroll', onReposition, true);
    window.addEventListener('resize', onReposition);

    // 不在挂载时自动检测光标：进入编辑时光标默认落在内容末尾，若末尾恰好是 @昵称
    // 会立刻弹出联系人下拉（与 #标签 下拉同一类问题，2026-12-13 一并对齐）。
    // 下拉只由用户主动输入触发；挂载本身不算用户意图。

    var handle = {
      // qz CLI 登录成功：丢掉旧缓存与重试冷却；若用户此刻正在 @ 输入态，立即重新拉取
      invalidate: function () {
        contacts = null;
        lastAttemptAt = 0;
        if (queryState) refresh();
      }
    };
    liveInstances.push(handle);

    return function detach() {
      if (detached) return;
      detached = true;
      composer.el.removeEventListener('input', onInput);
      composer.el.removeEventListener('compositionend', onInput);
      composer.el.removeEventListener('keydown', onKeydown, true);
      composer.el.removeEventListener('blur', onBlur);
      document.removeEventListener('selectionchange', onReposition);
      window.removeEventListener('scroll', onReposition, true);
      window.removeEventListener('resize', onReposition);
      if (rafId) { window.cancelAnimationFrame(rafId); rafId = null; }
      if (box && box.parentNode) box.parentNode.removeChild(box);
      box = null;
      var idx = liveInstances.indexOf(handle);
      if (idx >= 0) liveInstances.splice(idx, 1);
    };
  }

  /** 让所有已挂载实例的联系人缓存失效（qz CLI 登录成功后调用，避免要重启才看到联系人） */
  function invalidateAll() {
    liveInstances.forEach(function (h) {
      try { h.invalidate(); } catch (e) { /* 单个实例出错不影响其它 */ }
    });
  }

  return {
    detectAtQuery: detectAtQuery,
    isEmailAt: isEmailAt,
    mentionNamesIn: mentionNamesIn,
    filterContacts: filterContacts,
    limitContacts: limitContacts,
    linkTypeLabel: linkTypeLabel,
    attach: attach,
    invalidateAll: invalidateAll
  };
});
