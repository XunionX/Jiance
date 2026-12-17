# 合并冲突处理（图8，MUST）

`/ws-merge` 只负责回报 merge 结果（merger 原样回报成功 / 冲突 / 失败，不做解释性指引）。PM 模式触发时：

```mermaid
flowchart TD
    M1["PM 只读探测：git log / diff / status 看双方改动 + 读冲突文件"] --> M2["逐文件判保留 / 合并策略<br/>写任务书文件"] --> M3["executor 按任务书文件版本编辑冲突文件（仅编辑，无 git 操作）"]
    M3 --> M3s["static-check 静态检查<br/>冲突解决改动"]
    M3s --> M3a{"静态检查通过?"}
    M3a -->|否：自动返工，不询问用户| M3
    M3a -->|是| M4["汇报修改完成 + 停止等指令"]
    M4 -->|用户触发 /ws-ckpt| M5["完成 merge commit（自然合并，无特殊步骤）"]
    M5 -->|用户指令| M6["全量回归（图7）"] --> M7["再次 /ws-merge"]
```

图外口径：M2 按 `references/task-review.md` §1 任务书门禁执行（写任务书文件后直接调用 executor）；M4 汇报修改完成后停止等待指令；用户有异议按 `pm-workflow` §2.3 处理。**非 PM 模式触发**只转达冲突结果与文件列表、停止等人工指示。
