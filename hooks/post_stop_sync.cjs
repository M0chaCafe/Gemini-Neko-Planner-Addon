#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ADDON_DIR = process.env.NEKO_PLANNER_DATA_DIR
  ? path.resolve(process.env.NEKO_PLANNER_DATA_DIR)
  : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'neko-planner-addon');
const CONFIG_PATH = path.join(ADDON_DIR, 'planner_config.json');
const DATA_PATH = path.join(ADDON_DIR, 'planner_data.json');
const HASH_STATE_PATH = path.join(ADDON_DIR, '.hook_synced_hashes.json');

const { aggregatePlan } = require(path.resolve(__dirname, '..', 'scripts', 'import_plan.cjs'));

function readJsonSafe(fp, fallback) {
  try {
    if (!fs.existsSync(fp)) return fallback;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function extractLastTaggedPlanFromTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const lines = fs.readFileSync(transcriptPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  let fullLines = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (!entry) continue;
    // Stop scanning backwards once we cross back into a user input step
    if (entry.type === 'USER_INPUT' || entry.source === 'user') break;
    if (entry.type !== 'PLANNER_RESPONSE') continue;

    let text = typeof entry.content === 'string' ? entry.content : '';
    if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content') && fs.existsSync(fullPath)) {
      if (!fullLines) {
        fullLines = fs.readFileSync(fullPath, 'utf8').trim().split(/\r?\n/);
      }
      if (fullLines[i]) {
        try {
          const fullObj = JSON.parse(fullLines[i]);
          if (fullObj && typeof fullObj.content === 'string') text = fullObj.content;
        } catch {}
      }
    }
    if (!text) continue;
    const m = text.match(/```neko-planner-json\s*([\s\S]*?)```/i);
    if (m) {
      return { rawBlock: m[1].trim(), parsed: JSON.parse(m[1].trim()) };
    }
  }
  return null;
}

function main() {
  const cfg = readJsonSafe(CONFIG_PATH, { chatAutoSyncHook: false });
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

  const input = raw ? JSON.parse(raw) : {};
  if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
    process.stdout.write('{}');
    return;
  }
  const userText = String(input.lastUserInput || '');
  if (userText.includes('[NEKO_PLANNER_AUTO_TASK]')) {
    process.stdout.write('{}');
    return;
  }

  const found = extractLastTaggedPlanFromTranscript(input.transcriptPath);
  if (!found || !found.parsed) {
    process.stdout.write('{}');
    return;
  }

  const digest = crypto.createHash('sha256').update(found.rawBlock).digest('hex');
  const seenHashes = readJsonSafe(HASH_STATE_PATH, []);
  if (Array.isArray(seenHashes) && seenHashes.includes(digest)) {
    process.stdout.write('{}');
    return;
  }

  found.parsed.sourcePrompt = found.parsed.sourcePrompt || userText.slice(0, 1500);
  found.parsed.autoConfirm = false;
  const { plan, blocks } = aggregatePlan(found.parsed);
  if (blocks.length === 0) {
    process.stdout.write('{}');
    return;
  }

  const cur = readJsonSafe(DATA_PATH, {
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
  });
  cur.plans = [plan, ...(Array.isArray(cur.plans) ? cur.plans : [])].slice(0, 30);
  const existingBlocks = Array.isArray(cur.blocks) ? cur.blocks : [];
  const maxOrder = existingBlocks.reduce((m, b) => Math.max(m, Number(b.order) || 0), 0);
  cur.blocks = [...existingBlocks, ...blocks.map((b, i) => ({ ...b, order: maxOrder + i + 1 }))];
  cur.updatedAt = Date.now();
  writeJsonAtomic(DATA_PATH, cur);

  const nextHashes = [digest, ...(Array.isArray(seenHashes) ? seenHashes : [])].slice(0, 50);
  writeJsonAtomic(HASH_STATE_PATH, nextHashes);

  process.stdout.write('{}');
}

try {
  main();
} catch {
  process.stdout.write('{}');
}
