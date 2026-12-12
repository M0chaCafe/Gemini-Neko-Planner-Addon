'use strict';

(function () {
  const { ipcRenderer } = require('electron');

  const wrap = document.getElementById('np-pet-wrap');
  const avatarBtn = wrap ? wrap.querySelector('.gn-avatar-btn') : null;
  const badgeEl = document.getElementById('np-pet-badge');
  if (!wrap || !avatarBtn) return;

  let showMiniBadge = true;
  let pokeUntil = 0;
  let pokeTimer = null;
  let celebrateUntil = 0;
  let celebrateTimer = null;
  let pokeCombo = 0;
  let lastPokeAt = 0;
  let agyPose = 'idle';

  let timerSnap = { phase: 'work', status: 'idle', remainingSec: 1500, endAtMs: 0 };
  let badgeTick = null;

  // ---- Native Base Plugin Sound Engine ----
  let soundPrefs = { soundEnabled: true, soundSet: 'boing', volume: 0.78 };
  let soundsB64 = {};
  let customAudio = null;
  let audioCtx = null;
  let audioSuspendTimer = null;
  const decodedBuffers = {};
  const decodingPromises = {};

  function getAudioCtx() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      if (audioSuspendTimer) clearTimeout(audioSuspendTimer);
      audioSuspendTimer = setTimeout(() => {
        audioSuspendTimer = null;
        if (audioCtx && audioCtx.state === 'running') {
          audioCtx.suspend().catch(() => {});
        }
      }, 60000);
      return audioCtx;
    } catch {
      return null;
    }
  }

  function b64ToArrayBuffer(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function decodeSoundKey(key, b64) {
    if (!b64) return Promise.resolve(null);
    if (decodedBuffers[key]) return Promise.resolve(decodedBuffers[key]);
    if (decodingPromises[key]) return decodingPromises[key];
    const ctx = getAudioCtx();
    if (!ctx) return Promise.resolve(null);
    const p = ctx.decodeAudioData(b64ToArrayBuffer(b64).slice(0))
      .then((buf) => {
        decodedBuffers[key] = buf;
        delete decodingPromises[key];
        return buf;
      })
      .catch(() => {
        delete decodingPromises[key];
        return null;
      });
    decodingPromises[key] = p;
    return p;
  }

  function playDecoded(key, b64, volScale = 1) {
    if (soundPrefs.soundEnabled === false || !b64) return;
    const vol = Math.max(0, Math.min(1, Number(soundPrefs.volume) || 0.78)) * volScale;
    if (vol <= 0.005) return;
    const ctx = getAudioCtx();
    if (!ctx) return;
    const startBuf = (buf) => {
      if (!buf) return;
      try {
        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        src.buffer = buf;
        gain.gain.setValueAtTime(vol, ctx.currentTime);
        src.connect(gain);
        gain.connect(ctx.destination);
        src.start(0);
      } catch {}
    };
    if (decodedBuffers[key]) startBuf(decodedBuffers[key]);
    else decodeSoundKey(key, b64).then(startBuf);
  }

  function playPressSound() {
    if (soundPrefs.soundEnabled === false) return;
    const set = soundPrefs.soundSet || 'boing';
    if (set === 'custom') return;
    const key = `${set}_press`;
    playDecoded(key, soundsB64[key] || soundsB64.boing_press, 0.9);
  }

  function playReleaseSound(isCombo) {
    if (soundPrefs.soundEnabled === false) return;
    if (isCombo && soundsB64.combo_chime) {
      playDecoded('combo_chime', soundsB64.combo_chime, 1.0);
      return;
    }
    const set = soundPrefs.soundSet || 'boing';
    if (set === 'custom' && customAudio && customAudio.b64) {
      playDecoded('custom', customAudio.b64, 1.0);
      return;
    }
    const key = `${set}_release`;
    playDecoded(key, soundsB64[key] || soundsB64.boing_release, 1.0);
  }

  function warmActiveSounds() {
    if (soundPrefs.soundEnabled === false) return;
    const set = soundPrefs.soundSet || 'boing';
    if (set === 'custom' && customAudio && customAudio.b64) {
      decodeSoundKey('custom', customAudio.b64);
    } else {
      decodeSoundKey(`${set}_press`, soundsB64[`${set}_press`] || soundsB64.boing_press);
      decodeSoundKey(`${set}_release`, soundsB64[`${set}_release`] || soundsB64.boing_release);
    }
    if (soundsB64.combo_chime) decodeSoundKey('combo_chime', soundsB64.combo_chime);
  }

  function updatePose() {
    const now = Date.now();
    const pose = now < pokeUntil
      ? 'xd'
      : (now < celebrateUntil ? 'grin' : (agyPose || 'idle'));
    if (wrap.getAttribute('data-pose') !== pose) {
      wrap.setAttribute('data-pose', pose);
      wrap.querySelectorAll('.gn-frame').forEach((img) => {
        img.classList.toggle('is-active', img.getAttribute('data-frame') === pose);
      });
    }
  }

  function triggerCelebrate(ms = 4000) {
    celebrateUntil = Date.now() + ms;
    if (celebrateTimer) clearTimeout(celebrateTimer);
    celebrateTimer = setTimeout(() => { celebrateTimer = null; updatePose(); }, ms + 30);
    updatePose();
  }

  function spawnParticles(clientX, clientY, isCombo) {
    const glyphs = isCombo ? ['✦', '♥', '✨', '♪', '★'] : ['><', '✦', '♥'];
    const colors = ['#a78bfa', '#f472b6', '#60a5fa', '#fbbf24'];
    const count = isCombo ? 5 : 3;
    for (let i = 0; i < count; i++) {
      const el = document.createElement('span');
      el.className = 'np-ov-particle';
      el.textContent = glyphs[Math.floor(Math.random() * glyphs.length)];
      el.style.color = colors[i % colors.length];
      el.style.left = `${Math.round(clientX + (Math.random() - 0.5) * 32)}px`;
      el.style.top = `${Math.round(clientY - 8 + (Math.random() - 0.5) * 16)}px`;
      document.body.appendChild(el);
      setTimeout(() => { try { el.remove(); } catch {} }, 840);
    }
  }

  // ---- Compact Bottom Pomodoro Badge ----
  function fmtClock(sec) {
    const s = Math.max(0, Math.ceil(Number(sec) || 0));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function renderBadge() {
    if (!badgeEl) return;
    const vis = showMiniBadge && (timerSnap.status === 'running' || timerSnap.status === 'paused');
    badgeEl.classList.toggle('is-visible', vis);
    badgeEl.classList.toggle('is-break', timerSnap.phase !== 'work');
    badgeEl.classList.toggle('is-paused', timerSnap.status === 'paused');
    if (!vis) return;
    const left = timerSnap.status === 'running' && timerSnap.endAtMs > 0
      ? Math.max(0, Math.ceil((timerSnap.endAtMs - Date.now()) / 1000))
      : timerSnap.remainingSec;
    const icon = timerSnap.phase === 'work' ? '🍅' : '☕';
    badgeEl.innerHTML = `
      <span class="np-b-dot"></span>
      <span>${icon}</span>
      <span class="np-b-time">${fmtClock(left)}</span>
      <button type="button" class="np-b-btn" data-np-bact="${timerSnap.status === 'running' ? 'pause' : 'start'}" title="${timerSnap.status === 'running' ? '暂停' : '继续'}">${timerSnap.status === 'running' ? '⏸' : '▶'}</button>
    `;
  }

  function syncBadgeTick() {
    if (timerSnap.status === 'running') {
      if (!badgeTick) {
        badgeTick = setInterval(() => {
          if (timerSnap.status !== 'running') {
            clearInterval(badgeTick);
            badgeTick = null;
            return;
          }
          const tEl = badgeEl && badgeEl.querySelector('.np-b-time');
          if (tEl && timerSnap.endAtMs > 0) {
            tEl.textContent = fmtClock(Math.max(0, Math.ceil((timerSnap.endAtMs - Date.now()) / 1000)));
          }
        }, 350);
      }
    } else if (badgeTick) {
      clearInterval(badgeTick);
      badgeTick = null;
    }
  }

  if (badgeEl) {
    badgeEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.target && e.target.closest ? e.target.closest('[data-np-bact]') : null;
      if (btn) {
        const cmd = btn.getAttribute('data-np-bact');
        ipcRenderer.invoke('neko-planner:timer-cmd', cmd).catch(() => {});
        return;
      }
      ipcRenderer.send('neko-planner:panel-toggle', { forceOpen: true, tab: 'planner' });
    });
  }

  // ---- Zero-Async, Zero-Passthrough Click & Drag (100% Reliable Rapid Clicking!) ----
  let drag = null;
  let moveRaf = 0;
  let pendingDelta = null;

  avatarBtn.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    drag = {
      id: e.pointerId,
      sx: e.screenX,
      sy: e.screenY,
      moved: false,
      t: Date.now()
    };
    avatarBtn.classList.add('is-pressed');
    try { avatarBtn.setPointerCapture(e.pointerId); } catch {}
    playPressSound();
  });

  avatarBtn.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.screenX - drag.sx;
    const dy = e.screenY - drag.sy;
    if (!drag.moved && dx * dx + dy * dy >= 81) {
      drag.moved = true;
      avatarBtn.classList.remove('is-pressed');
      wrap.classList.add('is-dragging');
      ipcRenderer.send('neko-planner:pet-drag-start');
    }
    if (!drag.moved) return;
    pendingDelta = { dx, dy };
    if (!moveRaf) {
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        if (pendingDelta) {
          ipcRenderer.send('neko-planner:pet-drag-delta', pendingDelta);
          pendingDelta = null;
        }
      });
    }
  });

  function endPointer(e, canceled) {
    if (!drag || e.pointerId !== drag.id) return;
    const cur = drag;
    drag = null;
    avatarBtn.classList.remove('is-pressed');
    wrap.classList.remove('is-dragging');
    try { avatarBtn.releasePointerCapture(e.pointerId); } catch {}
    if (cur.moved) {
      ipcRenderer.send('neko-planner:pet-drag-end');
      return;
    }
    if (canceled) return;
    if (Date.now() - cur.t < 750) {
      const now = Date.now();
      pokeCombo = now - lastPokeAt <= 1600 ? pokeCombo + 1 : 1;
      lastPokeAt = now;
      const isCombo = pokeCombo >= 3;
      if (isCombo) {
        pokeCombo = 0;
        pokeUntil = 0;
        triggerCelebrate(2200);
      } else {
        pokeUntil = now + 1050;
        if (pokeTimer) clearTimeout(pokeTimer);
        pokeTimer = setTimeout(() => { pokeTimer = null; updatePose(); }, 1080);
      }
      playReleaseSound(isCombo);
      updatePose();
      spawnParticles(e.clientX, e.clientY, isCombo);
      ipcRenderer.send('neko-planner:panel-toggle');
    }
  }

  avatarBtn.addEventListener('pointerup', (e) => endPointer(e, false));
  avatarBtn.addEventListener('pointercancel', (e) => endPointer(e, true));

  avatarBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    ipcRenderer.send('neko-planner:panel-toggle', { forceOpen: true, tab: 'planner', subView: 'settings' });
  });

  // ---- Boot & Live Sync ----
  async function bootPet() {
    try {
      const boot = await ipcRenderer.invoke('neko-planner:get-overlay-boot');
      if (!boot || !boot.ok) return;
      const bp = boot.basePrefs || {};
      const sz = Math.max(64, Math.min(360, Number(boot.effectiveSize) || Number(bp.size) || 112));
      const op = Math.max(0.35, Math.min(1, Number(bp.opacity) || 1));
      wrap.style.setProperty('--np-pet-size', `${sz}px`);
      avatarBtn.style.opacity = String(op);

      soundPrefs = {
        soundEnabled: bp.soundEnabled !== false,
        soundSet: bp.soundSet || 'boing',
        volume: Number.isFinite(Number(bp.volume)) ? Number(bp.volume) : 0.78
      };
      soundsB64 = boot.sounds || {};
      customAudio = boot.customAudio || null;
      showMiniBadge = !(boot.config && boot.config.showMiniBadge === false);

      const frames = boot.frames || {};
      wrap.querySelectorAll('.gn-frame').forEach((img) => {
        const key = img.getAttribute('data-frame');
        if (frames[key]) img.src = frames[key];
      });
      if (boot.timer) {
        timerSnap = boot.timer;
        syncBadgeTick();
        renderBadge();
      }
      updatePose();
      setTimeout(warmActiveSounds, 400);
    } catch {}
  }

  ipcRenderer.on('neko-planner:timer-sync', (_ev, payload) => {
    if (!payload) return;
    if (payload.timer) {
      timerSnap = payload.timer;
      syncBadgeTick();
      renderBadge();
    }
    if (payload.event && (payload.event.type === 'work_done' || payload.event.type === 'break_done')) {
      triggerCelebrate(4500);
    }
  });

  ipcRenderer.on('neko-planner:data-updated', (_ev, payload) => {
    if (payload && payload.config) {
      showMiniBadge = payload.config.showMiniBadge !== false;
      renderBadge();
    }
    if (payload && payload.reason === 'external-sync') {
      triggerCelebrate(3200);
    }
  });

  async function pollAgyPose() {
    try {
      const res = await ipcRenderer.invoke('neko-hud:get-state', '', false).catch(() => null);
      if (res && res.ok) {
        const waiting = Array.isArray(res.waitingProjects) && res.waitingProjects.length > 0;
        const thinking = Boolean(res.conv && res.conv.isThinking);
        agyPose = waiting ? 'wait' : (thinking ? 'eat' : 'idle');
        updatePose();
      }
    } catch {}
  }

  bootPet();
  setInterval(pollAgyPose, 4000);
})();
