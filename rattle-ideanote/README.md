# 灵感笔记 · Rattle 重写（研究分支）

本目录是 `feat/rattle-rewrite` 分支上的实验：用 [Rattle](https://github.com/anthropics/rattle) 重写
灵感笔记的**核心领域逻辑**。桌面端应用本身没有重写，原因见下面「能力边界」。

## 一句话结论

Rattle 只支持 x86-64 Linux，没有 GUI、没有 HTTP/TLS 客户端、没有包管理器，所以
Electron 界面 + Q助理同步 + 图片上传这一整层无法用 Rattle 实现。
**能重写的是纯函数层**：标签提取、@ 提及解析、互斥筛选、按天统计、联系人排序与同名消歧、
@ 通知与转发文案。这些正是桌面端里最容易被回归的地方，也是最值得做形式化验证的部分。

## 能力边界（Rattle 研究结论）

| 灵感笔记现有能力 | 实现载体 | Rattle 能否重写 |
|---|---|---|
| 窗口 / 编辑器 / 热力图 | Electron + Chromium 渲染层 | 不能：无 GUI，目标只有 x86-64 Linux |
| Q助理扫码登录 / 双向同步 | HTTP + HMAC 签名 + 中转服务 | 不能：没有 HTTP 客户端与 JSON 库 |
| 图片上传 / 七牛直传 | fetch + FormData | 不能：同上 |
| @ 通知 / 转发到会话 | spawn qz CLI 子进程 | 不能：不能启动进程（`os::linux` 仅少量系统调用） |
| 标签、@、筛选、统计、文案 | 纯字符串/整数逻辑 | **能**：本目录已实现 |

## 目录

```
rattle-ideanote/
├── MODULE.bazel          # 独立 Bazel 模块，local_path_override 指向本机 Rattle 仓库
├── core/src/lib.rt       # ideanote_core（Rattle）：核心纯函数 + 15 个 #[test]
├── cli/src/main.rt       # ideanote_cli（Rattle）：从 stdin 读导出数据，做统计与筛选
├── cli/sample.tsv        # 示例数据（id \t 毫秒时间戳 \t 正文）
└── rust-core/            # ideanote_core 的 Rust 实现（能真跑，见下节）
    ├── Cargo.toml
    └── src/{lib.rs,main.rs}
```

## Rust 版（`rust-core/`，可编译可运行）

Rattle 只支持 x86-64 Linux，无法进客户端；同一套逻辑用 Rust 重写了一份，
零外部依赖、跨平台、可直接被 Tauri 后端或服务器复用。

```sh
cd rust-core
cargo test                                   # 16 个单测
cargo run -- stats   < ../cli/sample.tsv
cargo run -- tag 工作 < ../cli/sample.tsv
cargo run -- day 2026-01-01 < ../cli/sample.tsv
cargo run -- search 复盘 < ../cli/sample.tsv
cargo run -- export  < ../cli/sample.tsv      # 回写，验证转义对称
```

验证状态：`cargo test` 16 通过；与桌面端 JS 实现做交叉校验 9/9 一致
（统计行、三类命中数、三类命中 id、@ 提及邮箱排除、导出逐字节一致）。

## 影子比对（真实数据）

`scripts/shadow-compare.js` 拿本机真实缓存（只读）里的全部笔记，同时跑 Rust 实现与
桌面端线上实现（直接 `require` `renderer/tags.js` / `qz/cli.js`），逐条比对：

```sh
cargo build --manifest-path rattle-ideanote/rust-core/Cargo.toml
TZ=Asia/Shanghai node rattle-ideanote/scripts/shadow-compare.js           # 全量
TZ=Asia/Shanghai node rattle-ideanote/scripts/shadow-compare.js --limit 20 --verbose
```

覆盖：导出回写逐字节、统计行、逐条标签提取、全部标签筛选、全部日期筛选、
搜索抽样（40 词）、逐条 @ 提及。退出码 0/1/2 = 一致/有差异/环境问题。
最近一次：529 条真实笔记、31 标签、283 天、40 词，**7 项全过，2.1 秒**。

数据格式：每行 `id \t 毫秒时间戳 \t 正文`，正文里的换行写成 `\n`、制表符写成 `\t`。
时区固定东八区（480 分钟），与桌面端 `dayKey()` 的本地日期一致。

## 构建（需要 x86-64 Linux）

Rattle 是研究预览版，工具链要从源码 bootstrap：

- x86-64 Linux + AVX2、16 GiB 内存（bootstrap 要 32 GiB）、约 10 GB 磁盘
- gcc、rustup、Bazelisk（命令名叫 `bazel`）
- 在 Rattle 仓库根跑 `./bootstrap.sh`，4–6 小时；产物是 `build/rattle`

然后在本目录：

```sh
bazel test //core:core_test                       # 跑 #[test]
bazel run //cli:ideanote_cli -- stats < cli/sample.tsv
bazel run //cli:ideanote_cli -- tag 工作 < cli/sample.tsv
bazel run //cli:ideanote_cli -- day 2026-01-01 < cli/sample.tsv
bazel run //cli:ideanote_cli -- search 复盘 < cli/sample.tsv
bazel run //cli:ideanote_cli -- mentions '讨论@Pitt 的稿子'
```

先改 `MODULE.bazel` 里 `local_path_override` 的 path，指向你本机的 `rattle/rattle` 目录。

## 验证状态（必须诚实标注）

- **编译与 `#[test]` 未验证**：开发机是 macOS arm64、16 GiB、没有 Docker 与 Bazel，
  Rattle 不接受 macOS 目标，本机无法跑编译器。
- **语义基线已验证**：`core/src/lib.rt` 里每个断言的输入都喂给桌面端现有的
  `renderer/tags.js` 与 `qz/cli.js` 跑了一遍，13/13 与预期一致（脚本见知识库文档）。
  也就是说测试期望值来自现有实现，不是凭 Rattle 侧猜的。
- **没有证明（proof）**：全部用 `#![dialect(Rust)]` 写，只求内存安全验证，
  没有写 `requires` / `ensures` 契约与 AnTT 证明。要做功能正确性证明，
  得先有能跑编译器的 Linux 环境，再按 `rattle/docs/GUIDE.md` 逐函数补契约。

## 后续

1. 在 x86-64 Linux 上 bootstrap 工具链，跑 `bazel test //core:core_test` 与 CLI 命令。
2. 把 `ideanote_core` 的纯函数接进桌面端做交叉校验（同一批样例，两边输出必须一致）。
3. 需要强保证的函数（标签提取、同名消歧）再补 AnTT 契约与证明。
