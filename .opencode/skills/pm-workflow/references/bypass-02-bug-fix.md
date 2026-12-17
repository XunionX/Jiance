# Bug 修复（图9，MUST）

PM 只管理：写探索任务书文件 → 调 executor 探索 → 写修复任务书文件 → 调 executor 实施；探索发现与实施全程由 executor 按 skill `bug-investigate` 执行（分工与流程细则随对齐内容指给 executor 加载）：

```mermaid
flowchart TD
    B0["报告 bug"] --> B1["对齐目标 + 写探索任务书文件"] --> B2["executor 探索发现<br/>skill bug-investigate：假设 → 复现 → 探针 → 调查报告"]
    B2 --> B3["转交报告 + 候选方案 + 写修复任务书文件"] --> B4["executor 按当前修复任务书版本实施<br/>同 skill：修正 + 清探针 + 补测试"]
    B4 --> B5["static-check / PM 自检 / quick-check 同时开始<br/>三项全部通过"] --> B6["回宿主流程：图5 / 图7 回归"]
```

探索与修复的每次 executor 调用均按 `references/task-review.md` §1 任务书门禁执行（写任务书文件后直接调用 executor）；用户有异议按 `pm-workflow` §2.3 处理。
