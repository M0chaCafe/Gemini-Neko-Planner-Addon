#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ADDON_ID = 'neko-planner-addon';
const ADDON_DIR = process.env.NEKO_PLANNER_DATA_DIR
  ? path.resolve(process.env.NEKO_PLANNER_DATA_DIR)
  : path.join(os.homedir(), '.gemini', 'config', 'plugins', ADDON_ID);
const DATA_PATH = path.join(ADDON_DIR, 'planner_data.json');

const TRACK_PALETTE = [
  '#8b5cf6',
  '#0ea5e9',
  '#ec4899',
  '#10b981',
  '#f59e0b',
  '#6366f1',
  '#14b8a6',
  '#f97316'
];

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function loadExistingData() {
  fs.mkdirSync(ADDON_DIR, { recursive: true });
  try {
    if (fs.existsSync(DATA_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          updatedAt: Number(parsed.updatedAt) || Date.now(),
          plans: Array.isArray(parsed.plans) ? parsed.plans : [],
          blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
          stats: parsed.stats || {
            todayDate: todayKey(),
            todayPomodoros: 0,
            todayFocusMinutes: 0,
            totalPomodoros: 0,
            totalFocusMinutes: 0
          }
        };
      }
    }
  } catch {}
  return {
    version: 1,
    updatedAt: Date.now(),
    plans: [],
    blocks: [],
    stats: {
      todayDate: todayKey(),
      todayPomodoros: 0,
      todayFocusMinutes: 0,
      totalPomodoros: 0,
      totalFocusMinutes: 0
    }
  };
}

function aggregatePlan(rawInput) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const pace = ['relaxed', 'normal', 'intense'].includes(input.pace) ? input.pace : 'normal';
  const strategy = ['interleaved', 'grouped', 'sequential'].includes(input.aggregationStrategy)
    ? input.aggregationStrategy
    : 'interleaved';

  const paceScale = pace === 'intense' ? 1.2 : (pace === 'relaxed' ? 0.85 : 1.0);
  const inferMinutes = (complexity, explicitMin, mode) => {
    if (mode === 'memo') return 0;
    const n = Number(explicitMin);
    if (Number.isFinite(n) && n >= 5 && n <= 180) return Math.round(n);
    const base = complexity === 'high' ? 40 : (complexity === 'low' ? 15 : 25);
    return Math.max(10, Math.min(90, Math.round((base * paceScale) / 5) * 5));
  };

  const planId = genId('plan');
  const tracksMeta = [];
  let rawBlocks = [];

  if (Array.isArray(input.tracks) && input.tracks.some((t) => Array.isArray(t && t.blocks))) {
    const queues = input.tracks.map((t, i) => {
      const tid = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `trk_${i + 1}`;
      const tname = String(t.name || `任务 ${i + 1}`).trim().slice(0, 32);
      const tcol = typeof t.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(t.color.trim())
        ? t.color.trim()
        : TRACK_PALETTE[i % TRACK_PALETTE.length];
      tracksMeta.push({ id: tid, name: tname, color: tcol });
      const items = Array.isArray(t.blocks) ? t.blocks : [];
      return items.map((item) => ({
        ...item,
        trackId: tid,
        trackName: tname,
        trackColor: tcol
      }));
    });

    if (strategy === 'interleaved') {
      let round = 0;
      let hasMore = true;
      while (hasMore) {
        hasMore = false;
        for (const q of queues) {
          if (round < q.length) {
            rawBlocks.push(q[round]);
            hasMore = true;
          }
        }
        round += 1;
      }
    } else {
      for (const q of queues) {
        rawBlocks.push(...q);
      }
    }
  } else {
    const trackMap = new Map();
    if (Array.isArray(input.tracks)) {
      input.tracks.forEach((t, i) => {
        const tid = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `trk_${i + 1}`;
        const tname = String(t.name || `任务 ${i + 1}`).trim().slice(0, 32);
        const tcol = typeof t.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(t.color.trim())
          ? t.color.trim()
          : TRACK_PALETTE[i % TRACK_PALETTE.length];
        const meta = { id: tid, name: tname, color: tcol };
        tracksMeta.push(meta);
        trackMap.set(tid, meta);
        trackMap.set(tname, meta);
      });
    }
    const list = Array.isArray(input.blocks) ? input.blocks : [];
    rawBlocks = list.map((item) => {
      const key = item.trackId || item.trackName || '';
      let meta = key ? trackMap.get(key) : null;
      if (!meta && item.trackName) {
        const idx = tracksMeta.length;
        meta = {
          id: `trk_${idx + 1}`,
          name: String(item.trackName).trim().slice(0, 32),
          color: TRACK_PALETTE[idx % TRACK_PALETTE.length]
        };
        tracksMeta.push(meta);
        trackMap.set(meta.id, meta);
        trackMap.set(meta.name, meta);
      }
      return {
        ...item,
        trackId: meta ? meta.id : 'trk_1',
        trackName: meta ? meta.name : (input.title || '主任务'),
        trackColor: meta ? meta.color : TRACK_PALETTE[0]
      };
    });
    if (tracksMeta.length === 0) {
      tracksMeta.push({
        id: 'trk_1',
        name: String(input.title || '主任务').trim().slice(0, 32),
        color: TRACK_PALETTE[0]
      });
    }
  }

  const plan = {
    id: planId,
    title: String(input.title || 'AI 规划日程').trim().slice(0, 100),
    sourcePrompt: String(input.sourcePrompt || '').trim().slice(0, 2000),
    pace,
    targetHorizon: String(input.targetHorizon || '').trim().slice(0, 80),
    isMultitask: tracksMeta.length > 1,
    tracks: tracksMeta,
    aggregationStrategy: strategy,
    createdAt: Date.now(),
    status: 'active'
  };

  const autoConfirm = Boolean(input.autoConfirm);
  const blocks = rawBlocks.slice(0, 80).map((b, idx) => {
    const mode = b.mode === 'memo' ? 'memo' : 'pomodoro';
    const complexity = ['low', 'medium', 'high'].includes(b.complexity) ? b.complexity : 'medium';
    const suggested = inferMinutes(complexity, b.suggestedMinutes ?? b.durationMinutes, mode);
    return {
      id: genId('blk'),
      planId,
      trackId: b.trackId,
      trackName: String(b.trackName || '').trim().slice(0, 32),
      trackColor: b.trackColor || TRACK_PALETTE[idx % TRACK_PALETTE.length],
      title: String(b.title || `任务块 ${idx + 1}`).trim().slice(0, 120),
      description: String(b.description || '').trim().slice(0, 400),
      dayLabel: String(b.dayLabel || '').trim().slice(0, 28),
      order: idx + 1,
      mode,
      suggestedMinutes: suggested,
      durationMinutes: suggested,
      complexity,
      confirmed: autoConfirm,
      status: 'todo',
      completedPomodoros: 0,
      totalFocusedSec: 0,
      createdAt: Date.now(),
      completedAt: null
    };
  });

  return { plan, blocks };
}

function saveDataAtomic(data) {
  fs.mkdirSync(ADDON_DIR, { recursive: true });
  data.updatedAt = Date.now();
  const tmp = `${DATA_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_PATH);
}

function parseArgs(argv) {
  const args = { file: '', json: '', stdin: false, replace: false, list: false, autoConfirm: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file' || a === '-f') args.file = argv[++i] || '';
    else if (a === '--json' || a === '-j') args.json = argv[++i] || '';
    else if (a === '--stdin') args.stdin = true;
    else if (a === '--replace') args.replace = true;
    else if (a === '--list') args.list = true;
    else if (a === '--auto-confirm') args.autoConfirm = true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    const cur = loadExistingData();
    console.log(JSON.stringify({
      ok: true,
      dataPath: DATA_PATH,
      stats: cur.stats,
      plansCount: cur.plans.length,
      blocksCount: cur.blocks.length,
      draftCount: cur.blocks.filter((b) => !b.confirmed && b.status !== 'done').length,
      blocks: cur.blocks.map((b) => ({
        id: b.id,
        track: b.trackName,
        title: b.title,
        dayLabel: b.dayLabel,
        mode: b.mode,
        minutes: b.durationMinutes,
        confirmed: b.confirmed,
        status: b.status
      }))
    }, null, 2));
    return;
  }

  let rawText = '';
  if (args.file) {
    rawText = fs.readFileSync(path.resolve(args.file), 'utf8');
  } else if (args.json) {
    rawText = args.json;
  } else if (args.stdin || !process.stdin.isTTY) {
    rawText = fs.readFileSync(0, 'utf8');
  } else {
    console.error('Usage: node import_plan.cjs (--file <plan.json> | --json <str> | --stdin | --list) [--replace] [--auto-confirm]');
    process.exit(1);
  }

  const parsed = JSON.parse(rawText);
  if (args.autoConfirm) parsed.autoConfirm = true;
  const { plan, blocks } = aggregatePlan(parsed);
  if (blocks.length === 0) {
    console.error(JSON.stringify({ ok: false, error: 'Plan contains 0 blocks' }));
    process.exit(1);
  }

  const cur = loadExistingData();
  if (args.replace) {
    cur.plans = [plan];
    cur.blocks = blocks.map((b, i) => ({ ...b, order: i + 1 }));
  } else {
    cur.plans = [plan, ...cur.plans].slice(0, 30);
    const maxOrder = cur.blocks.reduce((m, b) => Math.max(m, Number(b.order) || 0), 0);
    cur.blocks = [...cur.blocks, ...blocks.map((b, i) => ({ ...b, order: maxOrder + i + 1 }))];
  }
  saveDataAtomic(cur);

  console.log(JSON.stringify({
    ok: true,
    dataPath: DATA_PATH,
    planId: plan.id,
    planTitle: plan.title,
    isMultitask: plan.isMultitask,
    tracks: plan.tracks.map((t) => t.name),
    addedBlocks: blocks.length,
    totalBlocks: cur.blocks.length
  }, null, 2));
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: String(err && err.message || err) }));
    process.exit(1);
  }
}

module.exports = { aggregatePlan };
