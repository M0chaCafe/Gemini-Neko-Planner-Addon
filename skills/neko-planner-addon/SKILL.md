---
name: neko-planner-addon
description: 将用户的学习/工作计划书或提示词拆解为可执行的小块（支持 Multitask 多任务分别分块再交错/分组聚合），基于总体时间与任务复杂度推断每个小块的番茄钟默认时长或无定时备忘录，并直接同步到 Antigravity 桌宠猫娘的日程与番茄钟对话框。
---

# 猫娘日程与番茄钟规划 Skill (`neko-planner-addon`)

当用户提交计划书、目标描述或提到「规划日程」「同步到桌宠番茄钟」「拆解任务块」「查看我的番茄钟日程」时，严格按照以下步骤执行：

## 1. 规划与拆解原则

1. **识别单任务 vs 多任务（Multitask）**：
   - 如果用户同时推进多个目标（例如任务 A：高等数学复习，任务 B：英语六级备考），**必须**为每个并行目标在 `tracks` 中建立独立轨道，分别拆分为粒度合理的 `blocks`，再设置 `aggregationStrategy`（默认 `"interleaved"` 交错进行，若用户要求逐项集中完成再切换则用 `"grouped"` 顺序进行）。
2. **基于总期望时间、节奏急缓与复杂度推断默认番茄时长**：
   - `pace`: `"relaxed"`（悠闲，15~25m为主） / `"normal"`（适中，25~35m为主） / `"intense"`（冲刺，35~50m为主）。
   - `complexity`: `"low"` / `"medium"` / `"high"`。
   - 每个定时小块给出合理的 `suggestedMinutes`（5~90 的 5 的倍数整数）。
   - 对于不需要倒计时的纯提醒、资料准备、零碎检查项，设置 `"mode": "memo"` 且 `"suggestedMinutes": 0`（作为无定时备忘录放置）。
3. **默认生成待确认草案**：
   - 除非用户明确要求「直接确认不需要我微调」，否则不要传 `--auto-confirm`，让用户在桌宠对话框里可以逐块确认默认时长、修改分钟数或切换为备忘录。

## 2. 计划 JSON 格式规范

```json
{
  "title": "高数 + 英语六级两周冲刺",
  "targetHorizon": "2周，每天约2小时",
  "pace": "normal",
  "aggregationStrategy": "interleaved",
  "tracks": [
    {
      "id": "trk_math",
      "name": "高等数学",
      "blocks": [
        {
          "title": "极限与连续核心概念梳理",
          "description": "整理重要极限公式、无穷小等价替换与间断点分类",
          "dayLabel": "Day 1",
          "mode": "pomodoro",
          "complexity": "medium",
          "suggestedMinutes": 30
        }
      ]
    },
    {
      "id": "trk_eng",
      "name": "英语六级",
      "blocks": [
        {
          "title": "高频核心词汇 Unit 1",
          "description": "背诵 50 词并用自测法复盘生词",
          "dayLabel": "Day 1",
          "mode": "pomodoro",
          "complexity": "low",
          "suggestedMinutes": 20
        },
        {
          "title": "下载近三年六级真题 PDF",
          "description": "整理到学习目录备用",
          "dayLabel": "Day 1",
          "mode": "memo",
          "complexity": "low",
          "suggestedMinutes": 0
        }
      ]
    }
  ]
}
```

## 3. 写入并实时同步到桌宠

将上述 JSON 写入一个临时文件（例如在 scratch 目录中保存 `plan.json`），然后调用拓展包自带的导入脚本：

- **Windows / macOS / Linux 通用命令**：
  ```bash
  node ~/.gemini/config/plugins/neko-planner-addon/scripts/import_plan.cjs --file "<plan.json 路径>"
  ```
  - 若用户要求替换原有日程，追加 `--replace`。
  - 若需查看当前桌宠中的所有任务块与今日番茄统计，执行：
    ```bash
    node ~/.gemini/config/plugins/neko-planner-addon/scripts/import_plan.cjs --list
    ```

导入成功后，Antigravity 主进程会自动监测文件变更并实时刷新桌宠对话框，提醒用户点击桌宠确认各任务块的番茄时长或切换为备忘录。随后向用户清晰汇报已生成的轨道、小块数量和聚合顺序即可。
