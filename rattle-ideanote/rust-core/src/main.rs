//! 灵感笔记核心逻辑的命令行入口：把导出的笔记喂给 `ideanote_core`，做统计与筛选。
//!
//! 用法：
//!   idea-note-core-cli stats   < memos.tsv
//!   idea-note-core-cli tag 工作 < memos.tsv
//!   idea-note-core-cli day 2026-01-01 < memos.tsv
//!   idea-note-core-cli search 周报 < memos.tsv
//!   idea-note-core-cli mentions '讨论@Pitt 的稿子'
//!
//! 时区固定东八区（480 分钟），与桌面端本地日期一致。

use std::io::{self, BufRead, Write};

use ideanote_core::{
    Filter, Memo, count_by_day, count_tags, escape_field, filter_indexes, mention_names,
    parse_memo_line, stats,
};

const TZ_OFFSET_MINUTES: i64 = 480;

fn read_memos() -> Vec<Memo> {
    let stdin = io::stdin();
    let mut memos = Vec::new();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        match parse_memo_line(&line) {
            Some(m) => memos.push(m),
            None => eprintln!("跳过格式不对的行：{}", line.chars().take(40).collect::<String>()),
        }
    }
    memos
}

fn print_stats(memos: &[Memo]) {
    let s = stats(memos, TZ_OFFSET_MINUTES);
    println!("笔记 {} 条 / 标签 {} 个 / 有记录 {} 天", s.memos, s.tags, s.days);

    println!("标签 Top 5：");
    for (name, count) in count_tags(memos).iter().take(5) {
        println!("  #{name} {count}");
    }

    println!("最近 5 天：");
    for (day, count) in count_by_day(memos, TZ_OFFSET_MINUTES).iter().take(5) {
        println!("  {day} {count}");
    }
}

fn print_hits(memos: &[Memo], filter: &Filter) {
    let hits = filter_indexes(memos, filter, TZ_OFFSET_MINUTES);
    println!("命中 {} 条：", hits.len());
    for i in hits {
        let memo = &memos[i];
        let first = memo.content.lines().next().unwrap_or("");
        println!("  [{}] {}", memo.id, first);
    }
}

fn print_export(memos: &[Memo]) {
    // 回写规范化后的导出格式：可用于验证 escape/unescape 对称
    for m in memos {
        println!("{}\t{}\t{}", m.id, m.created_at, escape_field(&m.content));
    }
}

fn print_tags(memos: &[Memo]) {
    // 每行 `id \t tag1|tag2|...`，供影子比对逐条对比标签提取
    for m in memos {
        println!("{}\t{}", m.id, m.tags.join("|"));
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let memos = read_memos();

    let Some(mode) = args.get(1).map(String::as_str) else {
        print_stats(&memos);
        return;
    };

    match mode {
        "stats" => print_stats(&memos),
        "export" => print_export(&memos),
        "tags" => print_tags(&memos),
        "tag" | "day" | "search" => {
            let Some(value) = args.get(2) else {
                eprintln!("缺少参数：{mode}");
                std::process::exit(2);
            };
            let filter = match mode {
                "tag" => Filter::Tag(value.clone()),
                "day" => Filter::Day(value.clone()),
                _ => Filter::Search(value.clone()),
            };
            print_hits(&memos, &filter);
        }
        "mentions" => {
            let Some(text) = args.get(2) else {
                eprintln!("缺少参数：mentions <正文>");
                std::process::exit(2);
            };
            let names = mention_names(text);
            println!("@ 提及 {} 人：{}", names.len(), names.join(", "));
        }
        other => {
            eprintln!("未知命令：{other}");
            std::process::exit(2);
        }
    }

    let _ = io::stdout().flush();
}
