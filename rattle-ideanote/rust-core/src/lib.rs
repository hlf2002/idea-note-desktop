//! 灵感笔记（idea-note）核心领域逻辑 —— Rust 实现。
//!
//! 与同目录 `../core/src/lib.rt`（Rattle 版）逐函数对应，语义基线是桌面端
//! `renderer/tags.js`、`renderer/app.js`、`qz/cli.js` 的现有实现。
//!
//! 这一层不碰 UI、网络、子进程，可以直接被 Tauri 后端、服务器或 Node（napi/wasm）
//! 复用；Rattle 版只能证明「算法对不对」，这一版是能真正跑在产品里的那份。

pub const MAX_CONTACT_ITEMS: usize = 20;

// ---------------------------------------------------------------------------
// 字符集判定（对齐 JS 正则的字符类）
// ---------------------------------------------------------------------------

fn is_cjk(c: char) -> bool {
    let n = c as u32;
    (0x4e00..=0x9fa5).contains(&n)
}

fn is_ascii_alnum(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

fn is_tag_start(c: char) -> bool {
    // 2026-12-19 放宽：允许数字开头，与服务端提取规则对齐
    is_cjk(c) || is_ascii_alnum(c) || c == '_'
}

fn is_tag_char(c: char) -> bool {
    is_cjk(c) || is_ascii_alnum(c) || c == '_' || c == '-'
}

fn is_mention_char(c: char) -> bool {
    is_cjk(c) || is_ascii_alnum(c) || c == '_' || c == '-'
}

fn is_email_local(c: char) -> bool {
    is_ascii_alnum(c) || matches!(c, '.' | '_' | '%' | '+' | '-')
}

// ---------------------------------------------------------------------------
// 笔记
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Memo {
    pub id: String,
    pub created_at: i64,
    pub content: String,
    pub tags: Vec<String>,
}

impl Memo {
    pub fn new(id: &str, created_at: i64, content: &str) -> Memo {
        Memo {
            id: id.to_string(),
            created_at,
            content: content.to_string(),
            tags: extract_tags(content),
        }
    }
}

/// 解析一行导出数据：`id \t 毫秒时间戳 \t 正文`，正文里的换行是字面量 `\n`、
/// 制表符是字面量 `\t`（导出侧负责转义）。格式不对返回 None。
pub fn parse_memo_line(line: &str) -> Option<Memo> {
    let mut parts = line.splitn(3, '\t');
    let id = parts.next()?.trim();
    let created_at = parse_i64(parts.next()?.trim())?;
    let content = unescape(parts.next()?.trim_end_matches('\r'));
    if id.is_empty() {
        return None;
    }
    Some(Memo::new(id, created_at, &content))
}

fn parse_i64(text: &str) -> Option<i64> {
    text.parse::<i64>().ok()
}

fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// 导出侧用的转义（与 `unescape` 对称），CLI 生成样例时用。
pub fn escape_field(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\\' => out.push_str("\\\\"),
            other => out.push(other),
        }
    }
    out
}

/// 从正文提取全部标签，去重且保持出现顺序。
pub fn extract_tags(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '#' {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut j = start;
        let mut first = true;
        while j < chars.len() {
            let ok = if first {
                is_tag_start(chars[j])
            } else {
                is_tag_char(chars[j])
            };
            if !ok {
                break;
            }
            first = false;
            j += 1;
        }
        if j > start {
            let name: String = chars[start..j].iter().collect();
            if !out.iter().any(|t| *t == name) {
                out.push(name);
            }
        }
        i = j.max(start);
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention {
    pub raw: String,
    pub name: String,
}

/// `a@b.com` 里的 @ 不算提及：@ 前是邮箱本地字符，且 @ 后是域名形状。
pub fn is_email_at(chars: &[char], at_index: usize) -> bool {
    if at_index == 0 || at_index >= chars.len() {
        return false;
    }
    if !is_email_local(chars[at_index - 1]) {
        return false;
    }
    let mut labels: Vec<String> = Vec::new();
    let mut i = at_index + 1;
    loop {
        let start = i;
        while i < chars.len() && (is_ascii_alnum(chars[i]) || chars[i] == '-' || chars[i] == '_') {
            i += 1;
        }
        if i == start {
            return false;
        }
        labels.push(chars[start..i].iter().collect());
        if i < chars.len() && chars[i] == '.' {
            i += 1;
        } else {
            break;
        }
    }
    if labels.len() < 2 {
        return false;
    }
    match labels.last() {
        Some(last) => last.len() >= 2 && last.chars().all(|c| c.is_ascii_alphabetic()),
        None => false,
    }
}

/// 提取正文中的 @ 提及（保留重复与顺序），邮箱里的 @ 被排除。
pub fn extract_mentions(text: &str) -> Vec<Mention> {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<Mention> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '@' {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < chars.len() && is_mention_char(chars[j]) {
            j += 1;
        }
        if j > i + 1 && !is_email_at(&chars, i) {
            let name: String = chars[i + 1..j].iter().collect();
            out.push(Mention {
                raw: format!("@{name}"),
                name,
            });
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// 只取昵称，小写去重保序（对应 `resolveMentions` 的去重语义）。
pub fn mention_names(text: &str) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<String> = Vec::new();
    for m in extract_mentions(text) {
        let key = m.name.to_lowercase();
        if key.is_empty() || seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push(m.name);
    }
    out
}

// ---------------------------------------------------------------------------
// 日期与统计
// ---------------------------------------------------------------------------

fn floor_div(a: i64, b: i64) -> i64 {
    let q = a / b;
    let r = a % b;
    if r != 0 && ((r < 0) != (b < 0)) { q - 1 } else { q }
}

/// 毫秒时间戳 → 本地日期 "YYYY-MM-DD"。`tz_offset_minutes` 东八区为 480。
pub fn day_key(ts_ms: i64, tz_offset_minutes: i64) -> String {
    let days = floor_div(ts_ms + tz_offset_minutes * 60_000, 86_400_000);
    let (year, month, day) = civil_from_days(days);
    format!("{year}-{month:02}-{day:02}")
}

/// Howard Hinnant 的 civil_from_days（纯整数，不依赖时区库）。
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = floor_div(if z >= 0 { z } else { z - 146_096 }, 146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    (y, m, d)
}

/// 每个自然日的笔记数，按日期倒序。
pub fn count_by_day(memos: &[Memo], tz_offset_minutes: i64) -> Vec<(String, usize)> {
    let mut days: Vec<(String, usize)> = Vec::new();
    for m in memos {
        let key = day_key(m.created_at, tz_offset_minutes);
        match days.iter_mut().find(|(d, _)| *d == key) {
            Some(entry) => entry.1 += 1,
            None => days.push((key, 1)),
        }
    }
    days.sort_by(|a, b| b.0.cmp(&a.0));
    days
}

/// 标签计数：次数降序，同次数按名称升序。
pub fn count_tags(memos: &[Memo]) -> Vec<(String, usize)> {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for m in memos {
        for tag in &m.tags {
            match counts.iter_mut().find(|(name, _)| name == tag) {
                Some(entry) => entry.1 += 1,
                None => counts.push((tag.clone(), 1)),
            }
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    counts
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    pub memos: usize,
    pub tags: usize,
    pub days: usize,
}

pub fn stats(memos: &[Memo], tz_offset_minutes: i64) -> Stats {
    Stats {
        memos: memos.len(),
        tags: count_tags(memos).len(),
        days: count_by_day(memos, tz_offset_minutes).len(),
    }
}

// ---------------------------------------------------------------------------
// 互斥筛选（标签 / 某一天 / 搜索，后选覆盖先选）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Filter {
    All,
    Tag(String),
    Day(String),
    Search(String),
}

/// 返回命中的下标，保持输入顺序。
pub fn filter_indexes(memos: &[Memo], filter: &Filter, tz_offset_minutes: i64) -> Vec<usize> {
    memos
        .iter()
        .enumerate()
        .filter(|(_, m)| match filter {
            Filter::All => true,
            Filter::Tag(tag) => m.tags.iter().any(|t| t == tag),
            Filter::Day(day) => day_key(m.created_at, tz_offset_minutes) == *day,
            Filter::Search(query) => {
                let needle = query.trim().to_lowercase();
                needle.is_empty() || m.content.to_lowercase().contains(&needle)
            }
        })
        .map(|(i, _)| i)
        .collect()
}

// ---------------------------------------------------------------------------
// 联系人（@ 下拉）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Contact {
    pub uid: String,
    pub nickname: String,
    pub remark: String,
    pub link_type: u8,
    /// 最后沟通时间，19 位微秒的字符串，字典序即时间序
    pub last_active: String,
}

/// link_type → 关系文案（5 = 在职同事，不是「同事」）
pub fn link_type_label(code: u8) -> &'static str {
    match code {
        1 => "家人",
        2 => "朋友",
        3 => "前同事",
        4 => "同学",
        5 => "在职同事",
        _ => "陌生人",
    }
}

/// 昵称/备注 忽略大小写的子串匹配，空关键字返回全部。
pub fn filter_contacts(contacts: &[Contact], query: &str) -> Vec<usize> {
    let needle = query.trim().to_lowercase();
    contacts
        .iter()
        .enumerate()
        .filter(|(_, c)| {
            needle.is_empty()
                || c.nickname.to_lowercase().contains(&needle)
                || c.remark.to_lowercase().contains(&needle)
        })
        .map(|(i, _)| i)
        .collect()
}

/// 按最后沟通时间倒序（无时间的排在后面）。
pub fn sort_contacts_by_last_active(contacts: &[Contact]) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..contacts.len()).collect();
    idx.sort_by(|a, b| contacts[*b].last_active.cmp(&contacts[*a].last_active));
    idx
}

/// 下拉最多显示 `MAX_CONTACT_ITEMS` 条。
pub fn limit_indexes(len: usize, max: usize) -> Vec<usize> {
    (0..len.min(max)).collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MentionTarget {
    pub name: String,
    pub uid: String,
    pub ambiguous: bool,
    pub candidate_count: usize,
}

/// 昵称 → 联系人。
///
/// 同名不同账号必须靠 UI 选择（`picks`：昵称小写 → uid）来定；没有 picks 时，
/// 若唯一命中且「有真实关系」就用它，否则判歧义、调用方一条都不发。
pub fn resolve_mentions(
    names: &[String],
    contacts: &[Contact],
    picks: &[(String, String)],
) -> Vec<MentionTarget> {
    let mut out: Vec<MentionTarget> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for name in names {
        let key = name.to_lowercase();
        if key.is_empty() || seen.contains(&key) {
            continue;
        }
        seen.push(key.clone());

        let mut cands: Vec<usize> = Vec::new();
        for (i, c) in contacts.iter().enumerate() {
            if c.uid.is_empty() {
                continue;
            }
            if (c.nickname.to_lowercase() == key || c.remark.to_lowercase() == key)
                && !cands.iter().any(|j| contacts[*j].uid == c.uid)
            {
                cands.push(i);
            }
        }

        let picked = picks
            .iter()
            .find(|(k, _)| *k == key)
            .and_then(|(_, uid)| cands.iter().find(|j| contacts[**j].uid == *uid).copied());

        let target = if let Some(j) = picked {
            MentionTarget {
                name: name.clone(),
                uid: contacts[j].uid.clone(),
                ambiguous: false,
                candidate_count: cands.len(),
            }
        } else if cands.len() == 1 {
            MentionTarget {
                name: name.clone(),
                uid: contacts[cands[0]].uid.clone(),
                ambiguous: false,
                candidate_count: 1,
            }
        } else if cands.len() > 1 {
            let real: Vec<usize> = cands
                .iter()
                .copied()
                .filter(|j| contacts[*j].link_type > 0)
                .collect();
            if real.len() == 1 {
                MentionTarget {
                    name: name.clone(),
                    uid: contacts[real[0]].uid.clone(),
                    ambiguous: false,
                    candidate_count: cands.len(),
                }
            } else {
                MentionTarget {
                    name: name.clone(),
                    uid: String::new(),
                    ambiguous: true,
                    candidate_count: cands.len(),
                }
            }
        } else {
            MentionTarget {
                name: name.clone(),
                uid: String::new(),
                ambiguous: false,
                candidate_count: 0,
            }
        };
        out.push(target);
    }
    out
}

// ---------------------------------------------------------------------------
// 文案（@ 通知与转发是两套，改一个不要带上另一个）
// ---------------------------------------------------------------------------

pub fn make_notify_text(sender: &str, text: &str, page_url: &str) -> String {
    let from = if sender.trim().is_empty() {
        "你的朋友"
    } else {
        sender.trim()
    };
    let mut out = format!("【灵感笔记】{from} 在灵感笔记 @了你：\n\n{text}");
    let url = page_url.trim();
    if !url.is_empty() {
        out.push_str("\n\n查看完整笔记：");
        out.push_str(url);
    }
    out
}

pub fn make_share_text(sender: &str, text: &str, page_url: &str) -> String {
    let from = if sender.trim().is_empty() {
        "我"
    } else {
        sender.trim()
    };
    let url = page_url.trim();
    let mut tail = format!("转发自{from}的灵感笔记");
    if !url.is_empty() {
        tail.push_str("，查看完整笔记：");
        tail.push_str(url);
    }
    if text.trim().is_empty() {
        tail
    } else {
        format!("{text}\n\n{tail}")
    }
}

/// HTML 转义（md.js 的 escapeHtml）
pub fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_basic_and_dedup() {
        let tags = extract_tags("#工作 今天写了 #工作 和 #灵感-2 还有 #中文标签");
        assert_eq!(tags, vec!["工作", "灵感-2", "中文标签"]);
    }

    #[test]
    fn tags_accept_leading_digit() {
        assert_eq!(extract_tags("版本 #123 是标签"), vec!["123"]);
        assert_eq!(extract_tags("#6001测评网 上线"), vec!["6001测评网"]);
        // 刻意的代价：日期也会成为标签
        assert_eq!(extract_tags("会议 #2026-12-19 上午"), vec!["2026-12-19"]);
    }

    #[test]
    fn tags_stop_at_punctuation() {
        assert_eq!(extract_tags("看 #日报，然后 #复盘。"), vec!["日报", "复盘"]);
    }

    #[test]
    fn mentions_allow_adjacent_text() {
        assert_eq!(mention_names("讨论@Pitt 的稿子"), vec!["Pitt"]);
    }

    #[test]
    fn mentions_exclude_email() {
        assert_eq!(mention_names("发给 hlf@qzhuli.com 和 @李青蓝"), vec!["李青蓝"]);
    }

    #[test]
    fn day_key_matches_local_date() {
        assert_eq!(day_key(1_767_198_600_000, 480), "2026-01-01");
        assert_eq!(day_key(1_767_198_600_000, 0), "2025-12-31");
    }

    #[test]
    fn filters_are_exclusive() {
        let memos = vec![
            Memo::new("a", 1_767_198_600_000, "#工作 第一条"),
            Memo::new("b", 1_767_198_600_000, "#灵感 第二条"),
            Memo::new("c", 1_767_371_400_000, "#工作 第三条"),
        ];
        assert_eq!(
            filter_indexes(&memos, &Filter::Tag("工作".into()), 480).len(),
            2
        );
        assert_eq!(
            filter_indexes(&memos, &Filter::Day("2026-01-01".into()), 480),
            vec![0, 1]
        );
        assert_eq!(
            filter_indexes(&memos, &Filter::Search("第三".into()), 480),
            vec![2]
        );
    }

    #[test]
    fn counts_by_day_desc() {
        let memos = vec![
            Memo::new("a", 1_767_198_600_000, "x"),
            Memo::new("b", 1_767_198_600_000, "y"),
            Memo::new("c", 1_767_371_400_000, "z"),
        ];
        assert_eq!(
            count_by_day(&memos, 480),
            vec![("2026-01-03".to_string(), 1), ("2026-01-01".to_string(), 2)]
        );
    }

    #[test]
    fn count_tags_sorted_by_count_then_name() {
        let memos = vec![
            Memo::new("a", 0, "#b #a"),
            Memo::new("b", 0, "#a"),
            Memo::new("c", 0, "#c"),
        ];
        let counts = count_tags(&memos);
        assert_eq!(counts[0], ("a".to_string(), 2));
        assert_eq!(counts[1].0, "b");
        assert_eq!(counts[2].0, "c");
    }

    #[test]
    fn contact_limit_is_twenty() {
        let idx = limit_indexes(25, MAX_CONTACT_ITEMS);
        assert_eq!(idx.len(), 20);
        assert_eq!(idx[19], 19);
        assert_eq!(limit_indexes(3, MAX_CONTACT_ITEMS), vec![0, 1, 2]);
    }

    #[test]
    fn contacts_filter_by_nickname_or_remark() {
        let contacts = vec![
            Contact {
                uid: "1".into(),
                nickname: "王晔".into(),
                remark: "客户".into(),
                link_type: 2,
                last_active: "002".into(),
            },
            Contact {
                uid: "2".into(),
                nickname: "李青蓝".into(),
                remark: "".into(),
                link_type: 5,
                last_active: "001".into(),
            },
        ];
        assert_eq!(filter_contacts(&contacts, "客户"), vec![0]);
        assert_eq!(filter_contacts(&contacts, "李"), vec![1]);
        assert_eq!(filter_contacts(&contacts, "").len(), 2);
        assert_eq!(sort_contacts_by_last_active(&contacts), vec![0, 1]);
        assert_eq!(link_type_label(5), "在职同事");
        assert_eq!(link_type_label(0), "陌生人");
    }

    #[test]
    fn resolve_prefers_pick() {
        let contacts = vec![
            Contact {
                uid: "100".into(),
                nickname: "王晔".into(),
                remark: "".into(),
                link_type: 0,
                last_active: "2".into(),
            },
            Contact {
                uid: "200".into(),
                nickname: "王晔".into(),
                remark: "".into(),
                link_type: 2,
                last_active: "1".into(),
            },
        ];
        let names = vec!["王晔".to_string()];
        let picked = resolve_mentions(&names, &contacts, &[("王晔".into(), "100".into())]);
        assert_eq!(picked[0].uid, "100");

        let auto = resolve_mentions(&names, &contacts, &[]);
        assert_eq!(auto[0].uid, "200");

        let both_strangers: Vec<Contact> = contacts
            .iter()
            .map(|c| Contact {
                link_type: 0,
                ..c.clone()
            })
            .collect();
        let amb = resolve_mentions(&names, &both_strangers, &[]);
        assert!(amb[0].ambiguous);
        assert_eq!(amb[0].uid, "");
        assert_eq!(amb[0].candidate_count, 2);

        // 过期 picks（uid 已不在候选里）退回昵称匹配
        let stale = resolve_mentions(&names, &contacts, &[("王晔".into(), "999".into())]);
        assert_eq!(stale[0].uid, "200");
    }

    #[test]
    fn notify_and_share_texts_differ() {
        assert_eq!(
            make_notify_text("张三", "正文", "https://x/1"),
            "【灵感笔记】张三 在灵感笔记 @了你：\n\n正文\n\n查看完整笔记：https://x/1"
        );
        assert_eq!(
            make_share_text("张三", "正文", "https://x/1"),
            "正文\n\n转发自张三的灵感笔记，查看完整笔记：https://x/1"
        );
        assert!(!make_share_text("张三", "正文", "https://x/1").contains("【灵感笔记】"));
    }

    #[test]
    fn escape_html_escapes_specials() {
        assert_eq!(
            escape_html("<b>&\"</b>"),
            "&lt;b&gt;&amp;&quot;&lt;/b&gt;"
        );
    }

    #[test]
    fn parse_line_round_trip_escapes() {
        let memo = parse_memo_line("m1\t1767198600000\t第一行\\n#工作 第二行").unwrap();
        assert_eq!(memo.id, "m1");
        assert_eq!(memo.created_at, 1_767_198_600_000);
        assert_eq!(memo.content, "第一行\n#工作 第二行");
        assert_eq!(memo.tags, vec!["工作"]);
        assert_eq!(escape_field(&memo.content), "第一行\\n#工作 第二行");

        assert!(parse_memo_line("缺时间戳").is_none());
        assert!(parse_memo_line("m1\tabc\t正文").is_none());
        assert!(parse_memo_line("m1\t123\t").is_some());
        assert!(parse_memo_line("\t123\t正文").is_none());
    }

    #[test]
    fn stats_counts() {
        let memos = vec![
            Memo::new("a", 1_767_198_600_000, "#工作 一"),
            Memo::new("b", 1_767_371_400_000, "#工作 #生活 二"),
        ];
        let s = stats(&memos, 480);
        assert_eq!(s.memos, 2);
        assert_eq!(s.tags, 2);
        assert_eq!(s.days, 2);
    }
}
