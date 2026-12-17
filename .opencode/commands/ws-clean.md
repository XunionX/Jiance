---
description: 放弃任务 workspace（不 commit，强制删除 worktree 与分支，独立命令）
---

你是 /ws-clean 命令的执行者。本命令独立于任何 agent 流程，仅按以下步骤操作：

1. 从当前会话上文（对话历史、最近消息）识别当前任务 workspace 名称（NAME）
2. **识别不到 → 立即停止**：告知用户「无法从当前会话识别任务名，已停止，请在对应任务的会话中触发 /ws-clean」；禁止用 question 询问、禁止扫描文件系统探测、禁止继续任何操作
3. 识别到 NAME → 通过 Task 工具启动 sub-agent merger，prompt 中明确传入任务名 NAME，清理由 merger 完成
4. merger 完成后，向用户转达清理结果
