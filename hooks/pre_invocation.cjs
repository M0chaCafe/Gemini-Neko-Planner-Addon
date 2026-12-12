#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ADDON_DIR = process.env.NEKO_PLANNER_DATA_DIR
  ? path.resolve(process.env.NEKO_PLANNER_DATA_DIR)
  : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'neko-planner-addon');
const CONFIG_PATH = path.join(ADDON_DIR, 'planner_config.json');

const PLAN_INTENT_RE = /(计划书|学习计划|复习计划|备考计划|工作计划|日程规划|规划一下|排个日程|排一下日程|时间表|排期|番茄钟|待办清单|分块规划|帮我规划|制定.*计划|安排.*计划|study\s+plan|schedule\s+plan|pomodoro|time\s*block)/i;

function readHookConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return { chatAutoSyncHook: false };
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return cfg && typeof cfg === 'object' ? cfg : { chatAutoSyncHook: false };
  } catch {
    return { chatAutoSyncHook: false };
  }
}

function main() {
  const cfg = readHookConfig();
  if (cfg.chatAutoSyncHook !== true) {
    process.stdout.write('{}');
    return;
  }

  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}');
    return;
  }

  let input = {};
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write('{}');
    return;
  }

  // Only inspect at the beginning of each user turn to avoid duplicate injection across tool loops
  if (Number(input.invocationNum) !== 0) {
    process.stdout.write('{}');
    return;
  }

  const userText = String(input.lastUserInput || '').trim();
  if (!userText || userText.includes('[NEKO_PLANNER_AUTO_TASK]')) {
    process.stdout.write('{}');
    return;
  }

  if (!PLAN_INTENT_RE.test(userText)) {
    process.stdout.write('{}');
    return;
  }

  const guidance = [
    '[Neko Planner 自动同步钩子已开启]',
    '用户当前开启了「平时聊天自动识别日程并同步到桌宠番茄钟」开关。',
    '如果本轮用户确实在制定学习/工作计划、日程安排或拆解多任务目标，请在正常回复用户之后，在回复末尾附带一个 ```neko-planner-json ... ``` 代码块（无需运行额外 shell 命令，Stop 钩子会自动静默解析并同步到桌宠待确认草案）：',
    '{"title":"计划总标题","targetHorizon":"周期概述","pace":"relaxed|normal|intense","aggregationStrategy":"interleaved|grouped","tracks":[{"id":"trk_1","name":"子任务名","blocks":[{"title":"具体小块","description":"执行要点","dayLabel":"Day 1","mode":"pomodoro|memo","complexity":"low|medium|high","suggestedMinutes":25}]}]}',
    '注意：多任务（同时进行 A 和 B）请分别建 track；不需定时的事项设 mode="memo" 且 suggestedMinutes=0。如果用户本轮并非制定日程计划（例如仅在讨论代码实现或概念问答），请忽略本提示不要输出该代码块。'
  ].join('\n');

  process.stdout.write(JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: guidance
        }
      }
    ]
  }));
}

try {
  main();
} catch {
  process.stdout.write('{}');
}
