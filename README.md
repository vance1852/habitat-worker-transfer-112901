# 手持观测程序的跨 Worker 传递与片段所有权

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

视图偏移和长度为字节，左闭右开。copies 为一次作业可额外物化的缓冲区数。workerGeneration 与 job 对合唯一，receipts 中 claimedSpan 是 Worker 实际声明写入的范围。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
