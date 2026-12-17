# 阶段7 · 全量回归（图7，在命名空间内）

```mermaid
flowchart TD
    R1["Task check：全量 e2e + 残留检查"] --> R2{"通过?"}
    R2 -->|否| R3["根因分析 + 写修复任务书文件"] --> R4["executor 按任务书文件版本修复（图9）"]
    R4 --> R4c["static-check / PM 自检 / quick-check 同时开始"]
    R4c --> R4p{"三项都通过?"}
    R4p -->|否：自动返工，不询问用户| R4
    R4p -->|是| R4s["自动按登记格式提交回归修复改动<br/>经 committer 后台执行"]
    R4s --> R4w{"提交完成?"}
    R4w -->|否：等待；失败停止汇报| R4w
    R4w -->|是| R1
    R2 -->|是| R5["正文汇报验收结果 → 等待用户明确指令"]
```

图外口径：ws 路径写入任务书文件；回归修复按 `references/task-review.md` §1 任务书门禁执行（写修复任务书文件后直接调用 executor）；修复完成（static-check、PM 自检、quick-check 全部通过）后，PM 自动按 skill `task-commit` 的登记格式（任务写「回归修复」，内容写回归修复说明）经 committer 后台执行提交，提交完成后再回 R1 继续回归；提交失败停止并汇报；用户有异议按 `pm-workflow` §2.3 处理。通过后的指令——`/ws-merge`（合并交付，通知 merger）/ `/ws-clean`；通过并汇报后停止等待用户明确指令，用户再提调整 → 回阶段6。
