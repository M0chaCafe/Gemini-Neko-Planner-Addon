// ===== NEKO_PLANNER_ADDON_BEGIN =====
(function () {
  try {
    const electron = require('electron');
    const ipcMain = electron && electron.ipcMain;
    const BrowserWindow = electron && electron.BrowserWindow;
    const webContentsMod = electron && electron.webContents;
    if (!ipcMain || globalThis.__NEKO_PLANNER_MAIN__) return;
    globalThis.__NEKO_PLANNER_MAIN__ = true;

    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const http = require('http');
    const https = require('https');
    const crypto = require('crypto');

    const ADDON_ID = 'neko-planner-addon';
    const ADDON_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', ADDON_ID);
    const BASE_PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-neko-cockpit');
    const PET_OVERLAY_HTML_PATH = path.join(ADDON_DIR, 'overlay', 'pet.html');
    const PANEL_OVERLAY_HTML_PATH = path.join(ADDON_DIR, 'overlay', 'panel.html');
    const DATA_PATH = path.join(ADDON_DIR, 'planner_data.json');
    const CONFIG_PATH = path.join(ADDON_DIR, 'planner_config.json');
    const DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
    const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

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

    const DEFAULT_CONFIG = {
      version: 1,
      defaultWorkMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      longBreakEvery: 4,
      autoStartBreak: false,
      soundEnabled: true,
      soundVolume: 0.78,
      showMiniBadge: true,
      defaultTab: 'planner',
      chatAutoSyncHook: false,
      agyModel: 'flash',
      autoArchivePlannerConv: true,
      alwaysOnTopOverlay: false,
      overlayPos: null,
      llm: {
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini'
      }
    };

    function todayKey() {
      const d = new Date();
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }

    function genId(prefix) {
      return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    }

    function clampInt(val, min, max, fallback) {
      const n = Math.round(Number(val));
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, n));
    }

    function clampFloat(val, min, max, fallback) {
      const n = Number(val);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, n));
    }

    function ensureDir() {
      try {
        fs.mkdirSync(ADDON_DIR, { recursive: true });
      } catch {}
    }

    function defaultData() {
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

    function normalizeStats(raw) {
      const td = todayKey();
      const s = raw && typeof raw === 'object' ? raw : {};
      const sameDay = s.todayDate === td;
      return {
        todayDate: td,
        todayPomodoros: sameDay ? clampInt(s.todayPomodoros, 0, 9999, 0) : 0,
        todayFocusMinutes: sameDay ? clampInt(s.todayFocusMinutes, 0, 999999, 0) : 0,
        totalPomodoros: clampInt(s.totalPomodoros, 0, 999999, 0),
        totalFocusMinutes: clampInt(s.totalFocusMinutes, 0, 99999999, 0)
      };
    }

    function normalizeBlock(raw, idx) {
      const b = raw && typeof raw === 'object' ? raw : {};
      const mode = b.mode === 'memo' ? 'memo' : 'pomodoro';
      const suggested = mode === 'memo' ? 0 : clampInt(b.suggestedMinutes ?? b.durationMinutes, 5, 180, 25);
      const duration = mode === 'memo' ? 0 : clampInt(b.durationMinutes ?? suggested, 5, 180, suggested || 25);
      const complexity = ['low', 'medium', 'high'].includes(b.complexity) ? b.complexity : 'medium';
      const status = ['todo', 'in_progress', 'done'].includes(b.status) ? b.status : 'todo';
      return {
        id: typeof b.id === 'string' && b.id.trim() ? b.id.trim() : genId('blk'),
        planId: typeof b.planId === 'string' ? b.planId.trim() : '',
        trackId: typeof b.trackId === 'string' ? b.trackId.trim() : '',
        trackName: String(b.trackName || '').trim().slice(0, 32),
        trackColor: typeof b.trackColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(b.trackColor.trim())
          ? b.trackColor.trim()
          : TRACK_PALETTE[idx % TRACK_PALETTE.length],
        title: String(b.title || '未命名任务块').trim().slice(0, 120),
        description: String(b.description || '').trim().slice(0, 400),
        dayLabel: String(b.dayLabel || '').trim().slice(0, 28),
        order: Number.isFinite(Number(b.order)) ? Number(b.order) : idx + 1,
        mode,
        suggestedMinutes: suggested,
        durationMinutes: duration,
        complexity,
        confirmed: b.confirmed !== false,
        status,
        completedPomodoros: clampInt(b.completedPomodoros, 0, 999, 0),
        totalFocusedSec: clampInt(b.totalFocusedSec, 0, 99999999, 0),
        createdAt: Number(b.createdAt) || Date.now(),
        completedAt: b.completedAt ? Number(b.completedAt) : null
      };
    }

    function normalizePlan(raw) {
      const p = raw && typeof raw === 'object' ? raw : {};
      const tracks = Array.isArray(p.tracks)
        ? p.tracks.slice(0, 12).map((t, i) => ({
            id: typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `trk_${i + 1}`,
            name: String(t.name || `任务${i + 1}`).trim().slice(0, 32),
            color: typeof t.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(t.color.trim())
              ? t.color.trim()
              : TRACK_PALETTE[i % TRACK_PALETTE.length]
          }))
        : [];
      return {
        id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : genId('plan'),
        title: String(p.title || '未命名日程计划').trim().slice(0, 100),
        sourcePrompt: String(p.sourcePrompt || '').trim().slice(0, 2000),
        pace: ['relaxed', 'normal', 'intense'].includes(p.pace) ? p.pace : 'normal',
        targetHorizon: String(p.targetHorizon || '').trim().slice(0, 80),
        isMultitask: tracks.length > 1 || Boolean(p.isMultitask),
        tracks,
        aggregationStrategy: ['interleaved', 'grouped', 'sequential'].includes(p.aggregationStrategy)
          ? p.aggregationStrategy
          : 'interleaved',
        createdAt: Number(p.createdAt) || Date.now(),
        status: ['draft', 'active', 'archived'].includes(p.status) ? p.status : 'active'
      };
    }

    function normalizeData(raw) {
      const d = raw && typeof raw === 'object' ? raw : defaultData();
      const plans = Array.isArray(d.plans) ? d.plans.map(normalizePlan) : [];
      const blocks = Array.isArray(d.blocks) ? d.blocks.map((b, i) => normalizeBlock(b, i)) : [];
      blocks.sort((a, b) => (a.order || 0) - (b.order || 0));
      blocks.forEach((b, i) => { b.order = i + 1; });
      return {
        version: 1,
        updatedAt: Number(d.updatedAt) || Date.now(),
        plans,
        blocks,
        stats: normalizeStats(d.stats)
      };
    }

    function normalizeConfig(raw) {
      const c = raw && typeof raw === 'object' ? raw : {};
      const llm = c.llm && typeof c.llm === 'object' ? c.llm : {};
      return {
        version: 1,
        defaultWorkMinutes: clampInt(c.defaultWorkMinutes, 5, 120, DEFAULT_CONFIG.defaultWorkMinutes),
        shortBreakMinutes: clampInt(c.shortBreakMinutes, 1, 45, DEFAULT_CONFIG.shortBreakMinutes),
        longBreakMinutes: clampInt(c.longBreakMinutes, 5, 60, DEFAULT_CONFIG.longBreakMinutes),
        longBreakEvery: clampInt(c.longBreakEvery, 2, 10, DEFAULT_CONFIG.longBreakEvery),
        autoStartBreak: Boolean(c.autoStartBreak),
        soundEnabled: c.soundEnabled !== false,
        soundVolume: clampFloat(c.soundVolume, 0, 1, DEFAULT_CONFIG.soundVolume),
        showMiniBadge: c.showMiniBadge !== false,
        defaultTab: c.defaultTab === 'telemetry' ? 'telemetry' : 'planner',
        chatAutoSyncHook: Boolean(c.chatAutoSyncHook),
        agyModel: ['flash_lite', 'flash', 'pro'].includes(c.agyModel) ? c.agyModel : 'flash',
        autoArchivePlannerConv: c.autoArchivePlannerConv !== false,
        alwaysOnTopOverlay: Boolean(c.alwaysOnTopOverlay),
        overlayPos: (c.overlayPos && typeof c.overlayPos === 'object')
          ? (Number.isFinite(Number(c.overlayPos.right)) && Number.isFinite(Number(c.overlayPos.bottom))
              ? { right: Math.round(Number(c.overlayPos.right)), bottom: Math.round(Number(c.overlayPos.bottom)) }
              : (Number.isFinite(Number(c.overlayPos.x)) && Number.isFinite(Number(c.overlayPos.y))
                  ? { x: Math.round(Number(c.overlayPos.x)), y: Math.round(Number(c.overlayPos.y)) }
                  : null))
          : null,
        llm: {
          provider: llm.provider === 'gemini' ? 'gemini' : 'openai',
          baseUrl: String(llm.baseUrl || DEFAULT_CONFIG.llm.baseUrl).trim().replace(/\/+$/, ''),
          apiKey: String(llm.apiKey || '').trim(),
          model: String(llm.model || DEFAULT_CONFIG.llm.model).trim()
        }
      };
    }

    let lastWrittenMtime = 0;

    function loadData() {
      ensureDir();
      try {
        if (!fs.existsSync(DATA_PATH)) {
          const init = defaultData();
          saveData(init, false);
          return init;
        }
        const parsed = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
        return normalizeData(parsed);
      } catch {
        return defaultData();
      }
    }

    function broadcastToAllRenderers(channel, payload, extraSender = null) {
      try {
        const targets = new Set();
        if (extraSender && typeof extraSender.send === 'function' && (!extraSender.isDestroyed || !extraSender.isDestroyed())) {
          targets.add(extraSender);
        }
        if (webContentsMod && typeof webContentsMod.getAllWebContents === 'function') {
          for (const wc of webContentsMod.getAllWebContents()) {
            if (wc && typeof wc.send === 'function' && (!wc.isDestroyed || !wc.isDestroyed())) {
              targets.add(wc);
            }
          }
        }
        if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
          for (const win of BrowserWindow.getAllWindows()) {
            if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
              targets.add(win.webContents);
            }
          }
        }
        for (const wc of targets) {
          try {
            wc.send(channel, payload);
          } catch {}
        }
      } catch {}
    }

    function broadcastUpdate(reason, extraSender = null) {
      const payload = {
        reason: reason || 'update',
        data: loadData(),
        config: loadConfig()
      };
      broadcastToAllRenderers('neko-planner:data-updated', payload, extraSender);
    }

    function saveData(nextData, shouldBroadcast = true) {
      ensureDir();
      const clean = normalizeData(nextData);
      clean.updatedAt = Date.now();
      const tmp = `${DATA_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
      fs.renameSync(tmp, DATA_PATH);
      try {
        lastWrittenMtime = fs.statSync(DATA_PATH).mtimeMs;
      } catch {}
      if (shouldBroadcast) broadcastUpdate('save');
      return clean;
    }

    function loadConfig() {
      ensureDir();
      try {
        if (!fs.existsSync(CONFIG_PATH)) {
          fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
          return normalizeConfig(DEFAULT_CONFIG);
        }
        return normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
      } catch {
        return normalizeConfig(DEFAULT_CONFIG);
      }
    }

    function saveConfig(patch) {
      ensureDir();
      const cur = loadConfig();
      const merged = normalizeConfig({
        ...cur,
        ...(patch && typeof patch === 'object' ? patch : {}),
        llm: {
          ...cur.llm,
          ...(patch && patch.llm && typeof patch.llm === 'object' ? patch.llm : {})
        }
      });
      const tmp = `${CONFIG_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
      fs.renameSync(tmp, CONFIG_PATH);
      syncOverlayWindowVisibility(merged);
      broadcastUpdate('config');
      return merged;
    }

    // ---- Shared Main-Process Pomodoro Timer Engine (Synced across AGY window & Always-on-Top Overlay) ----
    const timerState = {
      phase: 'work', // 'work' | 'short_break' | 'long_break'
      status: 'idle', // 'idle' | 'running' | 'paused'
      blockId: '',
      totalSec: 25 * 60,
      remainingSec: 25 * 60,
      startedAtMs: 0,
      endAtMs: 0,
      elapsedBeforePauseSec: 0,
      completedCycleCount: 0,
      tickHandle: null
    };

    function getTimerSnapshot() {
      let rem = timerState.remainingSec;
      if (timerState.status === 'running' && timerState.endAtMs > 0) {
        rem = Math.max(0, Math.ceil((timerState.endAtMs - Date.now()) / 1000));
      }
      return {
        phase: timerState.phase,
        status: timerState.status,
        blockId: timerState.blockId,
        totalSec: timerState.totalSec,
        remainingSec: rem,
        endAtMs: timerState.endAtMs,
        completedCycleCount: timerState.completedCycleCount
      };
    }

    function broadcastTimerState(eventMeta = null) {
      broadcastToAllRenderers('neko-planner:timer-sync', {
        timer: getTimerSnapshot(),
        event: eventMeta
      });
    }

    function findFirstActionableBlock(data) {
      const blocks = (data && Array.isArray(data.blocks)) ? data.blocks : [];
      return (
        blocks.find((b) => b.confirmed && b.mode === 'pomodoro' && b.status === 'in_progress') ||
        blocks.find((b) => b.confirmed && b.mode === 'pomodoro' && b.status === 'todo') ||
        blocks.find((b) => b.mode === 'pomodoro' && b.status !== 'done') ||
        null
      );
    }

    function syncIdleTimerTarget() {
      if (timerState.status !== 'idle' || timerState.phase !== 'work') return;
      const data = loadData();
      const cfg = loadConfig();
      let blk = timerState.blockId ? data.blocks.find((b) => b.id === timerState.blockId) : null;
      if (!blk || blk.status === 'done' || blk.mode !== 'pomodoro') {
        blk = findFirstActionableBlock(data);
        timerState.blockId = blk ? blk.id : '';
      }
      const mins = blk ? (blk.durationMinutes || cfg.defaultWorkMinutes || 25) : (cfg.defaultWorkMinutes || 25);
      timerState.totalSec = mins * 60;
      timerState.remainingSec = mins * 60;
    }

    function stopMainTimerTick() {
      if (timerState.tickHandle) {
        clearInterval(timerState.tickHandle);
        timerState.tickHandle = null;
      }
    }

    function recordPomodoroInternal(payload) {
      const data = loadData();
      const p = payload && typeof payload === 'object' ? payload : {};
      const focusedSec = clampInt(p.focusedSec, 0, 86400, 0);
      const focusedMin = Math.max(1, Math.round(focusedSec / 60));
      data.stats = normalizeStats(data.stats);
      if (p.completedPomodoro !== false) {
        data.stats.todayPomodoros += 1;
        data.stats.totalPomodoros += 1;
      }
      if (focusedSec > 0) {
        data.stats.todayFocusMinutes += focusedMin;
        data.stats.totalFocusMinutes += focusedMin;
      }
      let finishedBlock = null;
      if (p.blockId) {
        const idx = data.blocks.findIndex((b) => b.id === p.blockId);
        if (idx >= 0) {
          if (p.completedPomodoro !== false) {
            data.blocks[idx].completedPomodoros = (data.blocks[idx].completedPomodoros || 0) + 1;
          }
          data.blocks[idx].totalFocusedSec = (data.blocks[idx].totalFocusedSec || 0) + focusedSec;
          if (p.markDone) {
            data.blocks[idx].status = 'done';
            data.blocks[idx].completedAt = Date.now();
          } else if (data.blocks[idx].status === 'in_progress') {
            data.blocks[idx].status = 'todo';
          }
          finishedBlock = data.blocks[idx];
        }
      }
      const saved = saveData(data);
      return { data: saved, finishedBlock };
    }

    function completeWorkInMain(markDone = true) {
      const cfg = loadConfig();
      const ranNow = timerState.status === 'running'
        ? Math.max(0, Math.round((Date.now() - timerState.startedAtMs) / 1000))
        : 0;
      const focusedSec = Math.max(
        60,
        timerState.elapsedBeforePauseSec + ranNow || (timerState.totalSec - timerState.remainingSec) || timerState.totalSec
      );
      const prevBlockId = timerState.blockId;
      stopMainTimerTick();
      timerState.status = 'idle';
      timerState.elapsedBeforePauseSec = 0;

      const { data, finishedBlock } = recordPomodoroInternal({
        blockId: prevBlockId,
        focusedSec,
        completedPomodoro: true,
        markDone: Boolean(markDone)
      });

      timerState.completedCycleCount += 1;
      const every = cfg.longBreakEvery || 4;
      const shouldLong = timerState.completedCycleCount % every === 0;
      const breakMin = shouldLong ? (cfg.longBreakMinutes || 15) : (cfg.shortBreakMinutes || 5);
      const nextBlk = findFirstActionableBlock(data);
      timerState.blockId = nextBlk ? nextBlk.id : '';

      if (cfg.autoStartBreak) {
        startBreakInMain(shouldLong);
      } else {
        timerState.phase = shouldLong ? 'long_break' : 'short_break';
        timerState.totalSec = breakMin * 60;
        timerState.remainingSec = breakMin * 60;
      }

      broadcastTimerState({
        type: 'work_done',
        finishedTitle: finishedBlock ? finishedBlock.title : '',
        shouldLong,
        breakMin,
        nextBlockId: nextBlk ? nextBlk.id : '',
        nextBlockTitle: nextBlk ? nextBlk.title : ''
      });
      if (loadConfig().alwaysOnTopOverlay) {
        showPanelWindow({ tab: 'planner', subView: 'list', keepFocus: false });
      }
    }

    function startMainTimer() {
      if (timerState.status === 'running') return;
      const cfg = loadConfig();
      if (timerState.status === 'idle') {
        if (timerState.phase === 'work') {
          const data = loadData();
          let blk = timerState.blockId ? data.blocks.find((b) => b.id === timerState.blockId) : null;
          if (!blk || blk.status === 'done' || blk.mode !== 'pomodoro') {
            blk = findFirstActionableBlock(data);
          }
          if (blk && blk.mode === 'pomodoro' && blk.status !== 'done') {
            timerState.blockId = blk.id;
            if (!timerState.totalSec || timerState.remainingSec <= 0) {
              const mins = blk.durationMinutes || cfg.defaultWorkMinutes || 25;
              timerState.totalSec = mins * 60;
              timerState.remainingSec = mins * 60;
            }
            const idx = data.blocks.findIndex((b) => b.id === blk.id);
            if (idx >= 0 && data.blocks[idx].status !== 'in_progress') {
              data.blocks[idx].status = 'in_progress';
              saveData(data);
            }
          } else if (timerState.remainingSec <= 0) {
            const mins = cfg.defaultWorkMinutes || 25;
            timerState.totalSec = mins * 60;
            timerState.remainingSec = mins * 60;
          }
        }
        timerState.elapsedBeforePauseSec = 0;
      }
      timerState.status = 'running';
      timerState.startedAtMs = Date.now();
      timerState.endAtMs = timerState.startedAtMs + timerState.remainingSec * 1000;
      stopMainTimerTick();
      timerState.tickHandle = setInterval(() => {
        const left = Math.max(0, Math.ceil((timerState.endAtMs - Date.now()) / 1000));
        timerState.remainingSec = left;
        if (left <= 0) {
          if (timerState.phase === 'work') {
            completeWorkInMain(true);
          } else {
            stopMainTimerTick();
            timerState.status = 'idle';
            timerState.elapsedBeforePauseSec = 0;
            timerState.phase = 'work';
            syncIdleTimerTarget();
            const d = loadData();
            const nextBlk = timerState.blockId ? d.blocks.find((b) => b.id === timerState.blockId) : null;
            broadcastTimerState({
              type: 'break_done',
              nextBlockId: nextBlk ? nextBlk.id : '',
              nextBlockTitle: nextBlk ? nextBlk.title : '',
              nextBlockMinutes: nextBlk ? nextBlk.durationMinutes : (loadConfig().defaultWorkMinutes || 25)
            });
            if (loadConfig().alwaysOnTopOverlay) {
              showPanelWindow({ tab: 'planner', subView: 'list', keepFocus: false });
            }
          }
        }
      }, 500);
      broadcastTimerState({ type: 'started' });
    }

    function pauseMainTimer() {
      if (timerState.status !== 'running') return;
      stopMainTimerTick();
      const ran = Math.max(0, Math.round((Date.now() - timerState.startedAtMs) / 1000));
      timerState.elapsedBeforePauseSec += ran;
      timerState.remainingSec = Math.max(0, Math.ceil((timerState.endAtMs - Date.now()) / 1000));
      timerState.status = 'paused';
      broadcastTimerState({ type: 'paused' });
    }

    function resetMainTimer() {
      stopMainTimerTick();
      const cfg = loadConfig();
      timerState.status = 'idle';
      timerState.elapsedBeforePauseSec = 0;
      if (timerState.phase === 'work') {
        const d = loadData();
        const blk = timerState.blockId ? d.blocks.find((b) => b.id === timerState.blockId) : null;
        const mins = blk && blk.durationMinutes ? blk.durationMinutes : (cfg.defaultWorkMinutes || 25);
        timerState.totalSec = mins * 60;
        timerState.remainingSec = mins * 60;
      } else {
        const mins = timerState.phase === 'long_break' ? (cfg.longBreakMinutes || 15) : (cfg.shortBreakMinutes || 5);
        timerState.totalSec = mins * 60;
        timerState.remainingSec = mins * 60;
      }
      broadcastTimerState({ type: 'reset' });
    }

    function adjustMainTimer(deltaMin) {
      const curRem = getTimerSnapshot().remainingSec;
      const nextRem = Math.max(60, Math.min(180 * 60, curRem + (Number(deltaMin) || 0) * 60));
      const diff = nextRem - curRem;
      timerState.remainingSec = nextRem;
      timerState.totalSec = Math.max(nextRem, timerState.totalSec + diff);
      if (timerState.status === 'running') {
        timerState.endAtMs = Date.now() + timerState.remainingSec * 1000;
      }
      broadcastTimerState({ type: 'adjusted' });
    }

    function startBreakInMain(isLong) {
      stopMainTimerTick();
      const cfg = loadConfig();
      timerState.phase = isLong ? 'long_break' : 'short_break';
      const mins = isLong ? (cfg.longBreakMinutes || 15) : (cfg.shortBreakMinutes || 5);
      timerState.totalSec = mins * 60;
      timerState.remainingSec = mins * 60;
      timerState.status = 'idle';
      timerState.elapsedBeforePauseSec = 0;
      startMainTimer();
    }

    function selectBlockInMain(blockId, autoStart = false) {
      const d = loadData();
      const cfg = loadConfig();
      const blk = d.blocks.find((b) => b.id === blockId);
      if (!blk || blk.mode !== 'pomodoro') return;
      stopMainTimerTick();
      const mins = blk.durationMinutes || blk.suggestedMinutes || cfg.defaultWorkMinutes || 25;
      timerState.phase = 'work';
      timerState.status = 'idle';
      timerState.blockId = blk.id;
      timerState.totalSec = mins * 60;
      timerState.remainingSec = mins * 60;
      timerState.elapsedBeforePauseSec = 0;
      if (autoStart) startMainTimer();
      else broadcastTimerState({ type: 'selected' });
    }

    function skipBreakInMain() {
      stopMainTimerTick();
      timerState.phase = 'work';
      timerState.status = 'idle';
      timerState.elapsedBeforePauseSec = 0;
      syncIdleTimerTarget();
      broadcastTimerState({ type: 'back_to_work' });
    }

    // ---- Split-Window Always-on-Top Manager (Pet Micro-Window + Hardware-Accelerated Panel Window) ----
    const PANEL_W = 400;
    const PANEL_H = 548;
    let petWin = null;
    let panelWin = null;
    let overlayPosSaveTimer = null;
    let petWinSize = { width: 128, height: 152 };
    let petWinPos = { x: 1200, y: 700 };
    let lastPanelBlurAt = 0;

    function readBasePetAssets() {
      const prefsPath = path.join(BASE_PLUGIN_DIR, 'hud_prefs.json');
      let basePrefs = {
        size: 112,
        opacity: 1,
        skin: 'purple',
        soundEnabled: true,
        soundSet: 'boing',
        volume: 0.78,
        customAudioPath: '',
        customFrames: {},
        customDialogues: []
      };
      try {
        if (fs.existsSync(prefsPath)) {
          basePrefs = { ...basePrefs, ...JSON.parse(fs.readFileSync(prefsPath, 'utf8')) };
        }
      } catch {}

      const toDataUrl = (fp) => {
        try {
          if (!fp || !fs.existsSync(fp)) return '';
          const ext = path.extname(fp).toLowerCase();
          const mime = ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.gif' ? 'image/gif' : 'image/webp'));
          return `data:${mime};base64,${fs.readFileSync(fp).toString('base64')}`;
        } catch {
          return '';
        }
      };

      const readB64 = (fp, maxBytes) => {
        try {
          if (!fp || !fs.existsSync(fp)) return '';
          const st = fs.statSync(fp);
          if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return '';
          return fs.readFileSync(fp).toString('base64');
        } catch {
          return '';
        }
      };

      const skin = basePrefs.skin === 'heterochromia' ? 'heterochromia' : 'purple';
      const frames = {};
      for (const key of ['idle', 'eat', 'grin', 'xd', 'wait']) {
        const customPath = basePrefs.customFrames && basePrefs.customFrames[key];
        let url = customPath ? toDataUrl(customPath) : '';
        if (!url && skin === 'heterochromia') {
          url = toDataUrl(path.join(BASE_PLUGIN_DIR, 'assets', 'skins', 'heterochromia', `${key}.webp`));
        }
        if (!url) {
          url = toDataUrl(path.join(BASE_PLUGIN_DIR, 'assets', 'frames', `${key}.webp`));
        }
        if (url) frames[key] = url;
      }

      const sounds = {};
      const soundNames = [
        'boing_press', 'boing_release',
        'nya_press', 'nya_release',
        'duck_press', 'duck_release',
        'combo_chime', 'review_alert'
      ];
      for (const name of soundNames) {
        const b64 = readB64(path.join(BASE_PLUGIN_DIR, 'assets', 'sounds', `${name}.wav`), 2 * 1024 * 1024);
        if (b64) sounds[name] = b64;
      }

      let customAudio = null;
      if (basePrefs.customAudioPath) {
        const b64 = readB64(basePrefs.customAudioPath, 8 * 1024 * 1024);
        if (b64) customAudio = { path: basePrefs.customAudioPath, b64 };
      }

      return { basePrefs, frames, sounds, customAudio };
    }

    function getPrimaryWorkArea() {
      try {
        const screenMod = electron && electron.screen;
        const primary = screenMod && screenMod.getPrimaryDisplay ? screenMod.getPrimaryDisplay() : null;
        if (primary && primary.workArea) return primary.workArea;
      } catch {}
      return { x: 0, y: 0, width: 1440, height: 900 };
    }

    function getWorkAreaForPoint(px, py) {
      try {
        const screenMod = electron && electron.screen;
        if (screenMod && screenMod.getDisplayNearestPoint) {
          const disp = screenMod.getDisplayNearestPoint({ x: Math.round(px), y: Math.round(py) });
          if (disp && disp.workArea) return disp.workArea;
        }
      } catch {}
      return getPrimaryWorkArea();
    }

    let lastAgyZoomFactor = 1;

    function getMainWindowZoomFactor(sender = null) {
      try {
        if (sender && typeof sender.getZoomFactor === 'function' && (!sender.isDestroyed || !sender.isDestroyed())) {
          const z = Number(sender.getZoomFactor());
          if (Number.isFinite(z) && z >= 0.5 && z <= 3) {
            lastAgyZoomFactor = z;
            return z;
          }
        }
        if (webContentsMod && typeof webContentsMod.getAllWebContents === 'function') {
          let fallbackZ = lastAgyZoomFactor;
          for (const wc of webContentsMod.getAllWebContents()) {
            if (!wc || wc.isDestroyed()) continue;
            if (petWin && !petWin.isDestroyed() && wc === petWin.webContents) continue;
            if (panelWin && !panelWin.isDestroyed() && wc === panelWin.webContents) continue;
            if (typeof wc.getZoomFactor === 'function') {
              const z = Number(wc.getZoomFactor());
              if (Number.isFinite(z) && z >= 0.5 && z <= 3) {
                if (Math.abs(z - 1) > 0.01) {
                  lastAgyZoomFactor = z;
                  return z;
                }
                fallbackZ = z;
              }
            }
          }
          return fallbackZ;
        }
      } catch {}
      return lastAgyZoomFactor || 1;
    }

    function getEffectivePetSize(basePrefs) {
      const rawSz = Math.max(64, Math.min(180, Number(basePrefs && basePrefs.size) || 112));
      const zoom = getMainWindowZoomFactor();
      return Math.max(64, Math.min(360, Math.round(rawSz * zoom)));
    }

    function getDisplayBoundsForPoint(px, py) {
      try {
        const screenMod = electron && electron.screen;
        if (screenMod && screenMod.getDisplayNearestPoint) {
          const disp = screenMod.getDisplayNearestPoint({ x: Math.round(px), y: Math.round(py) });
          if (disp) return { bounds: disp.bounds || disp.workArea, workArea: disp.workArea || disp.bounds };
        }
      } catch {}
      const wa = getPrimaryWorkArea();
      return { bounds: wa, workArea: wa };
    }

    function clampPetPosition(x, y, w, h) {
      const { bounds } = getDisplayBoundsForPoint(x + w / 2, y + h / 2);
      // Allow slight transparent-margin overhang so the catgirl can sit flush 0px at any screen corner (including taskbar corner)
      const padX = Math.round(w * 0.14);
      const padY = Math.round(h * 0.14);
      const minX = bounds.x - padX;
      const minY = bounds.y - padY;
      const maxX = bounds.x + bounds.width - w + padX;
      const maxY = bounds.y + bounds.height - h + padY;
      return {
        x: Math.max(minX, Math.min(maxX, Math.round(x))),
        y: Math.max(minY, Math.min(maxY, Math.round(y)))
      };
    }

    function resolveInitialPetPos(cfg, w, h) {
      const wa = getPrimaryWorkArea();
      if (cfg && cfg.overlayPos) {
        if (Number.isFinite(Number(cfg.overlayPos.right)) && Number.isFinite(Number(cfg.overlayPos.bottom))) {
          return clampPetPosition(Number(cfg.overlayPos.right) - w, Number(cfg.overlayPos.bottom) - h, w, h);
        }
        if (Number.isFinite(Number(cfg.overlayPos.x)) && Number.isFinite(Number(cfg.overlayPos.y))) {
          return clampPetPosition(Number(cfg.overlayPos.x), Number(cfg.overlayPos.y), w, h);
        }
      }
      return clampPetPosition(wa.x + wa.width - w, wa.y + wa.height - h, w, h);
    }

    function scheduleSavePetAnchor(x, y, w, h) {
      if (overlayPosSaveTimer) clearTimeout(overlayPosSaveTimer);
      overlayPosSaveTimer = setTimeout(() => {
        overlayPosSaveTimer = null;
        try {
          const cur = loadConfig();
          cur.overlayPos = { right: Math.round(x + w), bottom: Math.round(y + h) };
          const tmp = `${CONFIG_PATH}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), 'utf8');
          fs.renameSync(tmp, CONFIG_PATH);
        } catch {}
      }, 350);
    }

    function positionPanelNearPet() {
      if (!panelWin || panelWin.isDestroyed()) return;
      const px = petWinPos.x;
      const py = petWinPos.y;
      const pw = petWinSize.width;
      const ph = petWinSize.height;
      const wa = getWorkAreaForPoint(px + pw / 2, py + ph / 2);
      const panelH = Math.min(PANEL_H, Math.max(360, wa.height - 24));
      const panelW = Math.min(PANEL_W, Math.max(320, wa.width - 16));

      // Align panel right edge with pet right edge (or left if pet is on left side)
      const petCenterX = px + pw / 2;
      let targetX = petCenterX < wa.x + wa.width / 2 ? px : (px + pw - panelW);
      // Prefer above pet; if not enough space above, open below pet
      let targetY = py - panelH - 6;
      if (targetY < wa.y + 6) {
        const belowY = py + ph + 6;
        targetY = belowY + panelH <= wa.y + wa.height - 6 ? belowY : (wa.y + 6);
      }
      targetX = Math.max(wa.x + 6, Math.min(wa.x + wa.width - panelW - 6, Math.round(targetX)));
      targetY = Math.max(wa.y + 6, Math.min(wa.y + wa.height - panelH - 6, Math.round(targetY)));

      try {
        panelWin.setBounds({ x: targetX, y: targetY, width: panelW, height: panelH });
      } catch {}
    }

    function showPanelWindow(opts = {}) {
      if (!panelWin || panelWin.isDestroyed()) {
        if (loadConfig().alwaysOnTopOverlay) createOverlayWindows(loadConfig());
        if (!panelWin || panelWin.isDestroyed()) return;
      }
      positionPanelNearPet();
      try {
        panelWin.setAlwaysOnTop(true, 'screen-saver');
        if (opts.keepFocus === false) {
          panelWin.showInactive();
        } else {
          panelWin.show();
          panelWin.focus();
        }
        panelWin.webContents.send('neko-planner:panel-opened', {
          tab: opts.tab || '',
          subView: opts.subView || ''
        });
      } catch {}
    }

    function hidePanelWindow() {
      if (!panelWin || panelWin.isDestroyed()) return;
      try {
        if (panelWin.isVisible()) panelWin.hide();
      } catch {}
    }

    function destroyOverlayWindow() {
      if (panelWin && !panelWin.isDestroyed()) {
        try { panelWin.destroy(); } catch {}
      }
      panelWin = null;
      if (petWin && !petWin.isDestroyed()) {
        try { petWin.destroy(); } catch {}
      }
      petWin = null;
    }

    function createOverlayWindows(cfg) {
      if (!BrowserWindow || !fs.existsSync(PET_OVERLAY_HTML_PATH) || !fs.existsSync(PANEL_OVERLAY_HTML_PATH)) return;
      const assets = readBasePetAssets();
      const effSz = getEffectivePetSize(assets.basePrefs);
      const petW = effSz;
      const petH = effSz; // Zero extra padding/air-wall! Flush 0px to screen edges!
      petWinSize = { width: petW, height: petH };

      if (!petWin || petWin.isDestroyed()) {
        petWinPos = resolveInitialPetPos(cfg, petW, petH);
        try {
          petWin = new BrowserWindow({
            width: petW,
            height: petH,
            x: petWinPos.x,
            y: petWinPos.y,
            transparent: true,
            frame: false,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            hasShadow: false,
            alwaysOnTop: true,
            skipTaskbar: true,
            focusable: false,
            show: false,
            backgroundColor: '#00000000',
            webPreferences: {
              nodeIntegration: true,
              contextIsolation: false
            }
          });
          try { petWin.setAlwaysOnTop(true, 'screen-saver'); } catch {}
          try { petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
          // NEVER setIgnoreMouseEvents on petWin: every click hits 100% reliably!
          petWin.loadFile(PET_OVERLAY_HTML_PATH).catch(() => {});
          petWin.once('ready-to-show', () => {
            if (petWin && !petWin.isDestroyed()) {
              try { petWin.showInactive(); } catch {}
            }
          });
          petWin.on('closed', () => {
            petWin = null;
          });
        } catch (err) {
          try { console.error('[Neko-Planner-Addon] petWin error:', err); } catch {}
          petWin = null;
        }
      } else {
        try {
          petWin.setAlwaysOnTop(true, 'screen-saver');
          petWin.showInactive();
        } catch {}
      }

      if (!panelWin || panelWin.isDestroyed()) {
        try {
          panelWin = new BrowserWindow({
            width: PANEL_W,
            height: PANEL_H,
            transparent: true,
            frame: false,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            hasShadow: false,
            alwaysOnTop: true,
            skipTaskbar: true,
            focusable: true,
            show: false,
            backgroundColor: '#00000000',
            webPreferences: {
              nodeIntegration: true,
              contextIsolation: false
            }
          });
          try { panelWin.setAlwaysOnTop(true, 'screen-saver'); } catch {}
          try { panelWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
          panelWin.loadFile(PANEL_OVERLAY_HTML_PATH).catch(() => {});
          panelWin.on('blur', () => {
            lastPanelBlurAt = Date.now();
            setTimeout(() => {
              if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible() && !panelWin.isFocused()) {
                hidePanelWindow();
              }
            }, 90);
          });
          panelWin.on('closed', () => {
            panelWin = null;
          });
        } catch (err) {
          try { console.error('[Neko-Planner-Addon] panelWin error:', err); } catch {}
          panelWin = null;
        }
      }
    }

    function syncOverlayWindowVisibility(cfg) {
      const c = cfg || loadConfig();
      if (c.alwaysOnTopOverlay) {
        const appMod = electron && electron.app;
        if (appMod && typeof appMod.isReady === 'function' && !appMod.isReady()) {
          appMod.whenReady().then(() => createOverlayWindows(loadConfig())).catch(() => {});
        } else {
          createOverlayWindows(c);
        }
      } else {
        destroyOverlayWindow();
      }
    }

    // Ensure overlay windows close cleanly when Antigravity quits or all main windows close
    try {
      const appMod = electron && electron.app;
      if (appMod) {
        appMod.on('before-quit', () => destroyOverlayWindow());
        appMod.on('browser-window-created', (_ev, win) => {
          if (!win || win === petWin || win === panelWin) return;
          win.on('closed', () => {
            setTimeout(() => {
              const others = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed() && w !== petWin && w !== panelWin);
              if (others.length === 0) destroyOverlayWindow();
            }, 300);
          });
        });
      }
    } catch {}

    // Watch planner_data.json for external Skill writes so the pet UI updates live
    let watchDebounce = null;
    function startExternalFileWatcher() {
      ensureDir();
      if (!fs.existsSync(DATA_PATH)) {
        try { saveData(defaultData(), false); } catch {}
      }
      try {
        lastWrittenMtime = fs.statSync(DATA_PATH).mtimeMs;
      } catch {}
      const checkMtime = () => {
        try {
          if (!fs.existsSync(DATA_PATH)) return;
          const mt = fs.statSync(DATA_PATH).mtimeMs;
          if (mt > lastWrittenMtime + 5) {
            lastWrittenMtime = mt;
            broadcastUpdate('external-sync');
          }
        } catch {}
      };
      try {
        fs.watch(ADDON_DIR, (_ev, filename) => {
          if (filename && String(filename) !== 'planner_data.json') return;
          if (watchDebounce) clearTimeout(watchDebounce);
          watchDebounce = setTimeout(checkMtime, 220);
        });
      } catch {}
      setInterval(checkMtime, 2500);
    }

    // ---- Multitask Chunk Aggregation Helper ----
    // Given separate task tracks (each with its own chunk array), aggregate them
    // into an interleaved / grouped / sequential block stream.
    function aggregateMultitaskPlan(rawPlanInput, paceFallback) {
      const input = rawPlanInput && typeof rawPlanInput === 'object' ? rawPlanInput : {};
      const pace = ['relaxed', 'normal', 'intense'].includes(input.pace) ? input.pace : (paceFallback || 'normal');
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

      // Mode A: caller provided separated `tracks` with nested `blocks` (multitask split -> aggregate)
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
          let remaining = true;
          while (remaining) {
            remaining = false;
            for (const q of queues) {
              if (round < q.length) {
                rawBlocks.push(q[round]);
                remaining = true;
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
        // Mode B: caller already provided flat `blocks` (optionally with `tracks`)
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
            trackId: meta ? meta.id : (item.trackId || 'trk_1'),
            trackName: meta ? meta.name : (item.trackName || input.title || '主任务'),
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

      const plan = normalizePlan({
        id: planId,
        title: input.title || 'AI 规划日程',
        sourcePrompt: input.sourcePrompt || '',
        pace,
        targetHorizon: input.targetHorizon || '',
        isMultitask: tracksMeta.length > 1,
        tracks: tracksMeta,
        aggregationStrategy: strategy,
        createdAt: Date.now(),
        status: 'active'
      });

      const autoConfirm = Boolean(input.autoConfirm);
      const blocks = rawBlocks.slice(0, 80).map((b, idx) => {
        const mode = b.mode === 'memo' ? 'memo' : 'pomodoro';
        const complexity = ['low', 'medium', 'high'].includes(b.complexity) ? b.complexity : 'medium';
        const suggestedMinutes = inferMinutes(complexity, b.suggestedMinutes ?? b.durationMinutes, mode);
        return normalizeBlock({
          id: genId('blk'),
          planId,
          trackId: b.trackId,
          trackName: b.trackName,
          trackColor: b.trackColor,
          title: b.title || `任务块 ${idx + 1}`,
          description: b.description || '',
          dayLabel: b.dayLabel || '',
          order: idx + 1,
          mode,
          suggestedMinutes,
          durationMinutes: suggestedMinutes,
          complexity,
          confirmed: autoConfirm,
          status: 'todo',
          completedPomodoros: 0,
          totalFocusedSec: 0,
          createdAt: Date.now()
        }, idx);
      });

      return { plan, blocks };
    }

    function mergePlanIntoData(curData, plan, blocks, replaceExisting = false) {
      const next = normalizeData(curData);
      if (replaceExisting) {
        next.plans = [plan];
        next.blocks = blocks.map((b, i) => ({ ...b, order: i + 1 }));
      } else {
        next.plans = [plan, ...next.plans].slice(0, 30);
        const maxOrder = next.blocks.reduce((m, b) => Math.max(m, b.order || 0), 0);
        const appended = blocks.map((b, i) => ({ ...b, order: maxOrder + i + 1 }));
        next.blocks = [...next.blocks, ...appended];
      }
      return next;
    }

    // ---- External LLM HTTP Client (OpenAI-compatible & Gemini native) ----
    function requestJsonUrl(urlStr, options) {
      return new Promise((resolve, reject) => {
        let parsed;
        try {
          parsed = new URL(urlStr);
        } catch (err) {
          reject(new Error(`无效的 API 地址: ${urlStr}`));
          return;
        }
        const mod = parsed.protocol === 'http:' ? http : https;
        const bodyBuf = Buffer.from(JSON.stringify(options.body || {}), 'utf8');
        const req = mod.request({
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
          path: `${parsed.pathname}${parsed.search}`,
          method: options.method || 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': bodyBuf.length,
            ...(options.headers || {})
          },
          timeout: options.timeoutMs || 45000
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`API 返回 HTTP ${res.statusCode}: ${raw.slice(0, 260)}`));
              return;
            }
            try {
              resolve(JSON.parse(raw));
            } catch (err) {
              reject(new Error(`API 响应非合法 JSON: ${raw.slice(0, 200)}`));
            }
          });
        });
        req.on('timeout', () => {
          req.destroy();
          reject(new Error('API 请求超时，请检查网络或 Base URL'));
        });
        req.on('error', (err) => reject(err));
        req.write(bodyBuf);
        req.end();
      });
    }

    function extractJsonObject(text) {
      const s = String(text || '').trim();
      const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const cand = fenced ? fenced[1].trim() : s;
      const start = cand.indexOf('{');
      const end = cand.lastIndexOf('}');
      if (start < 0 || end <= start) {
        throw new Error('模型输出中未找到有效 JSON 对象');
      }
      return JSON.parse(cand.slice(start, end + 1));
    }

    async function callExternalLlmPlanner(config, params) {
      const llm = config.llm || DEFAULT_CONFIG.llm;
      if (!llm.apiKey) {
        return {
          ok: false,
          needApiKey: true,
          error: '尚未配置外部 LLM API Key。你可以在「⚙️ 设置」中填入 Key，或直接点击下方复制按钮发给 Antigravity 聊天窗口由内置 Skill 零成本生成！'
        };
      }

      const paceDesc = params.pace === 'intense'
        ? '紧迫/冲刺节奏（单块 35~50 分钟为主，密度高）'
        : (params.pace === 'relaxed'
            ? '轻松/循序渐进节奏（单块 15~25 分钟为主，可穿插无定时备忘录）'
            : '适中节奏（标准 25~35 分钟番茄块）');

      const systemPrompt = [
        '你是一个专业的学习与工作效率规划师，擅长将用户的计划书/目标拆解为可立即执行的番茄钟小块。',
        '必须严格只输出一个合法 JSON 对象，不要包含多余解释文本。',
        '规则：',
        '1. 如果用户提出多个并行目标（Multitask，如同时学高数和背英语），必须为每个目标建立独立 track（放在 tracks 数组中），分别拆分成小块，再通过 aggregationStrategy="interleaved" 交错聚合。',
        '2. 根据用户的总体希望时间、节奏急缓和每块任务复杂度（low/medium/high），推断合理的 suggestedMinutes（5~90 的整数，5的倍数）；对于纯粹的提醒/资料收集/零碎事项，可将 mode 设为 "memo" 且 suggestedMinutes 设为 0。',
        '3. 拆解粒度适中（一般 4~18 个小块），每块标题精炼明确（<=28字），description 写明具体产出或行动步骤，dayLabel 标明阶段或天数（如 "Day 1"、"今日"、"阶段一"）。',
        'JSON Schema：',
        '{"title":"计划总标题","targetHorizon":"周期概述","pace":"relaxed|normal|intense","aggregationStrategy":"interleaved|grouped|sequential","tracks":[{"id":"trk_1","name":"子任务名","blocks":[{"title":"具体小块","description":"执行要点","dayLabel":"Day 1","mode":"pomodoro|memo","complexity":"low|medium|high","suggestedMinutes":25}]}]}'
      ].join('\n');

      const userPrompt = [
        `用户计划书 / 提示词：\n${String(params.prompt || '').trim()}`,
        params.targetHorizon ? `期望总时间 / 周期：${params.targetHorizon}` : '',
        `期望节奏急缓：${paceDesc}`,
        `聚合偏好：${params.aggregationStrategy || 'interleaved'}`
      ].filter(Boolean).join('\n\n');

      let rawContent = '';
      if (llm.provider === 'gemini') {
        const base = (llm.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
        const model = llm.model || 'gemini-2.5-flash';
        const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(llm.apiKey)}`;
        const resp = await requestJsonUrl(url, {
          method: 'POST',
          body: {
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: {
              temperature: 0.35,
              responseMimeType: 'application/json'
            }
          }
        });
        const parts = resp && resp.candidates && resp.candidates[0] && resp.candidates[0].content && resp.candidates[0].content.parts;
        rawContent = Array.isArray(parts) ? parts.map((p) => p.text || '').join('\n') : '';
      } else {
        const base = (llm.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
        const url = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
        const resp = await requestJsonUrl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${llm.apiKey}`
          },
          body: {
            model: llm.model || 'gpt-4o-mini',
            temperature: 0.35,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt }
            ]
          }
        });
        rawContent = resp && resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content || '';
      }

      const parsed = extractJsonObject(rawContent);
      parsed.sourcePrompt = String(params.prompt || '').trim();
      parsed.pace = params.pace || parsed.pace || 'normal';
      parsed.targetHorizon = params.targetHorizon || parsed.targetHorizon || '';
      parsed.aggregationStrategy = params.aggregationStrategy || parsed.aggregationStrategy || 'interleaved';
      parsed.autoConfirm = false;

      const { plan, blocks } = aggregateMultitaskPlan(parsed, params.pace);
      if (blocks.length === 0) {
        return { ok: false, error: '模型未能拆解出有效任务块，请补充更具体的目标后重试' };
      }
      const nextData = saveData(mergePlanIntoData(loadData(), plan, blocks, Boolean(params.replaceExisting)));
      return { ok: true, plan, addedCount: blocks.length, data: nextData };
    }

    // ---- Native Antigravity ConversationService Direct Dispatch ----
    function isPidAlive(pid) {
      const n = Number(pid);
      if (!Number.isFinite(n) || n <= 0) return false;
      try {
        process.kill(n, 0);
        return true;
      } catch (e) {
        return e && e.code === 'EPERM';
      }
    }

    function discoverAgyEndpoints() {
      const candidates = [];
      const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
      const envCsrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
      if (envAddr && envCsrf) {
        const parts = envAddr.split(':');
        const port = Number(parts.pop());
        const host = parts.join(':') || '127.0.0.1';
        if (Number.isFinite(port) && port > 0) {
          candidates.push({ host, port, useHttps: false, csrfToken: envCsrf });
        }
      }
      try {
        if (fs.existsSync(DAEMON_DIR)) {
          const files = fs.readdirSync(DAEMON_DIR)
            .filter((n) => n.endsWith('.json'))
            .map((n) => {
              const fp = path.join(DAEMON_DIR, n);
              try {
                return { fp, name: n, mtimeMs: fs.statSync(fp).mtimeMs };
              } catch {
                return null;
              }
            })
            .filter(Boolean)
            .sort((a, b) => {
              const aHub = a.name.startsWith('hub_') ? 1 : 0;
              const bHub = b.name.startsWith('hub_') ? 1 : 0;
              if (aHub !== bHub) return bHub - aHub;
              return b.mtimeMs - a.mtimeMs;
            });
          for (const f of files) {
            try {
              const info = JSON.parse(fs.readFileSync(f.fp, 'utf8'));
              if (!info || !info.csrfToken || (!info.httpPort && !info.httpsPort)) continue;
              if (info.pid && !isPidAlive(info.pid)) continue;
              if (info.httpPort) {
                candidates.push({ host: '127.0.0.1', port: Number(info.httpPort), useHttps: false, csrfToken: info.csrfToken });
              }
              if (info.httpsPort) {
                candidates.push({ host: '127.0.0.1', port: Number(info.httpsPort), useHttps: true, csrfToken: info.csrfToken });
              }
            } catch {}
          }
        }
      } catch {}
      return candidates;
    }

    function localConnectRequest(ep, reqPath, bodyObj, timeoutMs = 8000) {
      return new Promise((resolve) => {
        const mod = ep.useHttps ? https : http;
        const bodyBuf = Buffer.from(JSON.stringify(bodyObj || {}), 'utf8');
        const req = mod.request({
          hostname: ep.host || '127.0.0.1',
          port: ep.port,
          path: reqPath,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': bodyBuf.length,
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': ep.csrfToken,
            'x-codeium-csrf-token': ep.csrfToken
          },
          timeout: timeoutMs,
          ...(ep.useHttps ? { rejectUnauthorized: false } : {})
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (res.statusCode < 200 || res.statusCode >= 300) {
              resolve({ ok: false, status: res.statusCode, error: raw.slice(0, 260) || `HTTP ${res.statusCode}` });
              return;
            }
            try {
              resolve({ ok: true, status: res.statusCode, data: raw ? JSON.parse(raw) : {} });
            } catch {
              resolve({ ok: false, status: res.statusCode, error: 'Invalid JSON response' });
            }
          });
        });
        req.on('timeout', () => {
          req.destroy();
          resolve({ ok: false, status: 0, error: 'Timeout' });
        });
        req.on('error', (err) => resolve({ ok: false, status: 0, error: err.message }));
        req.write(bodyBuf);
        req.end();
      });
    }

    async function callConversationService(method, bodyObj, preferredEp = null) {
      const eps = preferredEp ? [preferredEp] : discoverAgyEndpoints();
      let lastErr = '未发现运行中的 Antigravity 本地服务';
      for (const ep of eps) {
        const res = await localConnectRequest(ep, `/product.v1.ConversationService/${method}`, bodyObj);
        if (res.ok) {
          return { ok: true, data: res.data, endpoint: ep };
        }
        lastErr = res.error || lastErr;
      }
      return { ok: false, error: lastErr };
    }

    const dispatchJobs = new Map();

    function broadcastDispatchStatus(statusObj, extraSender = null) {
      if (statusObj && statusObj.convId) {
        dispatchJobs.set(statusObj.convId, { ...statusObj, updatedAt: Date.now() });
        if (dispatchJobs.size > 20) {
          const oldestKey = dispatchJobs.keys().next().value;
          if (oldestKey) dispatchJobs.delete(oldestKey);
        }
      }
      broadcastToAllRenderers('neko-planner:agy-dispatch-status', statusObj, extraSender);
    }

    function extractPlanFromConversationTranscript(convId) {
      try {
        const logsDir = path.join(BRAIN_DIR, convId, '.system_generated', 'logs');
        const compactPath = path.join(logsDir, 'transcript.jsonl');
        const fullPath = path.join(logsDir, 'transcript_full.jsonl');
        if (!fs.existsSync(compactPath)) return null;
        const lines = fs.readFileSync(compactPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
        let fullLines = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          let entry;
          try { entry = JSON.parse(lines[i]); } catch { continue; }
          if (!entry || entry.type !== 'PLANNER_RESPONSE') continue;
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
          const tagged = text.match(/```neko-planner-json\s*([\s\S]*?)```/i);
          if (tagged) {
            return JSON.parse(tagged[1].trim());
          }
          const generic = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
          if (generic) {
            const parsed = JSON.parse(generic[1].trim());
            if (parsed && (Array.isArray(parsed.tracks) || Array.isArray(parsed.blocks))) {
              return parsed;
            }
          }
          try {
            const parsed = extractJsonObject(text);
            if (parsed && (Array.isArray(parsed.tracks) || Array.isArray(parsed.blocks))) {
              return parsed;
            }
          } catch {}
        }
      } catch {}
      return null;
    }

    function buildDirectAgyPlannerPrompt(params) {
      const paceDesc = params.pace === 'intense'
        ? '冲刺/紧迫节奏（单块 35~50 分钟为主）'
        : (params.pace === 'relaxed'
            ? '悠闲/循序渐进节奏（单块 15~25 分钟为主）'
            : '适中节奏（标准 25~35 分钟番茄块）');
      const stratDesc = params.aggregationStrategy === 'grouped'
        ? 'grouped（顺序进行：按任务分组逐项推进）'
        : 'interleaved（交错进行：多任务交替推进）';

      return [
        '[NEKO_PLANNER_AUTO_TASK]',
        '请将以下用户的学习/工作计划书拆解为番茄钟日程小块。',
        '【重要执行要求】不要调用任何工具、命令或读取外部文件！请直接思考并在回复中仅输出一个 ```neko-planner-json ... ``` 代码块（内部为合法 JSON 对象），由桌面端自动解析同步。',
        '',
        '规则：',
        '1. 若包含多个并行目标（Multitask，如同时进行任务A和B），必须为每个目标在 tracks 数组中建立独立轨道并分别拆块；单任务也放进 tracks 的 1 个轨道里。',
        '2. 根据期望总时间、节奏急缓和复杂度（low/medium/high）为每个定时块推断合理的 suggestedMinutes（5~90 的 5 的倍数）；纯提醒/资料准备/零碎项请设 mode="memo" 且 suggestedMinutes=0。',
        '3. 拆解粒度适中（一般 4~18 块），每块标题精炼（<=28字），description 写明具体执行步骤，dayLabel 标明阶段或天数（如 "Day 1"、"今日"）。',
        '',
        'JSON Schema：',
        '```neko-planner-json',
        '{"title":"计划总标题","targetHorizon":"周期概述","pace":"relaxed|normal|intense","aggregationStrategy":"interleaved|grouped","tracks":[{"id":"trk_1","name":"子任务名","blocks":[{"title":"具体小块","description":"执行要点","dayLabel":"Day 1","mode":"pomodoro|memo","complexity":"low|medium|high","suggestedMinutes":25}]}]}',
        '```',
        '',
        '--- 用户计划输入 ---',
        String(params.prompt || '').trim(),
        params.targetHorizon ? `期望总时间/周期：${params.targetHorizon}` : '',
        `节奏急缓：${paceDesc}`,
        `多任务排程策略：${stratDesc}`
      ].filter(Boolean).join('\n');
    }

    async function dispatchPlanToAntigravity(params, sender = null) {
      const promptText = String(params && params.prompt || '').trim();
      if (!promptText) {
        return { ok: false, error: '请先输入计划书或任务描述喵～' };
      }
      const config = loadConfig();
      const modelTier = config.agyModel || 'flash';
      const titlePreview = promptText.replace(/\s+/g, ' ').slice(0, 18);
      const createRes = await callConversationService('CreateConversation', {
        title: `🍅 猫娘日程规划：${titlePreview}`,
        model: modelTier,
        tags: ['neko-planner-auto'],
        prompt: [{ text: buildDirectAgyPlannerPrompt(params) }]
      });
      if (!createRes.ok || !createRes.data || !createRes.data.conversation || !createRes.data.conversation.id) {
        return {
          ok: false,
          fallbackCopy: true,
          error: `未能直连本地 Antigravity 服务（${createRes.error || '未知错误'}），可使用下方「复制提示词」手动发送喵～`
        };
      }

      const convId = createRes.data.conversation.id;
      const ep = createRes.endpoint;
      broadcastDispatchStatus({
        state: 'running',
        convId,
        model: modelTier,
        message: `已直连 Antigravity（${modelTier}）后台拆解中，无需复制粘贴，请稍候几秒喵…`
      }, sender);

      // Async background monitor: wait for completion -> read transcript -> save -> archive
      (async () => {
        const startTime = Date.now();
        const maxWaitMs = 95000;
        let synced = false;
        while (Date.now() - startTime < maxWaitMs) {
          await new Promise((r) => setTimeout(r, 2000));
          const parsedPlan = extractPlanFromConversationTranscript(convId);
          if (parsedPlan) {
            parsedPlan.sourcePrompt = promptText;
            parsedPlan.pace = params.pace || parsedPlan.pace || 'normal';
            parsedPlan.targetHorizon = params.targetHorizon || parsedPlan.targetHorizon || '';
            parsedPlan.aggregationStrategy = params.aggregationStrategy || parsedPlan.aggregationStrategy || 'interleaved';
            parsedPlan.autoConfirm = false;
            const { plan, blocks } = aggregateMultitaskPlan(parsedPlan, params.pace);
            if (blocks.length > 0) {
              const nextData = saveData(mergePlanIntoData(loadData(), plan, blocks, Boolean(params.replaceExisting)), false);
              broadcastUpdate('external-sync', sender);
              broadcastDispatchStatus({
                state: 'done',
                convId,
                addedCount: blocks.length,
                planTitle: plan.title,
                message: `拆解完成！已自动同步 ${blocks.length} 个待确认任务块喵～`,
                data: nextData
              }, sender);
              synced = true;
              break;
            }
          }
          const stRes = await callConversationService('GetConversation', { conversationId: convId }, ep);
          const convObj = stRes.ok && stRes.data ? (stRes.data.conversation || stRes.data) : null;
          const runState = convObj && convObj.state && convObj.state.runState;
          if (runState === 'RUN_STATE_IDLE' || runState === 'RUN_STATE_CANCELLING') {
            // One final grace read after idle
            await new Promise((r) => setTimeout(r, 600));
            const finalParsed = extractPlanFromConversationTranscript(convId);
            if (finalParsed) {
              finalParsed.sourcePrompt = promptText;
              finalParsed.pace = params.pace || finalParsed.pace || 'normal';
              finalParsed.targetHorizon = params.targetHorizon || finalParsed.targetHorizon || '';
              finalParsed.aggregationStrategy = params.aggregationStrategy || finalParsed.aggregationStrategy || 'interleaved';
              finalParsed.autoConfirm = false;
              const { plan, blocks } = aggregateMultitaskPlan(finalParsed, params.pace);
              if (blocks.length > 0) {
                const nextData = saveData(mergePlanIntoData(loadData(), plan, blocks, Boolean(params.replaceExisting)), false);
                broadcastUpdate('external-sync', sender);
                broadcastDispatchStatus({
                  state: 'done',
                  convId,
                  addedCount: blocks.length,
                  planTitle: plan.title,
                  message: `拆解完成！已自动同步 ${blocks.length} 个待确认任务块喵～`,
                  data: nextData
                }, sender);
                synced = true;
              }
            }
            break;
          }
        }

        if (config.autoArchivePlannerConv !== false) {
          callConversationService('UpdateConversation', {
            conversationId: convId,
            annotations: { archived: true }
          }, ep).catch(() => {});
        }

        if (!synced) {
          broadcastDispatchStatus({
            state: 'error',
            convId,
            message: '后台拆解超时或未解析到有效计划 JSON，你可以重试或点下方复制按钮在当前对话中拆解喵～'
          }, sender);
        }
      })().catch(() => {});

      return { ok: true, dispatched: true, convId, model: modelTier };
    }

    // ---- IPC Handlers ----
    ipcMain.handle('neko-planner:get-state', async () => {
      syncIdleTimerTarget();
      return {
        ok: true,
        data: loadData(),
        config: loadConfig(),
        timer: getTimerSnapshot(),
        dataPath: DATA_PATH
      };
    });

    ipcMain.handle('neko-planner:get-overlay-boot', async () => {
      syncIdleTimerTarget();
      const assets = readBasePetAssets();
      const effectiveSize = getEffectivePetSize(assets.basePrefs);
      return {
        ok: true,
        data: loadData(),
        config: loadConfig(),
        timer: getTimerSnapshot(),
        dataPath: DATA_PATH,
        basePrefs: assets.basePrefs,
        effectiveSize,
        frames: assets.frames,
        sounds: assets.sounds,
        customAudio: assets.customAudio
      };
    });

    ipcMain.handle('neko-planner:timer-cmd', async (_event, cmd, arg) => {
      if (cmd === 'start') startMainTimer();
      else if (cmd === 'pause') pauseMainTimer();
      else if (cmd === 'reset') resetMainTimer();
      else if (cmd === 'adjust') adjustMainTimer(arg);
      else if (cmd === 'complete') completeWorkInMain(arg !== false);
      else if (cmd === 'short_break') startBreakInMain(false);
      else if (cmd === 'long_break') startBreakInMain(true);
      else if (cmd === 'skip_break') skipBreakInMain();
      else if (cmd === 'select') selectBlockInMain(arg && arg.blockId ? arg.blockId : arg, Boolean(arg && arg.autoStart));
      return { ok: true, timer: getTimerSnapshot(), data: loadData() };
    });

    let petDragOrigin = null;
    ipcMain.on('neko-planner:pet-drag-start', () => {
      petDragOrigin = { x: petWinPos.x, y: petWinPos.y };
    });

    ipcMain.on('neko-planner:pet-drag-delta', (_event, delta) => {
      if (!petWin || petWin.isDestroyed() || !delta) return;
      const base = petDragOrigin || petWinPos;
      const clamped = clampPetPosition(
        base.x + (Number(delta.dx) || 0),
        base.y + (Number(delta.dy) || 0),
        petWinSize.width,
        petWinSize.height
      );
      petWinPos = clamped;
      try {
        petWin.setPosition(clamped.x, clamped.y, false);
        if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) {
          positionPanelNearPet();
        }
      } catch {}
    });

    ipcMain.on('neko-planner:pet-drag-end', () => {
      petDragOrigin = null;
      scheduleSavePetAnchor(petWinPos.x, petWinPos.y, petWinSize.width, petWinSize.height);
    });

    ipcMain.on('neko-planner:panel-toggle', (_event, opts) => {
      if (!panelWin || panelWin.isDestroyed()) {
        showPanelWindow(opts || {});
        return;
      }
      if (panelWin.isVisible()) {
        hidePanelWindow();
        return;
      }
      // Guard against blur-then-click race when user clicks pet to close an already-open panel
      if (Date.now() - lastPanelBlurAt < 350 && !(opts && opts.forceOpen)) {
        return;
      }
      showPanelWindow(opts || {});
    });

    ipcMain.on('neko-planner:panel-hide', () => {
      hidePanelWindow();
    });

    ipcMain.handle('neko-planner:save-config', async (event, patch) => {
      if (event && event.sender && (!petWin || event.sender !== petWin.webContents) && (!panelWin || event.sender !== panelWin.webContents)) {
        getMainWindowZoomFactor(event.sender);
      }
      const config = saveConfig(patch);
      return { ok: true, config };
    });

    ipcMain.handle('neko-planner:import-plan', async (_event, rawPlan, opts) => {
      try {
        const { plan, blocks } = aggregateMultitaskPlan(rawPlan);
        if (blocks.length === 0) return { ok: false, error: '计划中至少需要 1 个任务块' };
        const nextData = saveData(mergePlanIntoData(loadData(), plan, blocks, Boolean(opts && opts.replaceExisting)));
        return { ok: true, plan, addedCount: blocks.length, data: nextData };
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      }
    });

    ipcMain.handle('neko-planner:generate-plan', async (_event, params) => {
      try {
        const config = loadConfig();
        return await callExternalLlmPlanner(config, params || {});
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      }
    });

    ipcMain.handle('neko-planner:dispatch-agy-plan', async (event, params) => {
      try {
        return await dispatchPlanToAntigravity(params || {}, event && event.sender ? event.sender : null);
      } catch (err) {
        return { ok: false, fallbackCopy: true, error: String(err && err.message || err) };
      }
    });

    ipcMain.handle('neko-planner:get-dispatch-status', async (_event, convId) => {
      const id = String(convId || '').trim();
      const job = id ? (dispatchJobs.get(id) || null) : null;
      return { ok: true, job, data: loadData() };
    });

    ipcMain.handle('neko-planner:check-agy-service', async () => {
      const eps = discoverAgyEndpoints();
      return { ok: true, available: eps.length > 0 };
    });

    ipcMain.handle('neko-planner:confirm-block', async (_event, blockId, patch) => {
      const data = loadData();
      const idx = data.blocks.findIndex((b) => b.id === blockId);
      if (idx < 0) return { ok: false, error: '未找到该任务块' };
      const cur = data.blocks[idx];
      const p = patch && typeof patch === 'object' ? patch : {};
      const nextMode = p.mode === 'memo' ? 'memo' : (p.mode === 'pomodoro' ? 'pomodoro' : cur.mode);
      const nextDur = nextMode === 'memo'
        ? 0
        : clampInt(p.durationMinutes !== undefined ? p.durationMinutes : (cur.durationMinutes || cur.suggestedMinutes || 25), 5, 180, 25);
      data.blocks[idx] = normalizeBlock({
        ...cur,
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.dayLabel !== undefined ? { dayLabel: p.dayLabel } : {}),
        mode: nextMode,
        durationMinutes: nextDur,
        confirmed: true
      }, idx);
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:confirm-all-drafts', async () => {
      const data = loadData();
      data.blocks = data.blocks.map((b) => ({ ...b, confirmed: true }));
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:upsert-block', async (_event, payload) => {
      const data = loadData();
      const p = payload && typeof payload === 'object' ? payload : {};
      const existingIdx = p.id ? data.blocks.findIndex((b) => b.id === p.id) : -1;
      if (existingIdx >= 0) {
        const cur = data.blocks[existingIdx];
        const nextMode = p.mode === 'memo' ? 'memo' : (p.mode === 'pomodoro' ? 'pomodoro' : cur.mode);
        const nextDur = nextMode === 'memo'
          ? 0
          : clampInt(p.durationMinutes !== undefined ? p.durationMinutes : (cur.durationMinutes || 25), 5, 180, 25);
        data.blocks[existingIdx] = normalizeBlock({
          ...cur,
          ...p,
          mode: nextMode,
          durationMinutes: nextDur,
          confirmed: p.confirmed !== undefined ? Boolean(p.confirmed) : true
        }, existingIdx);
      } else {
        const maxOrder = data.blocks.reduce((m, b) => Math.max(m, b.order || 0), 0);
        const mode = p.mode === 'memo' ? 'memo' : 'pomodoro';
        const dur = mode === 'memo' ? 0 : clampInt(p.durationMinutes, 5, 180, loadConfig().defaultWorkMinutes || 25);
        const trackName = String(p.trackName || '自定义日程').trim().slice(0, 32);
        const existingTrack = data.blocks.find((b) => b.trackName === trackName);
        const nb = normalizeBlock({
          id: genId('blk'),
          planId: p.planId || '',
          trackId: p.trackId || (existingTrack ? existingTrack.trackId : genId('trk')),
          trackName,
          trackColor: p.trackColor || (existingTrack ? existingTrack.trackColor : TRACK_PALETTE[data.blocks.length % TRACK_PALETTE.length]),
          title: p.title || '新任务块',
          description: p.description || '',
          dayLabel: p.dayLabel || '今日',
          order: maxOrder + 1,
          mode,
          suggestedMinutes: dur,
          durationMinutes: dur,
          complexity: p.complexity || 'medium',
          confirmed: p.confirmed !== false,
          status: 'todo'
        }, data.blocks.length);
        data.blocks.push(nb);
      }
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:delete-block', async (_event, blockId) => {
      const data = loadData();
      data.blocks = data.blocks.filter((b) => b.id !== blockId);
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:reorder-block', async (_event, blockId, delta) => {
      const data = loadData();
      const idx = data.blocks.findIndex((b) => b.id === blockId);
      const targetIdx = idx + (Number(delta) < 0 ? -1 : 1);
      if (idx < 0 || targetIdx < 0 || targetIdx >= data.blocks.length) {
        return { ok: true, data };
      }
      const [item] = data.blocks.splice(idx, 1);
      data.blocks.splice(targetIdx, 0, item);
      data.blocks.forEach((b, i) => { b.order = i + 1; });
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:set-block-status', async (_event, blockId, status) => {
      const data = loadData();
      const idx = data.blocks.findIndex((b) => b.id === blockId);
      if (idx < 0) return { ok: false, error: '未找到该任务块' };
      const st = ['todo', 'in_progress', 'done'].includes(status) ? status : 'todo';
      data.blocks[idx].status = st;
      data.blocks[idx].completedAt = st === 'done' ? Date.now() : null;
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:record-pomodoro', async (_event, payload) => {
      const data = loadData();
      const p = payload && typeof payload === 'object' ? payload : {};
      const focusedSec = clampInt(p.focusedSec, 0, 86400, 0);
      const focusedMin = Math.max(1, Math.round(focusedSec / 60));
      data.stats = normalizeStats(data.stats);
      if (p.completedPomodoro !== false) {
        data.stats.todayPomodoros += 1;
        data.stats.totalPomodoros += 1;
      }
      if (focusedSec > 0) {
        data.stats.todayFocusMinutes += focusedMin;
        data.stats.totalFocusMinutes += focusedMin;
      }
      if (p.blockId) {
        const idx = data.blocks.findIndex((b) => b.id === p.blockId);
        if (idx >= 0) {
          if (p.completedPomodoro !== false) {
            data.blocks[idx].completedPomodoros = (data.blocks[idx].completedPomodoros || 0) + 1;
          }
          data.blocks[idx].totalFocusedSec = (data.blocks[idx].totalFocusedSec || 0) + focusedSec;
          if (p.markDone) {
            data.blocks[idx].status = 'done';
            data.blocks[idx].completedAt = Date.now();
          } else if (data.blocks[idx].status === 'in_progress') {
            data.blocks[idx].status = 'todo';
          }
        }
      }
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:clear-done', async () => {
      const data = loadData();
      data.blocks = data.blocks.filter((b) => b.status !== 'done');
      return { ok: true, data: saveData(data) };
    });

    ipcMain.handle('neko-planner:delete-plan', async (_event, planId) => {
      const data = loadData();
      data.plans = data.plans.filter((p) => p.id !== planId);
      data.blocks = data.blocks.filter((b) => b.planId !== planId);
      return { ok: true, data: saveData(data) };
    });

    startExternalFileWatcher();
    syncIdleTimerTarget();
    setTimeout(() => {
      try {
        const cfg = loadConfig();
        if (cfg.alwaysOnTopOverlay) syncOverlayWindowVisibility(cfg);
      } catch {}
    }, 1800);
  } catch (err) {
    try { console.error('[Neko-Planner-Addon] main error:', err); } catch {}
  }
})();
// ===== NEKO_PLANNER_ADDON_END =====
