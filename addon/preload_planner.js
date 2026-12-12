// ===== NEKO_PLANNER_ADDON_BEGIN =====
(function () {
  try {
    if (window.top !== window || globalThis.__NEKO_PLANNER_PRELOAD__) return;
    globalThis.__NEKO_PLANNER_PRELOAD__ = true;

    const { ipcRenderer } = require('electron');

    const IS_PANEL = Boolean(window.__NEKO_PLANNER_PANEL_MODE__);
    const BASE_PET_ROOT_ID = 'gemini-neko-pet-root';
    const IDS = {
      style: 'neko-planner-addon-style',
      dialog: 'neko-planner-dialog',
      badge: 'neko-planner-mini-badge',
      toast: 'neko-planner-toast'
    };

    const BUILTIN_DIALOGUES = [
      '好猫猫... ♥',
      'token 自由喵～',
      '今天也要一起写厉害的代码喵！',
      '一个番茄接着一个番茄，效率拉满喵！',
      'Gemini 5h 还有 {quota_5h}% 呢，放心使唤本喵～',
      '上下文才占 {ctx_pct}%，本喵还很有精神喵！',
      '专注完这一块就去喝口水伸个懒腰喵～',
      '本对话已用 {tokens} token 啦，真能聊喵～',
      '吃饱大米就继续干活喵！'
    ];

    const state = {
      mounted: false,
      dialogOpen: false,
      activeTab: 'planner', // 'planner' | 'telemetry'
      subView: 'list',      // 'list' | 'ai' | 'add' | 'settings'
      selectedTrack: 'ALL', // 'ALL' | 'MEMO' | trackName
      data: {
        plans: [],
        blocks: [],
        stats: { todayPomodoros: 0, todayFocusMinutes: 0, totalPomodoros: 0, totalFocusMinutes: 0 }
      },
      config: {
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
        llm: {
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: '',
          model: 'gpt-4o-mini'
        }
      },
      dataPath: '',
      // Base plugin telemetry mirror for Tab 2
      telemetry: null,
      basePrefs: null,
      currentDialogue: '',
      lastDialogueTemplate: '',
      telemetryLoading: false,
      // AI form & status
      aiGenerating: false,
      agyDispatching: false,
      agyDispatchConvId: '',
      agyPollTimer: null,
      aiNotice: '',
      aiNoticeType: 'info', // 'info' | 'ok' | 'err'
      aiForm: {
        prompt: '',
        targetHorizon: '',
        pace: 'normal',
        aggregationStrategy: 'interleaved',
        replaceExisting: false
      },
      // Add / edit form
      editBlockId: '',
      addForm: {
        title: '',
        trackName: '',
        description: '',
        dayLabel: '今日',
        mode: 'pomodoro',
        durationMinutes: 25
      },
      // Inline draft edits keyed by blockId -> { mode, durationMinutes }
      draftEdits: {},
      // Pomodoro timer state
      timer: {
        phase: 'work',       // 'work' | 'short_break' | 'long_break'
        status: 'idle',      // 'idle' | 'running' | 'paused'
        blockId: '',
        totalSec: 25 * 60,
        remainingSec: 25 * 60,
        startedAtMs: 0,
        endAtMs: 0,
        elapsedBeforePauseSec: 0,
        completedCycleCount: 0,
        tickHandle: null
      },
      toast: null,
      toastTimer: null,
      grinTimer: null
    };

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtClock(sec) {
      const s = Math.max(0, Math.ceil(Number(sec) || 0));
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }

    function fmtTok(n) {
      const v = Number(n) || 0;
      if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
      if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
      return String(Math.round(v));
    }

    function fmtResetCountdown(val) {
      if (!val) return '';
      let ms = 0;
      if (typeof val === 'number' && Number.isFinite(val)) {
        ms = val > 1e12 ? val - Date.now() : val;
      } else if (typeof val === 'string') {
        const ts = Date.parse(val);
        if (Number.isFinite(ts)) ms = ts - Date.now();
      }
      if (!Number.isFinite(ms) || ms <= 0) return '';
      const totalMin = Math.floor(ms / 60000);
      const d = Math.floor(totalMin / 1440);
      const h = Math.floor((totalMin % 1440) / 60);
      const m = totalMin % 60;
      if (d > 0) return `${d}d${h}h`;
      if (h > 0) return `${h}h${m}m`;
      return `${Math.max(1, m)}m`;
    }

    function pctColor(pct, higherIsBetter) {
      const v = Number(pct);
      if (!Number.isFinite(v)) return '#94a3b8';
      if (higherIsBetter) {
        if (v <= 15) return '#ef4444';
        if (v <= 40) return '#f59e0b';
        return '#10b981';
      }
      if (v >= 80) return '#ef4444';
      if (v >= 55) return '#f59e0b';
      return '#6366f1';
    }

    // ---- Web Audio Synthesizer (zero external asset dependency) ----
    let audioCtx = null;
    function getAudioCtx() {
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        return audioCtx;
      } catch {
        return null;
      }
    }

    function playChime(kind = 'done') {
      if (state.config.soundEnabled === false) return;
      const ctx = getAudioCtx();
      if (!ctx) return;
      const vol = Math.max(0.05, Math.min(1, Number(state.config.soundVolume) || 0.78)) * 0.28;
      const now = ctx.currentTime;
      const notes = kind === 'break_done'
        ? [523.25, 659.25, 783.99]
        : (kind === 'sync'
            ? [659.25, 880.0]
            : [587.33, 783.99, 1046.5, 1174.66]);
      notes.forEach((freq, i) => {
        try {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = i % 2 === 0 ? 'sine' : 'triangle';
          osc.frequency.setValueAtTime(freq, now + i * 0.13);
          gain.gain.setValueAtTime(0.0001, now + i * 0.13);
          gain.gain.exponentialRampToValueAtTime(vol, now + i * 0.13 + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.13 + 0.55);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + i * 0.13);
          osc.stop(now + i * 0.13 + 0.6);
        } catch {}
      });
    }

    // ---- CSS Styles ----
    const CSS = `
/* Neko Planner & Pomodoro Add-on */
#${BASE_PET_ROOT_ID}.np-hidden-by-overlay {
  display: none !important;
  pointer-events: none !important;
}
#${BASE_PET_ROOT_ID}.np-suppress-native-bubble:not(.is-review-alert):not(.np-allow-turn-bubble) .gn-thought-wrap,
#${BASE_PET_ROOT_ID}.np-suppress-native-bubble:not(.is-review-alert):not(.np-allow-turn-bubble) .gn-thought-hit {
  opacity: 0 !important;
  pointer-events: none !important;
}

#${BASE_PET_ROOT_ID}.np-force-grin .gn-frame {
  opacity: 0 !important;
}
#${BASE_PET_ROOT_ID}.np-force-grin .gn-frame[data-frame="grin"] {
  opacity: 1 !important;
}
#${BASE_PET_ROOT_ID}.np-force-grin .gn-avatar-anim {
  animation: npCelebrateHop 0.52s ease-in-out infinite !important;
}
@keyframes npCelebrateHop {
  0%, 100% { transform: translateY(0) scale(1); }
  45% { transform: translateY(-6px) scale(1.04) rotate(-2deg); }
  75% { transform: translateY(-2px) scale(0.98) rotate(2deg); }
}

/* Mini Pomodoro Badge next to pet */
#${IDS.badge} {
  position: absolute;
  bottom: 4px;
  right: calc(100% + 4px);
  display: none;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--background, #141624) 92%, #7c3aed 8%);
  color: var(--foreground, #f8fafc);
  border: 1.5px solid rgba(139, 92, 246, 0.55);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.28);
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  cursor: pointer;
  z-index: 12;
  user-select: none;
  pointer-events: auto;
  backdrop-filter: blur(10px);
  -webkit-app-region: no-drag;
  transition: transform 0.16s ease, border-color 0.2s ease, opacity 0.2s ease;
}
#${IDS.badge}.is-visible {
  display: inline-flex;
}
#${IDS.badge}:hover {
  transform: translateY(-1px) scale(1.02);
  border-color: rgba(167, 139, 250, 0.9);
}
#${IDS.badge}.is-break {
  border-color: rgba(16, 185, 129, 0.65);
}
#${IDS.badge}.is-paused {
  border-color: rgba(245, 158, 11, 0.65);
  opacity: 0.92;
}
#${BASE_PET_ROOT_ID}.is-left #${IDS.badge} {
  right: auto;
  left: calc(100% + 4px);
}
#${IDS.badge} .np-badge-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #f43f5e;
  box-shadow: 0 0 8px rgba(244, 63, 94, 0.75);
  animation: npPulseDot 1.4s ease-in-out infinite;
  flex-shrink: 0;
}
#${IDS.badge}.is-break .np-badge-dot {
  background: #10b981;
  box-shadow: 0 0 8px rgba(16, 185, 129, 0.75);
}
#${IDS.badge}.is-paused .np-badge-dot {
  background: #f59e0b;
  animation: none;
  box-shadow: none;
}
@keyframes npPulseDot {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.3); opacity: 0.65; }
}
#${IDS.badge} .np-badge-time {
  font-variant-numeric: tabular-nums;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  letter-spacing: 0.02em;
}
#${IDS.badge} .np-badge-title {
  max-width: 92px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
  opacity: 0.85;
  font-size: 10.5px;
}
#${IDS.badge} .np-badge-btn {
  border: 0;
  background: rgba(139, 92, 246, 0.18);
  color: inherit;
  border-radius: 999px;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 9.5px;
  cursor: pointer;
  padding: 0;
}
#${IDS.badge} .np-badge-btn:hover {
  background: rgba(139, 92, 246, 0.36);
}

/* Completion / Sync Toast Bubble */
#${IDS.toast} {
  position: absolute;
  bottom: calc(100% + 8px);
  right: 6px;
  width: min(290px, calc(100vw - 24px));
  padding: 11px 13px;
  border-radius: 16px;
  background: color-mix(in srgb, var(--background, #141624) 95%, #7c3aed 5%);
  color: var(--foreground, #f8fafc);
  border: 1.5px solid rgba(167, 139, 250, 0.65);
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.34);
  z-index: 15;
  display: none;
  pointer-events: auto;
  backdrop-filter: blur(14px);
  -webkit-app-region: no-drag;
}
#${IDS.toast}.is-visible {
  display: block;
  animation: npPopIn 0.22s cubic-bezier(0.34, 1.35, 0.64, 1);
}
#${BASE_PET_ROOT_ID}.is-left #${IDS.toast} {
  right: auto;
  left: 6px;
}
#${BASE_PET_ROOT_ID}.is-top #${IDS.toast} {
  bottom: auto;
  top: calc(100% + 8px);
}
#${IDS.toast} .np-toast-title {
  font-size: 12.5px;
  font-weight: 800;
  margin-bottom: 4px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}
#${IDS.toast} .np-toast-body {
  font-size: 11.5px;
  opacity: 0.88;
  line-height: 1.45;
  margin-bottom: 9px;
}
#${IDS.toast} .np-toast-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

/* Main Expanded Pet Dialog */
#${IDS.dialog} {
  position: absolute;
  bottom: calc(100% + 8px);
  right: 4px;
  width: min(388px, calc(100vw - 24px));
  max-height: min(530px, calc(100vh - 140px));
  display: none;
  flex-direction: column;
  border-radius: 18px;
  background: color-mix(in srgb, var(--background, #141624) 95%, #6366f1 5%);
  color: var(--foreground, #f1f5f9);
  border: 1.5px solid color-mix(in srgb, var(--border, rgba(148, 163, 184, 0.28)) 65%, rgba(139, 92, 246, 0.55) 35%);
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.36), 0 0 0 1px rgba(139, 92, 246, 0.14);
  z-index: 16;
  overflow: hidden;
  pointer-events: auto;
  backdrop-filter: blur(18px);
  -webkit-app-region: no-drag;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 12px;
  line-height: 1.45;
}
#${IDS.dialog}.is-open {
  display: flex;
  animation: npPopIn 0.22s cubic-bezier(0.34, 1.32, 0.64, 1);
}
#${BASE_PET_ROOT_ID}.is-left #${IDS.dialog} {
  right: auto;
  left: 4px;
}
#${BASE_PET_ROOT_ID}.is-top #${IDS.dialog} {
  bottom: auto;
  top: calc(100% + 8px);
}
@keyframes npPopIn {
  0% { opacity: 0; transform: translateY(8px) scale(0.95); }
  100% { opacity: 1; transform: translateY(0) scale(1); }
}

/* Header & Tabs */
#${IDS.dialog} .np-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 9px 11px 8px;
  border-bottom: 1px solid color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
  background: color-mix(in srgb, #7c3aed 10%, transparent);
  flex-shrink: 0;
}
#${IDS.dialog} .np-tabs {
  display: inline-flex;
  gap: 4px;
  padding: 2px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--foreground, #fff) 7%, transparent);
}
#${IDS.dialog} .np-tab {
  border: 0;
  background: transparent;
  color: inherit;
  opacity: 0.72;
  padding: 4px 8px;
  border-radius: 8px;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background 0.15s ease, opacity 0.15s ease, color 0.15s ease;
}
#${IDS.dialog} .np-tab:hover {
  opacity: 0.95;
}
#${IDS.dialog} .np-tab.is-active {
  opacity: 1;
  background: linear-gradient(135deg, rgba(139, 92, 246, 0.28), rgba(59, 130, 246, 0.22));
  box-shadow: inset 0 0 0 1px rgba(139, 92, 246, 0.42);
}
#${IDS.dialog} .np-pill-count {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  background: #f59e0b;
  color: #111827;
  font-weight: 800;
  line-height: 1.5;
}
#${IDS.dialog} .np-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
#${IDS.dialog} .np-icon-btn {
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 14%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  color: inherit;
  border-radius: 8px;
  padding: 3px 7px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}
#${IDS.dialog} .np-icon-btn:hover {
  background: rgba(139, 92, 246, 0.2);
  border-color: rgba(139, 92, 246, 0.5);
}
#${IDS.dialog} .np-icon-btn.is-active {
  background: rgba(139, 92, 246, 0.28);
  border-color: rgba(139, 92, 246, 0.65);
}
#${IDS.dialog} .np-hook-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 15%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  color: inherit;
  border-radius: 999px;
  padding: 2px 7px;
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
  opacity: 0.72;
  transition: all 0.15s ease;
}
#${IDS.dialog} .np-hook-btn:hover {
  opacity: 1;
  border-color: rgba(16, 185, 129, 0.55);
}
#${IDS.dialog} .np-hook-btn.is-on {
  opacity: 1;
  background: rgba(16, 185, 129, 0.18);
  border-color: rgba(16, 185, 129, 0.65);
  color: #10b981;
}
#${IDS.dialog} .np-hook-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.5;
}
#${IDS.dialog} .np-hook-btn.is-on .np-hook-dot {
  opacity: 1;
  box-shadow: 0 0 6px rgba(16, 185, 129, 0.85);
}
#${IDS.dialog} .np-pin-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 15%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  color: inherit;
  border-radius: 999px;
  padding: 2px 7px;
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
  opacity: 0.74;
  transition: all 0.15s ease;
}
#${IDS.dialog} .np-pin-btn:hover {
  opacity: 1;
  border-color: rgba(139, 92, 246, 0.65);
}
#${IDS.dialog} .np-pin-btn.is-on {
  opacity: 1;
  background: rgba(139, 92, 246, 0.24);
  border-color: rgba(167, 139, 250, 0.75);
  color: #c4b5fd;
}

/* Scrollable body */
#${IDS.dialog} .np-body {
  padding: 10px 11px 11px;
  overflow-y: auto;
  overflow-x: hidden;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
#${IDS.dialog} .np-body::-webkit-scrollbar {
  width: 5px;
}
#${IDS.dialog} .np-body::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--foreground, #fff) 20%, transparent);
  border-radius: 999px;
}

/* Pomodoro Console Card */
#${IDS.dialog} .np-pomo-card {
  border-radius: 13px;
  padding: 10px 11px;
  background: linear-gradient(135deg, rgba(139, 92, 246, 0.14), rgba(14, 165, 233, 0.08));
  border: 1px solid rgba(139, 92, 246, 0.3);
}
#${IDS.dialog} .np-pomo-card.is-break {
  background: linear-gradient(135deg, rgba(16, 185, 129, 0.14), rgba(14, 165, 233, 0.08));
  border-color: rgba(16, 185, 129, 0.38);
}
#${IDS.dialog} .np-pomo-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
#${IDS.dialog} .np-pomo-clock {
  font-size: 27px;
  font-weight: 900;
  letter-spacing: 0.02em;
  line-height: 1.05;
  font-variant-numeric: tabular-nums;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
#${IDS.dialog} .np-pomo-meta {
  min-width: 0;
  flex: 1;
}
#${IDS.dialog} .np-pomo-phase {
  font-size: 10.5px;
  font-weight: 700;
  opacity: 0.8;
  display: flex;
  align-items: center;
  gap: 5px;
}
#${IDS.dialog} .np-pomo-task {
  font-size: 12px;
  font-weight: 800;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 2px;
}
#${IDS.dialog} .np-progress-track {
  height: 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--foreground, #fff) 12%, transparent);
  overflow: hidden;
  margin: 8px 0 9px;
}
#${IDS.dialog} .np-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #8b5cf6, #ec4899);
  transition: width 0.35s ease;
}
#${IDS.dialog} .np-pomo-card.is-break .np-progress-fill {
  background: linear-gradient(90deg, #10b981, #38bdf8);
}
#${IDS.dialog} .np-btn-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

/* Common Buttons & Inputs */
#${IDS.dialog} .np-btn,
#${IDS.toast} .np-btn {
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 16%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 7%, transparent);
  color: inherit;
  border-radius: 8px;
  padding: 4px 9px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  transition: background 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
}
#${IDS.dialog} .np-btn:hover,
#${IDS.toast} .np-btn:hover {
  background: rgba(139, 92, 246, 0.22);
  border-color: rgba(139, 92, 246, 0.52);
}
#${IDS.dialog} .np-btn:active,
#${IDS.toast} .np-btn:active {
  transform: scale(0.97);
}
#${IDS.dialog} .np-btn.is-primary,
#${IDS.toast} .np-btn.is-primary {
  background: linear-gradient(135deg, #7c3aed, #6366f1);
  border-color: rgba(167, 139, 250, 0.65);
  color: #ffffff;
}
#${IDS.dialog} .np-btn.is-primary:hover,
#${IDS.toast} .np-btn.is-primary:hover {
  background: linear-gradient(135deg, #8b5cf6, #4f46e5);
}
#${IDS.dialog} .np-btn.is-success,
#${IDS.toast} .np-btn.is-success {
  background: rgba(16, 185, 129, 0.2);
  border-color: rgba(16, 185, 129, 0.55);
  color: #10b981;
}
#${IDS.dialog} .np-btn.is-warn {
  background: rgba(245, 158, 11, 0.18);
  border-color: rgba(245, 158, 11, 0.55);
  color: #f59e0b;
}
#${IDS.dialog} .np-btn.is-danger:hover {
  background: rgba(239, 68, 68, 0.22);
  border-color: rgba(239, 68, 68, 0.6);
  color: #f87171;
}
#${IDS.dialog} .np-btn.is-sm {
  padding: 2px 7px;
  font-size: 10.5px;
  border-radius: 6px;
}

#${IDS.dialog} .np-input,
#${IDS.dialog} .np-textarea,
#${IDS.dialog} .np-select {
  width: 100%;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 18%, transparent);
  background: color-mix(in srgb, var(--background, #0f172a) 68%, var(--foreground, #fff) 5%);
  color: inherit;
  padding: 6px 8px;
  font-size: 11.5px;
  outline: none;
  font-family: inherit;
}
#${IDS.dialog} .np-input:focus,
#${IDS.dialog} .np-textarea:focus,
#${IDS.dialog} .np-select:focus {
  border-color: rgba(139, 92, 246, 0.8);
}
#${IDS.dialog} .np-textarea {
  resize: vertical;
  min-height: 78px;
  line-height: 1.45;
}

/* Filter Chips */
#${IDS.dialog} .np-filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  align-items: center;
}
#${IDS.dialog} .np-chip {
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 14%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 4%, transparent);
  color: inherit;
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
#${IDS.dialog} .np-chip.is-active {
  background: rgba(139, 92, 246, 0.24);
  border-color: rgba(139, 92, 246, 0.65);
}
#${IDS.dialog} .np-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  flex-shrink: 0;
}

/* Draft Banner */
#${IDS.dialog} .np-draft-banner {
  border-radius: 11px;
  padding: 8px 10px;
  background: rgba(245, 158, 11, 0.13);
  border: 1px dashed rgba(245, 158, 11, 0.55);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
}

/* Block Card */
#${IDS.dialog} .np-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
#${IDS.dialog} .np-block {
  border-radius: 11px;
  padding: 8px 9px;
  background: color-mix(in srgb, var(--foreground, #fff) 4.5%, transparent);
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 11%, transparent);
  border-left-width: 3.5px;
  transition: border-color 0.15s ease, background 0.15s ease;
}
#${IDS.dialog} .np-block.is-draft {
  background: rgba(245, 158, 11, 0.08);
  border-style: dashed;
  border-left-style: solid;
}
#${IDS.dialog} .np-block.is-active-timer {
  background: rgba(139, 92, 246, 0.14);
  border-color: rgba(139, 92, 246, 0.55);
}
#${IDS.dialog} .np-block.is-done {
  opacity: 0.58;
}
#${IDS.dialog} .np-block-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
}
#${IDS.dialog} .np-block-title {
  font-size: 12px;
  font-weight: 700;
  word-break: break-word;
  flex: 1;
}
#${IDS.dialog} .np-block.is-done .np-block-title {
  text-decoration: line-through;
}
#${IDS.dialog} .np-block-desc {
  font-size: 10.5px;
  opacity: 0.76;
  margin-top: 3px;
  word-break: break-word;
}
#${IDS.dialog} .np-block-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 5px;
  font-size: 10px;
}
#${IDS.dialog} .np-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--foreground, #fff) 9%, transparent);
  font-weight: 600;
}
#${IDS.dialog} .np-tag.is-pomo {
  background: rgba(139, 92, 246, 0.18);
  color: #c4b5fd;
}
#${IDS.dialog} .np-tag.is-memo {
  background: rgba(14, 165, 233, 0.18);
  color: #7dd3fc;
}
#${IDS.dialog} .np-draft-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 7px;
  padding-top: 6px;
  border-top: 1px dashed color-mix(in srgb, var(--foreground, #fff) 14%, transparent);
}
#${IDS.dialog} .np-num-input {
  width: 54px;
  padding: 2px 5px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 22%, transparent);
  background: color-mix(in srgb, var(--background, #0f172a) 72%, var(--foreground, #fff) 5%);
  color: inherit;
  font-size: 11px;
  font-weight: 700;
  text-align: center;
}
#${IDS.dialog} .np-block-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  margin-top: 6px;
}

/* Telemetry Tab Cards */
#${IDS.dialog} .np-card {
  border-radius: 12px;
  padding: 10px 11px;
  background: color-mix(in srgb, var(--foreground, #fff) 4.5%, transparent);
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 11%, transparent);
}
#${IDS.dialog} .np-card-title {
  font-size: 11.5px;
  font-weight: 800;
  margin-bottom: 7px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
#${IDS.dialog} .np-bar-row {
  margin-bottom: 7px;
}
#${IDS.dialog} .np-bar-row:last-child {
  margin-bottom: 0;
}
#${IDS.dialog} .np-bar-meta {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  margin-bottom: 3px;
}
#${IDS.dialog} .np-bar-track {
  height: 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
  overflow: hidden;
}
#${IDS.dialog} .np-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.25s ease;
}
#${IDS.dialog} .np-dialogue-box {
  border-radius: 10px;
  padding: 6px 10px;
  background: linear-gradient(135deg, rgba(236, 72, 153, 0.11), rgba(139, 92, 246, 0.12));
  border: 1px solid rgba(236, 72, 153, 0.24);
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 7px;
  transition: border-color 0.16s ease, background 0.16s ease;
}
#${IDS.dialog} .np-dialogue-box:hover {
  border-color: rgba(236, 72, 153, 0.48);
  background: linear-gradient(135deg, rgba(236, 72, 153, 0.16), rgba(139, 92, 246, 0.17));
}
#${IDS.dialog} .np-dialogue-ico {
  font-size: 13px;
  flex-shrink: 0;
  line-height: 1;
}
#${IDS.dialog} .np-dialogue-text {
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1.38;
  flex: 1;
  word-break: break-word;
}

/* Form Section */
#${IDS.dialog} .np-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 8px;
}
#${IDS.dialog} .np-label {
  font-size: 11px;
  font-weight: 700;
  opacity: 0.88;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
#${IDS.dialog} .np-grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
}
#${IDS.dialog} .np-notice {
  border-radius: 9px;
  padding: 7px 9px;
  font-size: 11px;
  line-height: 1.45;
  border: 1px solid rgba(139, 92, 246, 0.4);
  background: rgba(139, 92, 246, 0.12);
}
#${IDS.dialog} .np-notice.is-ok {
  border-color: rgba(16, 185, 129, 0.48);
  background: rgba(16, 185, 129, 0.14);
}
#${IDS.dialog} .np-notice.is-err {
  border-color: rgba(239, 68, 68, 0.5);
  background: rgba(239, 68, 68, 0.14);
}
#${IDS.dialog} .np-empty {
  text-align: center;
  padding: 18px 10px;
  border-radius: 12px;
  border: 1px dashed color-mix(in srgb, var(--foreground, #fff) 18%, transparent);
  opacity: 0.82;
}
#${IDS.dialog} .np-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 11px;
  border-top: 1px solid color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 3%, transparent);
  flex-shrink: 0;
}

/* Standalone hardware-accelerated panel window overrides */
body.np-panel-body #${IDS.dialog} {
  position: fixed;
  inset: 4px;
  top: 4px;
  right: 4px;
  bottom: 4px;
  left: 4px;
  width: auto;
  height: auto;
  max-height: none;
  display: flex !important;
  animation: none !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  background: color-mix(in srgb, var(--background, #141624) 98%, #6366f1 2%);
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.34);
}
body.np-panel-body #${IDS.badge},
body.np-panel-body #${IDS.toast} {
  display: none !important;
}
#${IDS.dialog} .np-panel-alert {
  margin: 8px 11px 0;
  padding: 9px 10px;
  border-radius: 11px;
  background: linear-gradient(135deg, rgba(139, 92, 246, 0.2), rgba(236, 72, 153, 0.14));
  border: 1px solid rgba(167, 139, 250, 0.55);
  flex-shrink: 0;
}
#${IDS.dialog} .np-panel-alert-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  font-weight: 800;
  margin-bottom: 3px;
}
#${IDS.dialog} .np-panel-alert-body {
  font-size: 11px;
  opacity: 0.88;
  line-height: 1.42;
  margin-bottom: 7px;
}
`;

    function injectStyle() {
      if (document.getElementById(IDS.style)) return;
      const el = document.createElement('style');
      el.id = IDS.style;
      el.textContent = CSS;
      (document.head || document.documentElement).appendChild(el);
    }

    // ---- Helpers: Active Block & Telemetry ----
    function getBlockById(id) {
      return (state.data.blocks || []).find((b) => b.id === id) || null;
    }

    function getFirstActionablePomodoroBlock() {
      const blocks = state.data.blocks || [];
      return (
        blocks.find((b) => b.confirmed && b.mode === 'pomodoro' && b.status === 'in_progress') ||
        blocks.find((b) => b.confirmed && b.mode === 'pomodoro' && b.status === 'todo') ||
        blocks.find((b) => b.mode === 'pomodoro' && b.status !== 'done') ||
        null
      );
    }

    function syncDefaultTimerTarget() {
      const t = state.timer;
      if (t.status !== 'idle') return;
      if (t.phase !== 'work') return;
      let blk = t.blockId ? getBlockById(t.blockId) : null;
      if (!blk || blk.status === 'done' || blk.mode !== 'pomodoro') {
        blk = getFirstActionablePomodoroBlock();
        t.blockId = blk ? blk.id : '';
      }
      const mins = blk ? (blk.durationMinutes || state.config.defaultWorkMinutes || 25) : (state.config.defaultWorkMinutes || 25);
      t.totalSec = mins * 60;
      t.remainingSec = mins * 60;
    }

    function triggerPetGrin(ms = 4200) {
      const root = document.getElementById(BASE_PET_ROOT_ID);
      if (!root) return;
      root.classList.add('np-force-grin');
      if (state.grinTimer) clearTimeout(state.grinTimer);
      state.grinTimer = setTimeout(() => {
        state.grinTimer = null;
        const r = document.getElementById(BASE_PET_ROOT_ID);
        if (r) r.classList.remove('np-force-grin');
      }, ms);
    }

    function showToast(toastObj, autoHideMs = 12000) {
      state.toast = toastObj;
      if (state.toastTimer) clearTimeout(state.toastTimer);
      state.toastTimer = null;
      renderToast();
      if (autoHideMs > 0) {
        state.toastTimer = setTimeout(() => {
          state.toastTimer = null;
          state.toast = null;
          renderToast();
        }, autoHideMs);
      }
    }

    function hideToast() {
      if (state.toastTimer) clearTimeout(state.toastTimer);
      state.toastTimer = null;
      state.toast = null;
      renderToast();
    }

    // ---- Shared Pomodoro Timer Client (Synced via Main Process) ----
    function shouldThisWindowAlert() {
      if (IS_PANEL) return true;
      return !state.config.alwaysOnTopOverlay;
    }

    function syncInAppPetVisibility() {
      if (IS_PANEL) return;
      const root = document.getElementById(BASE_PET_ROOT_ID);
      if (!root) return;
      const hideInApp = Boolean(state.config.alwaysOnTopOverlay);
      root.classList.toggle('np-hidden-by-overlay', hideInApp);
      if (hideInApp && state.dialogOpen) {
        state.dialogOpen = false;
      }
    }

    function stopTick() {
      if (state.timer.tickHandle) {
        clearInterval(state.timer.tickHandle);
        state.timer.tickHandle = null;
      }
    }

    function ensureDisplayTick() {
      const t = state.timer;
      if (t.status !== 'running') {
        stopTick();
        return;
      }
      if (t.tickHandle) return;
      t.tickHandle = setInterval(() => {
        if (state.timer.status !== 'running') {
          stopTick();
          return;
        }
        const left = state.timer.endAtMs > 0
          ? Math.max(0, Math.ceil((state.timer.endAtMs - Date.now()) / 1000))
          : state.timer.remainingSec;
        state.timer.remainingSec = left;
        updateLiveClockDom();
      }, 300);
    }

    function applyMainTimerSnapshot(snap, ev) {
      if (!snap || typeof snap !== 'object') return;
      const t = state.timer;
      t.phase = snap.phase || 'work';
      t.status = snap.status || 'idle';
      t.blockId = snap.blockId || '';
      t.totalSec = Number(snap.totalSec) || 25 * 60;
      t.remainingSec = Number(snap.remainingSec) >= 0 ? Number(snap.remainingSec) : t.totalSec;
      t.endAtMs = Number(snap.endAtMs) || 0;
      t.completedCycleCount = Number(snap.completedCycleCount) || 0;
      ensureDisplayTick();

      if (ev && ev.type === 'work_done' && shouldThisWindowAlert()) {
        playChime('done');
        triggerPetGrin(4600);
        const breakMin = ev.breakMin || (ev.shouldLong ? (state.config.longBreakMinutes || 15) : (state.config.shortBreakMinutes || 5));
        showToast({
          title: '🎉 番茄钟完成啦喵！',
          body: ev.finishedTitle
            ? `刚刚专注完成「${ev.finishedTitle}」，辛苦主人啦！要不要先休息 ${breakMin} 分钟，或者继续下一块？`
            : `本轮专注已记录！建议休息 ${breakMin} 分钟伸个懒腰喵～`,
          actions: [
            { label: `☕ 休息 ${breakMin}m`, act: ev.shouldLong ? 'toast-long-break' : 'toast-short-break', primary: true },
            ...(ev.nextBlockId ? [{ label: '▶ 下一块', act: 'toast-next-work', blockId: ev.nextBlockId }] : []),
            { label: '📋 打开日程', act: 'toast-open-dialog' }
          ]
        }, 18000);
      } else if (ev && ev.type === 'break_done' && shouldThisWindowAlert()) {
        playChime('break_done');
        triggerPetGrin(3500);
        showToast({
          title: '✨ 休息结束，满血复活喵！',
          body: ev.nextBlockTitle
            ? `准备好开始下一块「${ev.nextBlockTitle}」（${ev.nextBlockMinutes || 25} 分钟）了吗？`
            : '休息时间到啦，回来挑一个新任务继续推进吧喵～',
          actions: [
            ...(ev.nextBlockId ? [{ label: '🍅 立即开始', act: 'toast-start-now', primary: true }] : []),
            { label: '📋 打开日程', act: 'toast-open-dialog' }
          ]
        }, 15000);
      }
      renderAll();
    }

    async function sendTimerCmd(cmd, arg) {
      try {
        const res = await ipcRenderer.invoke('neko-planner:timer-cmd', cmd, arg);
        if (res && res.ok) {
          if (res.data) state.data = res.data;
          if (res.timer) applyMainTimerSnapshot(res.timer, null);
        }
      } catch {}
    }

    function selectBlockForTimer(blockId, autoStart = false) {
      hideToast();
      sendTimerCmd('select', { blockId, autoStart });
    }

    function startTimer() {
      hideToast();
      sendTimerCmd('start');
    }

    function pauseTimer() {
      sendTimerCmd('pause');
    }

    function resetTimer() {
      sendTimerCmd('reset');
    }

    function adjustTimerMinutes(deltaMin) {
      sendTimerCmd('adjust', Number(deltaMin) || 0);
    }

    function startBreakPhase(isLong) {
      hideToast();
      sendTimerCmd(isLong ? 'long_break' : 'short_break');
    }

    function switchBackToWork() {
      sendTimerCmd('skip_break');
    }

    async function completeCurrentWorkBlock(markDone) {
      await sendTimerCmd('complete', markDone !== false);
    }

    // ---- Base Plugin Telemetry Fetching (Tab 2) ----
    function detectActiveConvIdFromDom() {
      try {
        const m = String(window.location && window.location.href || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        if (m) return m[0].toLowerCase();
      } catch {}
      return '';
    }

    async function refreshBaseTelemetry(force = false) {
      if (state.telemetryLoading && !force) return;
      state.telemetryLoading = true;
      try {
        if (!state.basePrefs) {
          const boot = await ipcRenderer.invoke('neko-hud:get-boot').catch(() => null);
          if (boot && boot.prefs) state.basePrefs = boot.prefs;
        }
        const convId = detectActiveConvIdFromDom();
        const res = await ipcRenderer.invoke('neko-hud:get-state', convId, Boolean(force)).catch(() => null);
        if (res && res.ok) {
          state.telemetry = res;
        }
      } catch {} finally {
        state.telemetryLoading = false;
        if (state.dialogOpen && state.activeTab === 'telemetry') {
          renderDialogBody();
        }
      }
    }

    function getQuotaSummaryFromTelemetry() {
      const conv = state.telemetry && state.telemetry.conv;
      const quota = state.telemetry && state.telemetry.quota;
      const groups = (quota && Array.isArray(quota.groups)) ? quota.groups : [];
      const activeModel = (conv && conv.modelLabel) || '';
      let activeGrp = groups[0] || null;
      if (groups.length > 1) {
        activeGrp = groups.find((g) => (activeModel && /claude|gpt/i.test(activeModel) ? /claude/i.test(g.label) : /gemini/i.test(g.label))) || groups[0];
      }
      const buckets = activeGrp && Array.isArray(activeGrp.buckets) ? activeGrp.buckets : [];
      const fiveH = buckets.find((b) => b.windowKind === '5h' || b.windowLabel === '5-hour') || buckets[0] || null;
      const weekly = buckets.find((b) => b.windowKind === 'weekly' || b.windowLabel === 'Weekly') || buckets[1] || null;
      return { conv, groups, activeGrp, fiveH, weekly };
    }

    function pickRandomDialogue() {
      const custom = (state.basePrefs && Array.isArray(state.basePrefs.customDialogues)) ? state.basePrefs.customDialogues : [];
      const pool = [...custom, ...BUILTIN_DIALOGUES];
      let next = pool[Math.floor(Math.random() * pool.length)] || '今天也要元气满满喵！';
      if (pool.length > 1 && next === state.lastDialogueTemplate) {
        const idx = pool.indexOf(next);
        next = pool[(idx + 1 + Math.floor(Math.random() * (pool.length - 1))) % pool.length];
      }
      state.lastDialogueTemplate = next;
      const { conv, fiveH, weekly } = getQuotaSummaryFromTelemetry();
      const map = {
        quota_5h: fiveH && typeof fiveH.remainingPct === 'number' ? String(fiveH.remainingPct) : '--',
        quota_week: weekly && typeof weekly.remainingPct === 'number' ? String(weekly.remainingPct) : '--',
        ctx_pct: conv && conv.contextPct != null ? String(conv.contextPct) : '--',
        ctx_used: conv ? fmtTok(conv.contextTokens) : '--',
        ctx_max: conv && conv.contextMaxTokens ? fmtTok(conv.contextMaxTokens) : '--',
        tokens: conv ? fmtTok(conv.totalTokens) : '--',
        model: (conv && conv.modelLabel) || 'Gemini'
      };
      state.currentDialogue = next.replace(/\{(quota_5h|quota_week|ctx_pct|ctx_used|ctx_max|tokens|model)\}/g, (_, k) => map[k] || '--');
      return state.currentDialogue;
    }

    function renderQuoteStripHtml() {
      const dlg = state.currentDialogue || pickRandomDialogue();
      return `
        <div class="np-dialogue-box" data-np-act="next-dialogue" title="每次打开自动换新，也可点击再换一句">
          <span class="np-dialogue-ico">🐾</span>
          <div class="np-dialogue-text">${esc(dlg)}</div>
        </div>
      `;
    }

    // ---- Rendering ----
    function updateLiveClockDom() {
      const t = state.timer;
      const clockStr = fmtClock(t.remainingSec);
      const pct = t.totalSec > 0 ? Math.max(0, Math.min(100, Math.round(((t.totalSec - t.remainingSec) / t.totalSec) * 100))) : 0;

      const badge = document.getElementById(IDS.badge);
      if (badge) {
        const timeEl = badge.querySelector('.np-badge-time');
        if (timeEl) timeEl.textContent = clockStr;
      }
      const dialog = document.getElementById(IDS.dialog);
      if (dialog && state.dialogOpen) {
        const cEl = dialog.querySelector('[data-np-live-clock]');
        if (cEl) cEl.textContent = clockStr;
        const pEl = dialog.querySelector('[data-np-live-progress]');
        if (pEl) pEl.style.width = `${pct}%`;
      }
    }

    function renderMiniBadge() {
      const badge = document.getElementById(IDS.badge);
      if (!badge) return;
      const t = state.timer;
      const show = state.config.showMiniBadge !== false && (t.status === 'running' || t.status === 'paused');
      badge.classList.toggle('is-visible', show);
      badge.classList.toggle('is-break', t.phase !== 'work');
      badge.classList.toggle('is-paused', t.status === 'paused');
      if (!show) return;

      const blk = t.blockId ? getBlockById(t.blockId) : null;
      const label = t.phase === 'work'
        ? (blk ? blk.title : '专注中')
        : (t.phase === 'long_break' ? '长休中' : '短休中');
      const icon = t.phase === 'work' ? '🍅' : '☕';
      badge.innerHTML = `
        <span class="np-badge-dot"></span>
        <span>${icon}</span>
        <span class="np-badge-time">${esc(fmtClock(t.remainingSec))}</span>
        <span class="np-badge-title" title="${esc(label)}">${esc(label)}</span>
        <button type="button" class="np-badge-btn" data-np-act="${t.status === 'running' ? 'timer-pause' : 'timer-start'}" title="${t.status === 'running' ? '暂停' : '继续'}">${t.status === 'running' ? '⏸' : '▶'}</button>
      `;
    }

    function renderToast() {
      if (IS_PANEL) {
        renderDialogBody();
        return;
      }
      const el = document.getElementById(IDS.toast);
      if (!el) return;
      if (!state.toast || state.dialogOpen) {
        el.classList.remove('is-visible');
        return;
      }
      const t = state.toast;
      el.classList.add('is-visible');
      el.innerHTML = `
        <div class="np-toast-title">
          <span>${esc(t.title)}</span>
          <button type="button" class="np-btn is-sm" data-np-act="toast-close" style="padding:1px 6px;">×</button>
        </div>
        <div class="np-toast-body">${esc(t.body)}</div>
        <div class="np-toast-actions">
          ${(t.actions || []).map((a) => `
            <button type="button" class="np-btn is-sm ${a.primary ? 'is-primary' : ''}" data-np-act="${esc(a.act)}" ${a.blockId ? `data-np-id="${esc(a.blockId)}"` : ''}>${esc(a.label)}</button>
          `).join('')}
        </div>
      `;
    }

    function renderPlannerListHtml() {
      const t = state.timer;
      const blocks = state.data.blocks || [];
      const stats = state.data.stats || {};
      const draftBlocks = blocks.filter((b) => !b.confirmed && b.status !== 'done');
      const curBlk = t.blockId ? getBlockById(t.blockId) : null;
      const pct = t.totalSec > 0 ? Math.max(0, Math.min(100, Math.round(((t.totalSec - t.remainingSec) / t.totalSec) * 100))) : 0;

      const phaseLabel = t.phase === 'work'
        ? (t.status === 'running' ? '🍅 专注进行中' : (t.status === 'paused' ? '⏸ 专注已暂停' : '🍅 准备专注'))
        : (t.phase === 'long_break' ? '🌿 长休息' : '☕ 短休息');

      const activeTaskTitle = t.phase === 'work'
        ? (curBlk ? `${curBlk.trackName ? `[${curBlk.trackName}] ` : ''}${curBlk.title}` : '未选择定时任务块（可直接自由番茄）')
        : '放松眼睛，喝口水歇一会喵～';

      // Collect unique tracks for multitask filter
      const trackMap = new Map();
      for (const b of blocks) {
        if (b.trackName && !trackMap.has(b.trackName)) {
          trackMap.set(b.trackName, b.trackColor || '#8b5cf6');
        }
      }
      const tracks = Array.from(trackMap.entries());
      const memoCount = blocks.filter((b) => b.mode === 'memo' && b.status !== 'done').length;

      let filtered = blocks;
      if (state.selectedTrack === 'MEMO') {
        filtered = blocks.filter((b) => b.mode === 'memo');
      } else if (state.selectedTrack !== 'ALL') {
        filtered = blocks.filter((b) => b.trackName === state.selectedTrack);
      }

      // Sort: drafts first, then active/todo, then done
      const sorted = [...filtered].sort((a, b) => {
        const rank = (x) => (x.status === 'done' ? 3 : (!x.confirmed ? 0 : (x.id === t.blockId ? 1 : 2)));
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        return (a.order || 0) - (b.order || 0);
      });

      const doneCount = blocks.filter((b) => b.status === 'done').length;

      return `
        ${renderQuoteStripHtml()}

        <div class="np-pomo-card ${t.phase !== 'work' ? 'is-break' : ''}">
          <div class="np-pomo-top">
            <div class="np-pomo-meta">
              <div class="np-pomo-phase">
                <span>${phaseLabel}</span>
                <span style="opacity:.65;">· 今日 ${stats.todayPomodoros || 0} 🍅 (${stats.todayFocusMinutes || 0}m)</span>
              </div>
              <div class="np-pomo-task" title="${esc(activeTaskTitle)}">${esc(activeTaskTitle)}</div>
            </div>
            <div class="np-pomo-clock" data-np-live-clock>${esc(fmtClock(t.remainingSec))}</div>
          </div>
          <div class="np-progress-track">
            <div class="np-progress-fill" data-np-live-progress style="width:${pct}%;"></div>
          </div>
          <div class="np-btn-row">
            ${t.status === 'running'
              ? `<button type="button" class="np-btn is-warn" data-np-act="timer-pause">⏸ 暂停</button>`
              : `<button type="button" class="np-btn is-primary" data-np-act="timer-start">▶ ${t.status === 'paused' ? '继续' : '开始'}</button>`}
            ${t.phase === 'work'
              ? `<button type="button" class="np-btn is-success" data-np-act="timer-complete-block" title="完成当前番茄并标记该块完成">✓ 完成本块</button>`
              : `<button type="button" class="np-btn" data-np-act="timer-skip-break">⏭ 结束休息</button>`}
            <button type="button" class="np-btn is-sm" data-np-act="timer-adj" data-np-val="-5" title="减少5分钟">-5m</button>
            <button type="button" class="np-btn is-sm" data-np-act="timer-adj" data-np-val="5" title="增加5分钟">+5m</button>
            <button type="button" class="np-btn is-sm" data-np-act="timer-reset" title="重置计时">↺</button>
          </div>
        </div>

        ${draftBlocks.length > 0 ? `
          <div class="np-draft-banner">
            <span>✨ <strong>${draftBlocks.length}</strong> 个 AI 规划小块待确认（可改时长或转备忘录）</span>
            <button type="button" class="np-btn is-sm is-primary" data-np-act="confirm-all">✓ 全部确定</button>
          </div>
        ` : ''}

        ${(tracks.length > 1 || memoCount > 0) ? `
          <div class="np-filter-bar">
            <button type="button" class="np-chip ${state.selectedTrack === 'ALL' ? 'is-active' : ''}" data-np-act="filter-track" data-np-val="ALL">全部 (${blocks.length})</button>
            ${tracks.map(([name, col]) => `
              <button type="button" class="np-chip ${state.selectedTrack === name ? 'is-active' : ''}" data-np-act="filter-track" data-np-val="${esc(name)}">
                <i class="np-dot" style="background:${esc(col)};"></i>${esc(name)}
              </button>
            `).join('')}
            ${memoCount > 0 ? `
              <button type="button" class="np-chip ${state.selectedTrack === 'MEMO' ? 'is-active' : ''}" data-np-act="filter-track" data-np-val="MEMO">📌 备忘录 (${memoCount})</button>
            ` : ''}
          </div>
        ` : ''}

        <div class="np-list">
          ${sorted.length === 0 ? `
            <div class="np-empty">
              <div style="font-size:13px;font-weight:800;margin-bottom:5px;">还没有日程任务块喵～</div>
              <div style="font-size:11px;opacity:.78;margin-bottom:10px;">点「✨ AI 规划」贴入计划书自动拆块聚合，或直接手动添加番茄/备忘录。</div>
              <div style="display:flex;justify-content:center;gap:6px;">
                <button type="button" class="np-btn is-primary" data-np-act="go-sub" data-np-val="ai">✨ AI 拆解计划</button>
                <button type="button" class="np-btn" data-np-act="go-add-new">+ 手动添加</button>
              </div>
            </div>
          ` : sorted.map((b) => {
            const isDraft = !b.confirmed && b.status !== 'done';
            const isActive = t.blockId === b.id && t.phase === 'work';
            const draft = state.draftEdits[b.id] || { mode: b.mode, durationMinutes: b.durationMinutes || b.suggestedMinutes || 25 };
            const complexityTxt = b.complexity === 'high' ? '较难' : (b.complexity === 'low' ? '轻松' : '适中');
            return `
              <div class="np-block ${isDraft ? 'is-draft' : ''} ${isActive ? 'is-active-timer' : ''} ${b.status === 'done' ? 'is-done' : ''}" style="border-left-color:${esc(b.trackColor || '#8b5cf6')};">
                <div class="np-block-head">
                  <div class="np-block-title">${b.status === 'done' ? '✅ ' : (b.mode === 'memo' ? '📌 ' : '🍅 ')}${esc(b.title)}</div>
                  <div style="display:flex;gap:3px;flex-shrink:0;">
                    ${!isDraft && b.status !== 'done' && b.mode === 'pomodoro' ? `
                      <button type="button" class="np-btn is-sm ${isActive && t.status === 'running' ? 'is-warn' : 'is-primary'}" data-np-act="${isActive && t.status === 'running' ? 'timer-pause' : 'focus-block'}" data-np-id="${esc(b.id)}">${isActive && t.status === 'running' ? '⏸' : '▶ 专注'}</button>
                    ` : ''}
                    ${!isDraft ? `
                      <button type="button" class="np-btn is-sm ${b.status === 'done' ? '' : 'is-success'}" data-np-act="toggle-done" data-np-id="${esc(b.id)}" title="${b.status === 'done' ? '恢复未完成' : '标记完成'}">${b.status === 'done' ? '↺' : '✓'}</button>
                    ` : ''}
                  </div>
                </div>
                ${b.description ? `<div class="np-block-desc">${esc(b.description)}</div>` : ''}
                <div class="np-block-tags">
                  ${b.trackName ? `<span class="np-tag"><i class="np-dot" style="background:${esc(b.trackColor || '#8b5cf6')};margin-right:3px;"></i>${esc(b.trackName)}</span>` : ''}
                  ${b.dayLabel ? `<span class="np-tag">${esc(b.dayLabel)}</span>` : ''}
                  ${b.mode === 'memo'
                    ? `<span class="np-tag is-memo">📌 备忘录（不定时）</span>`
                    : `<span class="np-tag is-pomo">⏱ ${b.durationMinutes} 分钟${isDraft ? ` · 推荐(${complexityTxt})` : ''}</span>`}
                  ${b.completedPomodoros > 0 ? `<span class="np-tag">已完成 ${b.completedPomodoros} 🍅</span>` : ''}
                </div>

                ${isDraft ? `
                  <div class="np-draft-controls">
                    <button type="button" class="np-btn is-sm ${draft.mode === 'pomodoro' ? 'is-primary' : ''}" data-np-act="draft-mode" data-np-id="${esc(b.id)}" data-np-val="pomodoro">🍅 定时</button>
                    ${draft.mode === 'pomodoro' ? `
                      <input type="number" class="np-num-input" min="5" max="180" step="5" value="${draft.durationMinutes}" data-np-draft-min="${esc(b.id)}" />
                      <span style="font-size:10.5px;opacity:.8;">分</span>
                    ` : ''}
                    <button type="button" class="np-btn is-sm ${draft.mode === 'memo' ? 'is-primary' : ''}" data-np-act="draft-mode" data-np-id="${esc(b.id)}" data-np-val="memo">📌 仅备忘录</button>
                    <button type="button" class="np-btn is-sm is-success" data-np-act="confirm-one" data-np-id="${esc(b.id)}" style="margin-left:auto;">✓ 确定</button>
                    <button type="button" class="np-btn is-sm is-danger" data-np-act="delete-block" data-np-id="${esc(b.id)}" title="删除">×</button>
                  </div>
                ` : `
                  <div class="np-block-actions">
                    <div style="display:flex;gap:4px;">
                      <button type="button" class="np-btn is-sm" data-np-act="edit-block" data-np-id="${esc(b.id)}">✎ 编辑</button>
                      <button type="button" class="np-btn is-sm" data-np-act="quick-toggle-mode" data-np-id="${esc(b.id)}" title="在定时番茄块与备忘录间切换">${b.mode === 'memo' ? '转番茄' : '转备忘'}</button>
                    </div>
                    <div style="display:flex;gap:3px;">
                      <button type="button" class="np-btn is-sm" data-np-act="move-block" data-np-id="${esc(b.id)}" data-np-val="-1" title="上移">↑</button>
                      <button type="button" class="np-btn is-sm" data-np-act="move-block" data-np-id="${esc(b.id)}" data-np-val="1" title="下移">↓</button>
                      <button type="button" class="np-btn is-sm is-danger" data-np-act="delete-block" data-np-id="${esc(b.id)}" title="删除">🗑</button>
                    </div>
                  </div>
                `}
              </div>
            `;
          }).join('')}
        </div>

        ${doneCount > 0 ? `
          <div style="display:flex;justify-content:flex-end;">
            <button type="button" class="np-btn is-sm" data-np-act="clear-done">🧹 清理已完成 (${doneCount})</button>
          </div>
        ` : ''}
      `;
    }

    function renderAiViewHtml() {
      const f = state.aiForm;
      const hasApiKey = Boolean(state.config.llm && state.config.llm.apiKey);
      return `
        <div class="np-card">
          <div class="np-card-title">
            <span>✨ 提交计划书 / 提示词（支持 Multitask 自动聚合）</span>
            <button type="button" class="np-btn is-sm" data-np-act="go-sub" data-np-val="list">← 返回</button>
          </div>

          ${state.aiNotice ? `<div class="np-notice ${state.aiNoticeType === 'ok' ? 'is-ok' : (state.aiNoticeType === 'err' ? 'is-err' : '')}" style="margin-bottom:8px;">${esc(state.aiNotice)}</div>` : ''}

          <div class="np-field">
            <label class="np-label"><span>计划书 / 目标描述</span><span style="font-size:10px;opacity:.65;">可写多个并行任务 A 和 B</span></label>
            <textarea class="np-textarea" data-np-ai="prompt" placeholder="例如：我想在两周内复习完高等数学（极限、导数、积分），同时每天背英语六级高频词并做一篇阅读，希望两个任务交替进行，每天总共约 2 小时…">${esc(f.prompt)}</textarea>
          </div>

          <div class="np-grid-2">
            <div class="np-field">
              <label class="np-label">期望总时间 / 周期</label>
              <input type="text" class="np-input" data-np-ai="targetHorizon" value="${esc(f.targetHorizon)}" placeholder="如：3天 / 2周每天2h" />
            </div>
            <div class="np-field">
              <label class="np-label">多任务聚合方式</label>
              <select class="np-select" data-np-ai="aggregationStrategy">
                <option value="interleaved" ${f.aggregationStrategy === 'interleaved' ? 'selected' : ''}>🔀 交错进行（A/B 交替）</option>
                <option value="grouped" ${f.aggregationStrategy === 'grouped' ? 'selected' : ''}>📦 顺序进行（逐项推进）</option>
              </select>
            </div>
          </div>

          <div class="np-field">
            <label class="np-label"><span>进行速度 / 节奏急缓</span><span style="font-size:10px;opacity:.65;">影响推荐番茄时长</span></label>
            <div class="np-btn-row">
              ${[
                ['relaxed', '🍃 悠闲 (15~25m)'],
                ['normal', '⚖️ 适中 (25~35m)'],
                ['intense', '🔥 冲刺 (35~50m)']
              ].map(([id, lbl]) => `
                <button type="button" class="np-btn is-sm ${f.pace === id ? 'is-primary' : ''}" data-np-act="ai-pace" data-np-val="${id}">${lbl}</button>
              `).join('')}
            </div>
          </div>

          <label style="display:flex;align-items:center;gap:6px;font-size:11px;margin:4px 0 9px;cursor:pointer;">
            <input type="checkbox" data-np-ai="replaceExisting" ${f.replaceExisting ? 'checked' : ''} />
            <span>生成后替换现有日程列表（默认追加到列表）</span>
          </label>

          <div style="display:flex;flex-direction:column;gap:6px;">
            <button type="button" class="np-btn is-primary" data-np-act="ai-dispatch-agy" ${state.agyDispatching || state.aiGenerating ? 'disabled' : ''} style="padding:7px 10px;">
              ${state.agyDispatching ? '⏳ Antigravity 后台拆解中，完成后自动同步…' : `🚀 一键发给 Antigravity 自动拆解（${esc(state.config.agyModel || 'flash')} · 免复制）`}
            </button>
            <div style="display:flex;gap:6px;">
              <button type="button" class="np-btn ${hasApiKey ? 'is-success' : ''}" data-np-act="ai-run-api" ${state.aiGenerating || state.agyDispatching ? 'disabled' : ''} style="flex:1;padding:6px 8px;">
                ${state.aiGenerating ? '⏳ 外部 API 拆解中…' : `⚡ 外部 API${hasApiKey ? '' : ' (未配Key)'}`}
              </button>
              <button type="button" class="np-btn" data-np-act="ai-copy-skill-prompt" style="padding:6px 9px;" title="复制到剪贴板，手动发给当前对话">
                📋 复制提示词
              </button>
            </div>
          </div>
          <div style="font-size:10px;opacity:.72;margin-top:7px;line-height:1.48;">
            💡 点击上方「一键发给 Antigravity」会在后台静默拆解并自动归档临时对话，拆好后直接弹入桌宠待确认列表；如需平时聊天随口提计划也自动同步，可打开右上角 <strong>🪝 聊天同步</strong> 开关。
          </div>
        </div>
      `;
    }

    function renderAddEditViewHtml() {
      const f = state.addForm;
      const isEdit = Boolean(state.editBlockId);
      return `
        <div class="np-card">
          <div class="np-card-title">
            <span>${isEdit ? '✎ 编辑任务块' : '+ 新增任务块 / 备忘录'}</span>
            <button type="button" class="np-btn is-sm" data-np-act="go-sub" data-np-val="list">← 返回</button>
          </div>

          <div class="np-field">
            <label class="np-label">任务块标题 *</label>
            <input type="text" class="np-input" data-np-add="title" value="${esc(f.title)}" placeholder="例如：高数第一章极限习题精练" />
          </div>

          <div class="np-grid-2">
            <div class="np-field">
              <label class="np-label">所属项目 / 轨道</label>
              <input type="text" class="np-input" data-np-add="trackName" value="${esc(f.trackName)}" placeholder="如：高等数学 / 英语" />
            </div>
            <div class="np-field">
              <label class="np-label">日程标签</label>
              <input type="text" class="np-input" data-np-add="dayLabel" value="${esc(f.dayLabel)}" placeholder="如：今日 / Day 1" />
            </div>
          </div>

          <div class="np-field">
            <label class="np-label">执行要点 / 备注（可选）</label>
            <textarea class="np-textarea" style="min-height:56px;" data-np-add="description" placeholder="写下完成标准、页码或资料链接…">${esc(f.description)}</textarea>
          </div>

          <div class="np-field">
            <label class="np-label">任务模式</label>
            <div class="np-btn-row">
              <button type="button" class="np-btn is-sm ${f.mode === 'pomodoro' ? 'is-primary' : ''}" data-np-act="add-mode" data-np-val="pomodoro">🍅 番茄定时块</button>
              <button type="button" class="np-btn is-sm ${f.mode === 'memo' ? 'is-primary' : ''}" data-np-act="add-mode" data-np-val="memo">📌 无定时备忘录</button>
            </div>
          </div>

          ${f.mode === 'pomodoro' ? `
            <div class="np-field">
              <label class="np-label"><span>定时时长（分钟）</span><span>快捷选择</span></label>
              <div style="display:flex;align-items:center;gap:6px;">
                <input type="number" class="np-input" style="width:82px;" min="5" max="180" step="5" data-np-add="durationMinutes" value="${esc(f.durationMinutes)}" />
                ${[15, 25, 35, 45, 60].map((m) => `
                  <button type="button" class="np-btn is-sm ${Number(f.durationMinutes) === m ? 'is-primary' : ''}" data-np-act="add-quick-min" data-np-val="${m}">${m}m</button>
                `).join('')}
              </div>
            </div>
          ` : ''}

          <div style="display:flex;gap:6px;margin-top:8px;">
            <button type="button" class="np-btn is-primary" data-np-act="save-add-block" style="flex:1;padding:6px;">${isEdit ? '✓ 保存修改' : '✓ 添加到日程'}</button>
            <button type="button" class="np-btn" data-np-act="go-sub" data-np-val="list">取消</button>
          </div>
        </div>
      `;
    }

    function renderSettingsViewHtml() {
      const c = state.config;
      const llm = c.llm || {};
      return `
        <div class="np-card">
          <div class="np-card-title">
            <span>⚙️ 番茄钟与 AI 规划设置</span>
            <button type="button" class="np-btn is-sm" data-np-act="go-sub" data-np-val="list">← 返回</button>
          </div>

          <div class="np-grid-2">
            <div class="np-field">
              <label class="np-label">默认专注 (分钟)</label>
              <input type="number" class="np-input" min="5" max="120" data-np-cfg="defaultWorkMinutes" value="${c.defaultWorkMinutes}" />
            </div>
            <div class="np-field">
              <label class="np-label">短休息 (分钟)</label>
              <input type="number" class="np-input" min="1" max="45" data-np-cfg="shortBreakMinutes" value="${c.shortBreakMinutes}" />
            </div>
            <div class="np-field">
              <label class="np-label">长休息 (分钟)</label>
              <input type="number" class="np-input" min="5" max="60" data-np-cfg="longBreakMinutes" value="${c.longBreakMinutes}" />
            </div>
            <div class="np-field">
              <label class="np-label">每几轮触发长休</label>
              <input type="number" class="np-input" min="2" max="10" data-np-cfg="longBreakEvery" value="${c.longBreakEvery}" />
            </div>
          </div>

          <div class="np-field" style="gap:6px;margin-top:2px;">
            <label style="display:flex;align-items:center;justify-content:space-between;font-size:11px;cursor:pointer;">
              <span>🍅 专注时在桌宠旁显示迷你倒计时角标</span>
              <input type="checkbox" data-np-cfg-bool="showMiniBadge" ${c.showMiniBadge !== false ? 'checked' : ''} />
            </label>
            <label style="display:flex;align-items:center;justify-content:space-between;font-size:11px;cursor:pointer;">
              <span>🔔 到点播放风铃提示音</span>
              <span style="display:inline-flex;align-items:center;gap:6px;">
                <button type="button" class="np-btn is-sm" data-np-act="test-chime">试听</button>
                <input type="checkbox" data-np-cfg-bool="soundEnabled" ${c.soundEnabled !== false ? 'checked' : ''} />
              </span>
            </label>
            <label style="display:flex;align-items:center;justify-content:space-between;font-size:11px;cursor:pointer;">
              <span>☕ 专注结束后自动开始休息倒计时</span>
              <input type="checkbox" data-np-cfg-bool="autoStartBreak" ${c.autoStartBreak ? 'checked' : ''} />
            </label>
          </div>

          <div style="border-top:1px solid color-mix(in srgb, var(--foreground, #fff) 12%, transparent);margin:8px 0;padding-top:8px;">
            <div class="np-card-title" style="margin-bottom:6px;">
              <span>🔗 Antigravity 同步与 Hook 联动</span>
            </div>
            <div class="np-field" style="gap:6px;">
              <label style="display:flex;align-items:center;justify-content:space-between;font-size:11px;cursor:pointer;">
                <span>📌 桌宠始终置于桌面最顶层（跨窗口悬浮）</span>
                <input type="checkbox" data-np-cfg-bool="alwaysOnTopOverlay" ${c.alwaysOnTopOverlay ? 'checked' : ''} />
              </label>
              <div style="font-size:10px;opacity:.68;margin-top:-2px;">
                打开后桌宠将在所有软件最顶层显示（透明区域自动鼠标穿透，支持桌面任意拖拽）；关闭后仅在 Antigravity 窗口内显示。
              </div>
              <label style="display:flex;align-items:center;justify-content:space-between;font-size:11px;cursor:pointer;">
                <span>🪝 平时聊天自动识别日程并同步（Hook 开关）</span>
                <input type="checkbox" data-np-cfg-bool="chatAutoSyncHook" ${c.chatAutoSyncHook ? 'checked' : ''} />
              </label>
              <div style="font-size:10px;opacity:.68;margin-top:-2px;">
                默认关闭零打扰；仅在开启后，平时对话中提到学习/工作计划时才会自动拆解并静默同步到桌宠。
              </div>
              <label style="display:flex;align-items:center;justify-content:space-between;font-size:11px;cursor:pointer;">
                <span>🗄️ 一键直连拆解完成后自动归档临时对话</span>
                <input type="checkbox" data-np-cfg-bool="autoArchivePlannerConv" ${c.autoArchivePlannerConv !== false ? 'checked' : ''} />
              </label>
              <div class="np-field" style="margin-bottom:0;margin-top:2px;">
                <label class="np-label">一键直连 Antigravity 模型档位</label>
                <select class="np-select" data-np-cfg-str="agyModel">
                  <option value="flash_lite" ${c.agyModel === 'flash_lite' ? 'selected' : ''}>flash_lite（极速省额）</option>
                  <option value="flash" ${(c.agyModel || 'flash') === 'flash' ? 'selected' : ''}>flash（推荐 · 速度快且准确）</option>
                  <option value="pro" ${c.agyModel === 'pro' ? 'selected' : ''}>pro（复杂长计划书深度规划）</option>
                </select>
              </div>
            </div>
          </div>

          <div style="border-top:1px solid color-mix(in srgb, var(--foreground, #fff) 12%, transparent);margin:8px 0;padding-top:8px;">
            <div class="np-card-title" style="margin-bottom:6px;">
              <span>🔑 外部 LLM API（可选 · 留空则用 AGY 直连）</span>
            </div>
            <div class="np-grid-2">
              <div class="np-field">
                <label class="np-label">接口协议</label>
                <select class="np-select" data-np-llm="provider">
                  <option value="openai" ${llm.provider !== 'gemini' ? 'selected' : ''}>OpenAI 兼容</option>
                  <option value="gemini" ${llm.provider === 'gemini' ? 'selected' : ''}>Gemini 原生</option>
                </select>
              </div>
              <div class="np-field">
                <label class="np-label">模型名称</label>
                <input type="text" class="np-input" data-np-llm="model" value="${esc(llm.model || '')}" placeholder="gpt-4o-mini / gemini-2.5-flash" />
              </div>
            </div>
            <div class="np-field">
              <label class="np-label">Base URL</label>
              <input type="text" class="np-input" data-np-llm="baseUrl" value="${esc(llm.baseUrl || '')}" placeholder="https://api.openai.com/v1" />
            </div>
            <div class="np-field">
              <label class="np-label">API Key（仅存本地配置）</label>
              <input type="password" class="np-input" data-np-llm="apiKey" value="${esc(llm.apiKey || '')}" placeholder="sk-... 或 AIza..." />
            </div>
          </div>

          <button type="button" class="np-btn is-primary" data-np-act="save-settings" style="width:100%;padding:6px;">✓ 保存设置</button>
          ${state.dataPath ? `<div style="font-size:9.5px;opacity:.55;margin-top:6px;word-break:break-all;">数据文件：${esc(state.dataPath)}</div>` : ''}
        </div>
      `;
    }

    function renderTelemetryTabHtml() {
      const { conv, groups, activeGrp, fiveH, weekly } = getQuotaSummaryFromTelemetry();
      const rem5 = fiveH && typeof fiveH.remainingPct === 'number' ? fiveH.remainingPct : null;
      const remW = weekly && typeof weekly.remainingPct === 'number' ? weekly.remainingPct : null;
      const reset5 = fiveH ? fmtResetCountdown(fiveH.resetMs || fiveH.resetAtIso || fiveH.resetAtMs) : '';
      const resetW = weekly ? fmtResetCountdown(weekly.resetMs || weekly.resetAtIso || weekly.resetAtMs) : '';
      const ctxPct = conv && conv.contextPct != null ? conv.contextPct : null;

      const bar = (label, pct, text, col) => `
        <div class="np-bar-row">
          <div class="np-bar-meta">
            <span>${esc(label)}</span>
            <span style="font-weight:700;color:${col};font-variant-numeric:tabular-nums;">${esc(text)}</span>
          </div>
          <div class="np-bar-track"><div class="np-bar-fill" style="width:${pct != null ? Math.max(2, Math.min(100, pct)) : 0}%;background:${col};"></div></div>
        </div>
      `;

      return `
        ${renderQuoteStripHtml()}

        <div class="np-card">
          <div class="np-card-title">
            <span>⚡ ${esc(activeGrp ? String(activeGrp.label || '模型额度').replace(/\s*models?\s*/gi, '') : '模型额度与上下文')}</span>
            <button type="button" class="np-btn is-sm" data-np-act="refresh-telemetry">${state.telemetryLoading ? '同步中…' : '🔄 刷新'}</button>
          </div>
          ${bar('5h 额度', rem5, rem5 !== null ? `剩 ${rem5}%${reset5 ? ` · ${reset5}重置` : ''}` : '同步中…', pctColor(rem5, true))}
          ${bar('周额度', remW, remW !== null ? `剩 ${remW}%${resetW ? ` · ${resetW}重置` : ''}` : '--', pctColor(remW, true))}
          ${bar('上下文', ctxPct, conv && ctxPct !== null ? `${ctxPct}% (${fmtTok(conv.contextTokens)}/${conv.contextMaxTokens ? fmtTok(conv.contextMaxTokens) : '?'})` : '暂无活跃对话', pctColor(ctxPct, false))}
          <div style="display:flex;justify-content:space-between;font-size:10.5px;opacity:.76;margin-top:8px;padding-top:6px;border-top:1px solid color-mix(in srgb, var(--foreground, #fff) 10%, transparent);">
            <span>本对话累计：${conv ? fmtTok(conv.totalTokens) : '--'} tok</span>
            <span>命中率：${conv && conv.cacheHitPct != null ? `${conv.cacheHitPct}%` : '--'}</span>
          </div>
        </div>

        ${groups.length > 1 ? `
          <div class="np-card">
            <div class="np-card-title"><span>📦 全部模型组余量</span></div>
            ${groups.map((g) => {
              const bs = Array.isArray(g.buckets) ? g.buckets : [];
              const bits = bs.map((b) => {
                const r = typeof b.remainingPct === 'number' ? b.remainingPct : 0;
                const w = b.windowKind === '5h' || b.windowLabel === '5-hour' ? '5h' : (b.windowKind === 'weekly' || b.windowLabel === 'Weekly' ? '周' : b.windowLabel);
                return `<span style="color:${pctColor(r, true)};font-weight:700;">${esc(w)} ${r}%</span>`;
              }).join(' · ');
              return `<div style="display:flex;justify-content:space-between;font-size:11px;padding:2px 0;"><span>${esc(String(g.label || '').replace(/\s*models?\s*/gi, ''))}</span><span>${bits || '--'}</span></div>`;
            }).join('')}
          </div>
        ` : ''}

        <div style="font-size:10.5px;opacity:.68;text-align:center;">
          提示：右键点击猫娘可打开完整遥测详情与原版挂件设置喵～
        </div>
      `;
    }

    function renderDialogBody() {
      const dialog = document.getElementById(IDS.dialog);
      if (!dialog) return;
      const isOpen = IS_PANEL ? true : state.dialogOpen;
      dialog.classList.toggle('is-open', isOpen);
      if (!isOpen) return;

      const blocks = state.data.blocks || [];
      const draftCount = blocks.filter((b) => !b.confirmed && b.status !== 'done').length;

      let bodyHtml = '';
      if (state.activeTab === 'telemetry') {
        bodyHtml = renderTelemetryTabHtml();
      } else if (state.subView === 'ai') {
        bodyHtml = renderAiViewHtml();
      } else if (state.subView === 'add') {
        bodyHtml = renderAddEditViewHtml();
      } else if (state.subView === 'settings') {
        bodyHtml = renderSettingsViewHtml();
      } else {
        bodyHtml = renderPlannerListHtml();
      }

      const panelAlertHtml = (IS_PANEL && state.toast) ? `
        <div class="np-panel-alert">
          <div class="np-panel-alert-head">
            <span>${esc(state.toast.title)}</span>
            <button type="button" class="np-btn is-sm" data-np-act="toast-close" style="padding:1px 6px;">×</button>
          </div>
          <div class="np-panel-alert-body">${esc(state.toast.body)}</div>
          <div class="np-btn-row">
            ${(state.toast.actions || []).filter((a) => a.act !== 'toast-open-dialog').map((a) => `
              <button type="button" class="np-btn is-sm ${a.primary ? 'is-primary' : ''}" data-np-act="${esc(a.act)}" ${a.blockId ? `data-np-id="${esc(a.blockId)}"` : ''}>${esc(a.label)}</button>
            `).join('')}
          </div>
        </div>
      ` : '';

      const prevBody = dialog.querySelector('.np-body');
      const prevScroll = prevBody ? prevBody.scrollTop : 0;

      dialog.innerHTML = `
        <div class="np-head">
          <div class="np-tabs">
            <button type="button" class="np-tab ${state.activeTab === 'planner' ? 'is-active' : ''}" data-np-act="switch-tab" data-np-val="planner">
              🍅 日程番茄钟${draftCount > 0 ? `<span class="np-pill-count">${draftCount}</span>` : ''}
            </button>
            <button type="button" class="np-tab ${state.activeTab === 'telemetry' ? 'is-active' : ''}" data-np-act="switch-tab" data-np-val="telemetry">
              📊 额度查询
            </button>
          </div>
          <div class="np-head-actions">
            <button type="button" class="np-pin-btn ${state.config.alwaysOnTopOverlay ? 'is-on' : ''}" data-np-act="toggle-always-on-top" title="${state.config.alwaysOnTopOverlay ? '当前：始终置于桌面顶层显示（点击切回仅在 AGY 窗口显示）' : '当前：仅在 AGY 窗口内显示（点击开启全局桌面置顶）'}">
              <span>📌</span><span>${state.config.alwaysOnTopOverlay ? '顶层' : '置顶'}</span>
            </button>
            ${state.activeTab === 'planner' ? `
              <button type="button" class="np-hook-btn ${state.config.chatAutoSyncHook ? 'is-on' : ''}" data-np-act="toggle-chat-hook" title="${state.config.chatAutoSyncHook ? '已开启：平时聊天提到学习/工作计划时自动识别并同步到桌宠（点击关闭）' : '已关闭：不监听平时聊天（点击开启 Hook 自动识别同步）'}">
                <span class="np-hook-dot"></span><span>${state.config.chatAutoSyncHook ? '同步开' : '同步关'}</span>
              </button>
              <button type="button" class="np-icon-btn ${state.subView === 'settings' ? 'is-active' : ''}" data-np-act="go-sub" data-np-val="${state.subView === 'settings' ? 'list' : 'settings'}" title="番茄钟与同步设置">⚙️</button>
            ` : ''}
            <button type="button" class="np-icon-btn" data-np-act="close-dialog" title="关闭">×</button>
          </div>
        </div>

        ${panelAlertHtml}
        <div class="np-body">${bodyHtml}</div>

        ${state.activeTab === 'planner' && state.subView === 'list' ? `
          <div class="np-footer">
            <button type="button" class="np-btn is-sm is-primary" data-np-act="go-sub" data-np-val="ai">✨ AI 规划</button>
            <button type="button" class="np-btn is-sm" data-np-act="go-add-new">+ 新增块/备忘</button>
            <span style="font-size:10px;opacity:.65;margin-left:auto;">共 ${blocks.filter((b) => b.status !== 'done').length} 待办</span>
          </div>
        ` : ''}
      `;

      const nextBody = dialog.querySelector('.np-body');
      if (nextBody && prevScroll > 0) {
        nextBody.scrollTop = prevScroll;
      }
    }

    function renderAll() {
      syncDefaultTimerTarget();
      syncInAppPetVisibility();
      if (!IS_PANEL) {
        renderMiniBadge();
        renderToast();
      }
      renderDialogBody();
    }

    function stopAgyDispatchPolling() {
      if (state.agyPollTimer) {
        clearInterval(state.agyPollTimer);
        state.agyPollTimer = null;
      }
    }

    function applyDispatchStatus(st, playFeedback = false) {
      if (!st) return;
      if (st.state === 'running') {
        state.agyDispatching = true;
        state.aiNoticeType = 'info';
        state.aiNotice = st.message || 'Antigravity 后台拆解中…';
        renderDialogBody();
      } else if (st.state === 'done') {
        const wasDispatching = state.agyDispatching;
        stopAgyDispatchPolling();
        state.agyDispatching = false;
        state.agyDispatchConvId = '';
        if (st.data) state.data = st.data;
        state.aiForm.prompt = '';
        state.aiNotice = '';
        if (state.subView === 'ai') state.subView = 'list';
        state.selectedTrack = 'ALL';
        if (playFeedback && wasDispatching) {
          playChime('sync');
          triggerPetGrin(3500);
        }
        renderAll();
      } else if (st.state === 'error') {
        stopAgyDispatchPolling();
        state.agyDispatching = false;
        state.agyDispatchConvId = '';
        state.aiNoticeType = 'err';
        state.aiNotice = st.message || '后台拆解失败，可重试或改用复制提示词';
        renderDialogBody();
      }
    }

    function startAgyDispatchPolling(convId) {
      stopAgyDispatchPolling();
      state.agyDispatchConvId = convId || '';
      if (!convId) return;
      const startedAt = Date.now();
      state.agyPollTimer = setInterval(async () => {
        if (!state.agyDispatching || state.agyDispatchConvId !== convId) {
          stopAgyDispatchPolling();
          return;
        }
        if (Date.now() - startedAt > 105000) {
          applyDispatchStatus({
            state: 'error',
            convId,
            message: '等待同步超时，请返回列表查看是否已生成或重试喵～'
          });
          return;
        }
        try {
          const r = await ipcRenderer.invoke('neko-planner:get-dispatch-status', convId);
          if (r && r.ok && r.job) {
            if (r.job.state === 'done') {
              applyDispatchStatus({ ...r.job, data: r.data || r.job.data }, true);
            } else if (r.job.state === 'error') {
              applyDispatchStatus(r.job, false);
            }
          }
        } catch {}
      }, 2000);
    }

    async function refreshPlannerStateFromMain() {
      try {
        const res = await ipcRenderer.invoke('neko-planner:get-state');
        if (res && res.ok) {
          if (res.data) state.data = res.data;
          if (res.config) state.config = { ...state.config, ...res.config };
          if (res.timer) applyMainTimerSnapshot(res.timer, null);
          if (res.dataPath) state.dataPath = res.dataPath;
          renderAll();
        }
      } catch {}
    }

    // ---- Skill Prompt Builder ----
    function buildAntigravitySkillPrompt() {
      const f = state.aiForm;
      const paceText = f.pace === 'intense' ? '紧迫/冲刺' : (f.pace === 'relaxed' ? '轻松/循序渐进' : '适中');
      const stratText = f.aggregationStrategy === 'grouped' ? '顺序进行（按任务分组依次推进）' : '交错进行（多任务交替推进）';
      const lines = [
        '请使用 `neko-planner-addon` Skill 帮我拆解以下日程计划并直接同步到桌宠番茄钟（生成待确认草案）：',
        '',
        `【计划内容】`,
        f.prompt.trim() || '（请在这里补充你的学习/工作计划）',
        '',
        f.targetHorizon ? `【期望总时间/周期】${f.targetHorizon.trim()}` : '',
        `【节奏急缓】${paceText}`,
        `【多任务聚合策略】${stratText}`,
        f.replaceExisting ? '【写入模式】替换我现有的桌宠日程列表' : '【写入模式】追加到我现有的桌宠日程列表'
      ].filter((x) => x !== '');
      return lines.join('\n');
    }

    // ---- DOM Event Handling ----
    async function handleDialogClick(e) {
      const btn = e.target && e.target.closest ? e.target.closest('[data-np-act]') : null;
      if (!btn) return;
      e.stopPropagation();
      const act = btn.getAttribute('data-np-act');
      const val = btn.getAttribute('data-np-val') || '';
      const id = btn.getAttribute('data-np-id') || '';

      if (act === 'close-dialog') {
        if (IS_PANEL) {
          ipcRenderer.send('neko-planner:panel-hide');
        } else {
          state.dialogOpen = false;
          renderAll();
        }
      } else if (act === 'switch-tab') {
        state.activeTab = val === 'telemetry' ? 'telemetry' : 'planner';
        if (state.activeTab === 'telemetry') {
          if (!state.currentDialogue) pickRandomDialogue();
          refreshBaseTelemetry(true);
        }
        renderAll();
      } else if (act === 'go-sub') {
        state.subView = val || 'list';
        state.aiNotice = '';
        renderAll();
      } else if (act === 'go-add-new') {
        state.editBlockId = '';
        state.addForm = {
          title: '',
          trackName: state.selectedTrack !== 'ALL' && state.selectedTrack !== 'MEMO' ? state.selectedTrack : '',
          description: '',
          dayLabel: '今日',
          mode: 'pomodoro',
          durationMinutes: state.config.defaultWorkMinutes || 25
        };
        state.subView = 'add';
        renderAll();
      } else if (act === 'timer-start') {
        startTimer();
      } else if (act === 'timer-pause') {
        pauseTimer();
      } else if (act === 'timer-reset') {
        resetTimer();
      } else if (act === 'timer-adj') {
        adjustTimerMinutes(Number(val) || 0);
      } else if (act === 'timer-complete-block') {
        await completeCurrentWorkBlock(true);
      } else if (act === 'timer-skip-break') {
        switchBackToWork();
      } else if (act === 'focus-block') {
        selectBlockForTimer(id, true);
      } else if (act === 'filter-track') {
        state.selectedTrack = val || 'ALL';
        renderAll();
      } else if (act === 'draft-mode') {
        const blk = getBlockById(id);
        const cur = state.draftEdits[id] || { mode: blk ? blk.mode : 'pomodoro', durationMinutes: (blk && (blk.durationMinutes || blk.suggestedMinutes)) || 25 };
        state.draftEdits[id] = {
          mode: val === 'memo' ? 'memo' : 'pomodoro',
          durationMinutes: cur.durationMinutes || 25
        };
        renderDialogBody();
      } else if (act === 'confirm-one') {
        const blk = getBlockById(id);
        const cur = state.draftEdits[id] || { mode: blk ? blk.mode : 'pomodoro', durationMinutes: blk ? blk.durationMinutes : 25 };
        const res = await ipcRenderer.invoke('neko-planner:confirm-block', id, cur).catch(() => null);
        if (res && res.ok && res.data) {
          delete state.draftEdits[id];
          state.data = res.data;
          renderAll();
        }
      } else if (act === 'confirm-all') {
        for (const [bid, patch] of Object.entries(state.draftEdits)) {
          await ipcRenderer.invoke('neko-planner:confirm-block', bid, patch).catch(() => null);
        }
        state.draftEdits = {};
        const res = await ipcRenderer.invoke('neko-planner:confirm-all-drafts').catch(() => null);
        if (res && res.ok && res.data) {
          state.data = res.data;
          renderAll();
        }
      } else if (act === 'toggle-done') {
        const blk = getBlockById(id);
        if (!blk) return;
        const nextSt = blk.status === 'done' ? 'todo' : 'done';
        const res = await ipcRenderer.invoke('neko-planner:set-block-status', id, nextSt).catch(() => null);
        if (res && res.ok && res.data) {
          state.data = res.data;
          if (nextSt === 'done') triggerPetGrin(2000);
          renderAll();
        }
      } else if (act === 'edit-block') {
        const blk = getBlockById(id);
        if (!blk) return;
        state.editBlockId = blk.id;
        state.addForm = {
          title: blk.title,
          trackName: blk.trackName || '',
          description: blk.description || '',
          dayLabel: blk.dayLabel || '今日',
          mode: blk.mode,
          durationMinutes: blk.durationMinutes || state.config.defaultWorkMinutes || 25
        };
        state.subView = 'add';
        renderAll();
      } else if (act === 'quick-toggle-mode') {
        const blk = getBlockById(id);
        if (!blk) return;
        const nextMode = blk.mode === 'memo' ? 'pomodoro' : 'memo';
        const res = await ipcRenderer.invoke('neko-planner:confirm-block', id, {
          mode: nextMode,
          durationMinutes: nextMode === 'memo' ? 0 : (blk.suggestedMinutes || state.config.defaultWorkMinutes || 25)
        }).catch(() => null);
        if (res && res.ok && res.data) {
          state.data = res.data;
          renderAll();
        }
      } else if (act === 'move-block') {
        const res = await ipcRenderer.invoke('neko-planner:reorder-block', id, Number(val) || 1).catch(() => null);
        if (res && res.ok && res.data) {
          state.data = res.data;
          renderAll();
        }
      } else if (act === 'delete-block') {
        const res = await ipcRenderer.invoke('neko-planner:delete-block', id).catch(() => null);
        if (res && res.ok && res.data) {
          if (state.timer.blockId === id && state.timer.status === 'idle') state.timer.blockId = '';
          state.data = res.data;
          renderAll();
        }
      } else if (act === 'clear-done') {
        const res = await ipcRenderer.invoke('neko-planner:clear-done').catch(() => null);
        if (res && res.ok && res.data) {
          state.data = res.data;
          renderAll();
        }
      } else if (act === 'add-mode') {
        state.addForm.mode = val === 'memo' ? 'memo' : 'pomodoro';
        renderDialogBody();
      } else if (act === 'add-quick-min') {
        state.addForm.durationMinutes = Number(val) || 25;
        renderDialogBody();
      } else if (act === 'save-add-block') {
        const title = String(state.addForm.title || '').trim();
        if (!title) return;
        const res = await ipcRenderer.invoke('neko-planner:upsert-block', {
          ...(state.editBlockId ? { id: state.editBlockId } : {}),
          title,
          trackName: String(state.addForm.trackName || '').trim() || '自定义日程',
          description: String(state.addForm.description || '').trim(),
          dayLabel: String(state.addForm.dayLabel || '').trim() || '今日',
          mode: state.addForm.mode,
          durationMinutes: state.addForm.mode === 'memo' ? 0 : Number(state.addForm.durationMinutes) || 25,
          confirmed: true
        }).catch(() => null);
        if (res && res.ok && res.data) {
          state.data = res.data;
          state.editBlockId = '';
          state.subView = 'list';
          renderAll();
        }
      } else if (act === 'toggle-always-on-top') {
        const nextVal = !state.config.alwaysOnTopOverlay;
        const res = await ipcRenderer.invoke('neko-planner:save-config', { alwaysOnTopOverlay: nextVal }).catch(() => null);
        if (res && res.ok && res.config) {
          state.config = res.config;
          renderAll();
        }
      } else if (act === 'toggle-chat-hook') {
        const nextVal = !state.config.chatAutoSyncHook;
        const res = await ipcRenderer.invoke('neko-planner:save-config', { chatAutoSyncHook: nextVal }).catch(() => null);
        if (res && res.ok && res.config) {
          state.config = res.config;
          renderAll();
        }
      } else if (act === 'ai-pace') {
        state.aiForm.pace = val;
        renderDialogBody();
      } else if (act === 'ai-dispatch-agy') {
        if (!String(state.aiForm.prompt || '').trim()) {
          state.aiNoticeType = 'err';
          state.aiNotice = '请先输入计划书或任务描述喵～';
          renderDialogBody();
          return;
        }
        state.agyDispatching = true;
        state.aiNoticeType = 'info';
        state.aiNotice = '正在连接本地 Antigravity 服务发起后台拆解…';
        renderDialogBody();
        const res = await ipcRenderer.invoke('neko-planner:dispatch-agy-plan', { ...state.aiForm }).catch((err) => ({ ok: false, error: String(err) }));
        if (res && res.ok) {
          state.aiNoticeType = 'info';
          state.aiNotice = `🚀 已发送给 Antigravity（${res.model || 'flash'}）后台拆解中，无需手动粘贴，完成后将自动切回列表提醒你确认喵～`;
          startAgyDispatchPolling(res.convId);
          renderDialogBody();
        } else {
          stopAgyDispatchPolling();
          state.agyDispatching = false;
          state.agyDispatchConvId = '';
          state.aiNoticeType = 'err';
          state.aiNotice = (res && res.error) || '未能直连本地 Antigravity 服务，可点「📋 复制提示词」手动发送';
          renderDialogBody();
        }
      } else if (act === 'ai-copy-skill-prompt') {
        const txt = buildAntigravitySkillPrompt();
        try {
          await navigator.clipboard.writeText(txt);
          state.aiNoticeType = 'ok';
          state.aiNotice = '已复制到剪贴板！直接粘贴发给 Antigravity 对话框，模型拆解完成后会自动同步到这里喵～';
        } catch {
          state.aiNoticeType = 'info';
          state.aiNotice = '请在 Antigravity 聊天框输入：“使用 neko-planner-addon 帮我把计划同步到桌宠番茄钟”并附上你的计划书。';
        }
        renderDialogBody();
      } else if (act === 'ai-run-api') {
        if (!String(state.aiForm.prompt || '').trim()) {
          state.aiNoticeType = 'err';
          state.aiNotice = '请先输入计划书或任务提示词喵～';
          renderDialogBody();
          return;
        }
        state.aiGenerating = true;
        state.aiNotice = '';
        renderDialogBody();
        const res = await ipcRenderer.invoke('neko-planner:generate-plan', { ...state.aiForm }).catch((err) => ({ ok: false, error: String(err) }));
        state.aiGenerating = false;
        if (res && res.ok && res.data) {
          state.data = res.data;
          state.aiForm.prompt = '';
          state.aiNotice = '';
          state.subView = 'list';
          state.selectedTrack = 'ALL';
          playChime('sync');
          triggerPetGrin(3000);
          renderAll();
        } else {
          state.aiNoticeType = 'err';
          state.aiNotice = (res && res.error) || '生成失败，请检查设置或改用 Antigravity 对话 Skill';
          renderDialogBody();
        }
      } else if (act === 'test-chime') {
        playChime('done');
      } else if (act === 'save-settings') {
        const dialog = document.getElementById(IDS.dialog);
        if (!dialog) return;
        const patch = { llm: { ...state.config.llm } };
        dialog.querySelectorAll('[data-np-cfg]').forEach((el) => {
          patch[el.getAttribute('data-np-cfg')] = Number(el.value);
        });
        dialog.querySelectorAll('[data-np-cfg-bool]').forEach((el) => {
          patch[el.getAttribute('data-np-cfg-bool')] = Boolean(el.checked);
        });
        dialog.querySelectorAll('[data-np-cfg-str]').forEach((el) => {
          patch[el.getAttribute('data-np-cfg-str')] = String(el.value || '').trim();
        });
        dialog.querySelectorAll('[data-np-llm]').forEach((el) => {
          patch.llm[el.getAttribute('data-np-llm')] = String(el.value || '').trim();
        });
        const res = await ipcRenderer.invoke('neko-planner:save-config', patch).catch(() => null);
        if (res && res.ok && res.config) {
          state.config = res.config;
          state.subView = 'list';
          renderAll();
        }
      } else if (act === 'next-dialogue') {
        pickRandomDialogue();
        renderDialogBody();
      } else if (act === 'refresh-telemetry') {
        refreshBaseTelemetry(true);
      } else if (act === 'toast-close') {
        hideToast();
      } else if (act === 'toast-short-break') {
        hideToast();
        startBreakPhase(false);
      } else if (act === 'toast-long-break') {
        hideToast();
        startBreakPhase(true);
      } else if (act === 'toast-next-work') {
        hideToast();
        selectBlockForTimer(id, true);
      } else if (act === 'toast-start-now') {
        hideToast();
        startTimer();
      } else if (act === 'toast-open-dialog') {
        hideToast();
        state.dialogOpen = true;
        state.activeTab = 'planner';
        state.subView = 'list';
        pickRandomDialogue();
        renderAll();
      }
    }

    function handleDialogInput(e) {
      const t = e.target;
      if (!t || !t.getAttribute) return;
      const aiKey = t.getAttribute('data-np-ai');
      if (aiKey) {
        state.aiForm[aiKey] = t.type === 'checkbox' ? Boolean(t.checked) : t.value;
        return;
      }
      const addKey = t.getAttribute('data-np-add');
      if (addKey) {
        state.addForm[addKey] = t.type === 'number' ? Number(t.value) : t.value;
        return;
      }
      const draftMinId = t.getAttribute('data-np-draft-min');
      if (draftMinId) {
        const blk = getBlockById(draftMinId);
        const cur = state.draftEdits[draftMinId] || { mode: blk ? blk.mode : 'pomodoro', durationMinutes: 25 };
        state.draftEdits[draftMinId] = {
          ...cur,
          mode: 'pomodoro',
          durationMinutes: Math.max(5, Math.min(180, Math.round(Number(t.value) || 25)))
        };
      }
    }

    // ---- Mount onto Base Pet Root ----
    function attachToBasePetRoot(root) {
      if (!root || root.__npAddonAttached) return;
      root.__npAddonAttached = true;
      state.mounted = true;

      injectStyle();
      root.classList.add('np-suppress-native-bubble');

      // Mini Pomodoro badge
      let badge = document.getElementById(IDS.badge);
      if (!badge) {
        badge = document.createElement('div');
        badge.id = IDS.badge;
        root.appendChild(badge);
      }
      badge.addEventListener('click', (e) => {
        const innerBtn = e.target && e.target.closest ? e.target.closest('[data-np-act]') : null;
        if (innerBtn) {
          handleDialogClick(e);
          return;
        }
        e.stopPropagation();
        state.dialogOpen = !state.dialogOpen;
        state.activeTab = 'planner';
        if (state.dialogOpen) pickRandomDialogue();
        renderAll();
      });

      // Toast bubble
      let toast = document.getElementById(IDS.toast);
      if (!toast) {
        toast = document.createElement('div');
        toast.id = IDS.toast;
        root.appendChild(toast);
      }
      toast.addEventListener('click', handleDialogClick);

      // Expanded Tab Dialog
      let dialog = document.getElementById(IDS.dialog);
      if (!dialog) {
        dialog = document.createElement('div');
        dialog.id = IDS.dialog;
        root.appendChild(dialog);
      }
      dialog.addEventListener('click', handleDialogClick);
      dialog.addEventListener('input', handleDialogInput);
      dialog.addEventListener('change', handleDialogInput);
      // Prevent accidental drag / key leak to Antigravity editor
      dialog.addEventListener('pointerdown', (e) => e.stopPropagation());
      dialog.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          if (IS_PANEL) {
            ipcRenderer.send('neko-planner:panel-hide');
          } else {
            state.dialogOpen = false;
            renderAll();
          }
        }
      });

      // Hook character left-click WITHOUT blocking base plugin's Q-elastic / sound / particle feedback
      const avatarBtn = root.querySelector('.gn-avatar-btn');
      if (avatarBtn) {
        let downInfo = null;
        avatarBtn.addEventListener('pointerdown', (e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          downInfo = { id: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now() };
        }, true);
        avatarBtn.addEventListener('pointerup', (e) => {
          if (!downInfo || e.pointerId !== downInfo.id) return;
          const dx = e.clientX - downInfo.x;
          const dy = e.clientY - downInfo.y;
          const dt = Date.now() - downInfo.t;
          downInfo = null;
          if (dx * dx + dy * dy < 81 && dt < 750) {
            state.dialogOpen = !state.dialogOpen;
            if (state.dialogOpen) {
              hideToast();
              pickRandomDialogue();
              refreshPlannerStateFromMain();
              refreshBaseTelemetry(state.activeTab === 'telemetry');
            }
            renderAll();
          }
        }, true);
        avatarBtn.addEventListener('pointercancel', () => {
          downInfo = null;
        }, true);
      }

      // Close dialog automatically when user right-clicks to open base plugin's telemetry/settings panel,
      // and allow base plugin's Turn-End summary bubble to shine through when not overridden
      const thoughtHit = root.querySelector('.gn-thought-hit');
      const syncNativeAllowState = () => {
        if (root.classList.contains('is-panel-open') && state.dialogOpen) {
          state.dialogOpen = false;
          renderAll();
        }
        const isTurnBubble = Boolean(
          thoughtHit &&
          root.classList.contains('is-bubble-open') &&
          /对话完成/.test(thoughtHit.textContent || '')
        );
        root.classList.toggle('np-allow-turn-bubble', isTurnBubble && !state.dialogOpen);
      };

      const mo = new MutationObserver(syncNativeAllowState);
      mo.observe(root, { attributes: true, attributeFilter: ['class'] });
      if (thoughtHit) {
        const moHit = new MutationObserver(syncNativeAllowState);
        moHit.observe(thoughtHit, { childList: true, subtree: true, characterData: true });
      }

      if (IS_PANEL) {
        state.dialogOpen = true;
      }

      // Click outside closes dialog cleanly (only in AGY in-app mode; panelWin uses OS blur)
      if (!IS_PANEL) {
        document.addEventListener('pointerdown', (e) => {
          if (!state.dialogOpen) return;
          if (root.contains(e.target)) return;
          state.dialogOpen = false;
          renderAll();
        });
      }

      renderAll();
    }

    async function bootAddon() {
      try {
        const res = await ipcRenderer.invoke('neko-planner:get-state');
        if (res && res.ok) {
          if (res.data) state.data = res.data;
          if (res.config) state.config = { ...state.config, ...res.config };
          if (res.timer) applyMainTimerSnapshot(res.timer, null);
          if (res.dataPath) state.dataPath = res.dataPath;
          state.activeTab = state.config.defaultTab === 'telemetry' ? 'telemetry' : 'planner';
          syncDefaultTimerTarget();
          syncInAppPetVisibility();
        }
      } catch {}
      refreshBaseTelemetry(false);

      ipcRenderer.on('neko-planner:timer-sync', (_event, payload) => {
        if (!payload || !payload.timer) return;
        applyMainTimerSnapshot(payload.timer, payload.event || null);
      });

      if (IS_PANEL) {
        ipcRenderer.on('neko-planner:panel-opened', (_event, opts) => {
          state.dialogOpen = true;
          if (opts && opts.tab) state.activeTab = opts.tab === 'telemetry' ? 'telemetry' : 'planner';
          if (opts && opts.subView) state.subView = opts.subView;
          pickRandomDialogue();
          refreshPlannerStateFromMain();
          refreshBaseTelemetry(state.activeTab === 'telemetry');
          renderAll();
        });
      }

      ipcRenderer.on('neko-planner:agy-dispatch-status', (_event, st) => {
        applyDispatchStatus(st, true);
      });

      ipcRenderer.on('neko-planner:data-updated', (_event, payload) => {
        if (!payload) return;
        const prevDraftCount = (state.data.blocks || []).filter((b) => !b.confirmed && b.status !== 'done').length;
        if (payload.data) state.data = payload.data;
        if (payload.config) state.config = { ...state.config, ...payload.config };
        const nextDraftCount = (state.data.blocks || []).filter((b) => !b.confirmed && b.status !== 'done').length;
        if (payload.reason === 'external-sync' && nextDraftCount > prevDraftCount && shouldThisWindowAlert()) {
          playChime('sync');
          triggerPetGrin(3500);
          if (!state.dialogOpen) {
            showToast({
              title: '✨ 新日程计划已送达喵！',
              body: `收到 ${nextDraftCount} 个待确认任务块，点我确认番茄时长或切换为备忘录吧～`,
              actions: [
                { label: '📋 打开确认', act: 'toast-open-dialog', primary: true }
              ]
            }, 14000);
          }
        }
        renderAll();
      });

      const tryMount = () => {
        const root = document.getElementById(BASE_PET_ROOT_ID);
        if (root) {
          attachToBasePetRoot(root);
          return true;
        }
        return false;
      };

      if (!tryMount()) {
        const waiter = setInterval(() => {
          if (tryMount()) clearInterval(waiter);
        }, 500);
        setTimeout(() => clearInterval(waiter), 120000);
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => setTimeout(bootAddon, 450), { once: true });
    } else {
      setTimeout(bootAddon, 450);
    }
  } catch (err) {
    try { console.error('[Neko-Planner-Addon] preload error:', err); } catch {}
  }
})();
// ===== NEKO_PLANNER_ADDON_END =====
