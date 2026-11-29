# 合成观测作业语言（OJL）与本地 Worker 线程执行

志愿者手持工具把照片旁的非图像标注排成整数段，后台 Worker 整理可公开的观察片段。
本项目实现一套作业语言及其本地线程执行栈：描述只读借阅、独占修改、缓冲移交与收回后继续编辑，
在**拷贝次数受限**的设备上判断承诺的可用视图能否保留，并据 Worker 的实际消息核定移交与回收事实。

`fixtures/program.txt` 保存源声明，`fixtures/records.json` 保存同构的工位/业务记录。
二者的原始字节 SHA-256 记录在 `fixtures/manifest.json`，读取入口会先核对清单。

## 交换约定

- 视图偏移和长度均为字节，区间左闭右开 `[lo, hi)`。
- `copies` 是一次作业可额外物化的缓冲区数；`target <名称> copies <n>` 声明设备目标。
- `workerGeneration` 与 job 对合唯一；回执中 `claimedSpan` 是 Worker 实际声明写入的范围。
- 视图**相交**（字节区间重叠）与**共用同一底层缓冲**（别名，区间可不相交）是两件不同的事：
  移交底层 `ArrayBuffer` 会让同一缓冲上的全部别名在主线程立即 detach。

## 作业语言

```text
let raw = buffer samples[12]          # 登记底层缓冲（来源 + 字节长度）
view left  = raw[0:4]                 # 视图只是缓冲上的区间，不拷贝
view right = raw[4:8]
view check = raw[3:6]                 # 与 left/right 相交

target small copies 0                 # 零拷贝设备
target large copies 1

job index borrow check                # 只读借阅：零拷贝，主线程始终可读
return index as borrowed

job polish modify left target large { # 独占修改：克隆后修改，回收时拼回
  subjob polish-audit of polish copies 1 {
    borrow right                      # 有界子作业，自带拷贝界限
  }
}
return polish as owned                # 收回后主线程可继续编辑

job clean transfer left keep right target small
                                      # 移交底层缓冲；right 是共底别名 -> 编译冲突
job hold borrow tail
suspend hold                          # 只能挂起，等新 Worker
release polish                        # 放弃登记
```

四种访问/生命周期语义：

| 写法 | 语义 | 拷贝需求 |
| --- | --- | --- |
| `borrow v` | 只读借阅，消息不带 transfer，主线程缓冲不 detach | 0 |
| `modify v` | 独占修改；同缓冲仍有受保护视图时克隆，回收后把改动拼回完整副本 | 0 或 1 |
| `transfer v` | 底层 `ArrayBuffer` 真实移交，同缓冲全部别名失效；有承诺保留的视图时必须先克隆 | 0 或 1 |
| `return j as owned/borrowed` | 收回；`owned` 后可继续编辑，`borrowed` 仅结束借阅 | — |
| `suspend j` / `release j` | 挂起等新 Worker / 放弃登记 | — |

## 编译模型（`src/compiler.mjs`）

1. **别名分析**：逐对标注 `sameBuffer` 与 `intersects`，按底层缓冲给出别名组与合并保护区间。
2. **拷贝可行性**：逐作业计算 `copiesNeeded`。`transfer` 一个仍有共底别名的缓冲时，
   即使别名区间不相交也计入 1 份拷贝（`alias-transfer`）；与受保护视图相交则是硬性冲突
   （`overlap-transfer` / `overlap-exclusive`）。超出目标预算报 `copy-budget`，
   子作业超界报 `subjob-budget`。
3. **冲突定位**：每个 `CompileConflict` 携带源稿行号、列号、类别、涉及视图与所需/预算拷贝数。
4. **可运行安排**：相互独立、可确证的作业进入同一波次并行；同视图的修改与借阅拆波。
   冲突作业不会污染波次，只出现在 `suspended` 清单里——独立工作仍可运行。

## 运行时事实核定（`src/runtime.mjs`）

真实使用 `node:worker_threads`，有界 Worker 池按波次派发。编辑台（`Desk`）为每个登记片段维护状态机：

`registered → loaned / exclusive / hardware-transferred → returned`，
旁路 `fault-quarantined`、`suspended`、`released`。

每条 Worker 消息都经 `verifyReceipt` 核定三类事实：

- **授权范围**：`claimedSpan` 超出授权视图 → `out-of-authorization`，片段隔离；
- **结果代次**：`workerGeneration` 与当前作业不符（重启后送回旧作业结果）→ `stale-generation`；
- **移交事实**：`transfer` 作业未随消息退回缓冲 → `missing-transfer`。

事实台账逐条记录 `dispatch / receipt / software-return / hardware-reclaim /
alias-detached / hardware-recycle / suspend / quarantine`，编辑台据此回答：
哪些片段**已真正收回**、哪些**仍不能改**、哪些**只能挂起等新 Worker**。

导入下一份合成观察（`registry.importObservation`）后作业可再次运行；
`registry.queryJob(job)` 可从已登记观察查到该作业实际写入的授权范围与每一代结果。

## 目录

```text
src/
  parser.mjs          作业语言解析器（行式 + 花括号块，错误带源稿位置）
  spans.mjs           区间运算：相交、包含、合并
  compiler.mjs        别名分析、拷贝预算可行性、冲突定位、波次调度
  worker.mjs          Worker 线程：真实 transfer ArrayBuffer，含可注入越规行为
  runtime.mjs         登记台、状态机、回执核定、Worker 池、离线复算
  registry-loader.mjs records.json -> 登记台
  cli.mjs             命令行入口
  errors.mjs          带位置的错误类型
examples/program-full.ojl   覆盖全部语言特性的示例
test/                 node:test 测试（解析/编译/线程事实核定/再导入）
scripts/              联调脚本
```

## 使用

Node.js 24，仅用标准库，无第三方依赖。

```bash
node --test                  # 全部测试（含原有资料交换测试）
node src/cli.mjs compile     # 解析 + 编译：视图关系、冲突与源行、调度波
node src/cli.mjs run         # 本地 Worker 线程真实执行，输出事实台账与编辑台状态
node src/cli.mjs replay      # 不启动线程，仅据 records 回执离线核定
node src/cli.mjs inspect     # 登记台：缓冲、视图、授权范围与结果代次
node input.mjs               # 原有入口：源声明大小与记录根字段
```

所有命令都可再传一个同构资料目录作为参数（如 `node src/cli.mjs compile /path/to/fixtures`）。
