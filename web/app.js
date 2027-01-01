(() => {
  "use strict";

  const ACTION_META = {
    block:  { name: "格擋 / 招架", short: "PARRY", label: "格擋 BLOCK" },
    dex:    { name: "後撤閃避",   short: "DEX ←", label: "← 閃避 DEX" },
    light:  { name: "輕擊 L",     short: "L",     label: "輕擊 L" },
    medium: { name: "中擊 / 衝刺", short: "M →",  label: "中擊 M →" },
    heavy:  { name: "蓄力重擊 H", short: "HEAVY", label: "重擊 HEAVY" },
    sp:     { name: "SP 必殺技",  short: "SP",    label: "SP 必殺" },
    relic:  { name: "聖物 / 援護", short: "RELIC", label: "聖物 RELIC" },
    pause:  { name: "暫停",       short: "PAUSE", label: "暫停" },
  };

  const DEFAULT_PREFS = {
    mode: "touch",          // "touch" | "buttons"
    swipeDist: 20,          // px (tuned for ultra-snappy direct screen swipes)
    heavyMs: 180,           // ms hold before Heavy Charge activates
    tapMs: 38,              // ms pulse sent to BlueStacks
    instantParry: false,    // false = 26ms Smart Parry (prevents accidental block frame before Dex on unblockables)
    haptics: true,
    sound: false,
  };

  const AVAILABLE_KEYS = [
    "a","b","c","d","e","f","g","h","i","j","k","l","m",
    "n","o","p","q","r","s","t","u","v","w","x","y","z",
    "1","2","3","4","5","6","7","8","9","0",
    "space","left","right","up","down","shift","tab","enter","escape"
  ];

  // State
  let prefs = loadPrefs();
  let keymap = {
    block: "a",
    dex: "s",
    light: "j",
    heavy: "k",
    medium: "l",
    sp: "space",
    relic: "r",
    pause: "p",
  };
  let ws = null;
  let reconnectTimer = null;
  let pingTimer = null;
  let wakeLock = null;
  let audioCtx = null;
  const comboHistory = [];

  // DOM References
  const statusChip = document.getElementById("status-chip");
  const statusText = document.getElementById("status-text");
  const pingValue = document.getElementById("ping-value");
  const comboTicker = document.getElementById("combo-ticker");

  const btnModeTouch = document.getElementById("btn-mode-touch");
  const btnModeButtons = document.getElementById("btn-mode-buttons");
  const viewTouch = document.getElementById("view-touch");
  const viewButtons = document.getElementById("view-buttons");

  const padLeft = document.getElementById("pad-left");
  const padRight = document.getElementById("pad-right");
  const fxLeft = document.getElementById("fx-left");
  const fxRight = document.getElementById("fx-right");
  const ringLeft = document.getElementById("ring-left");
  const ringRight = document.getElementById("ring-right");
  const labelLeft = document.getElementById("label-left");
  const labelRight = document.getElementById("label-right");

  const settingsModal = document.getElementById("settings-modal");
  const btnSettings = document.getElementById("btn-settings");
  const btnCloseModal = document.getElementById("btn-close-modal");
  const btnFullscreen = document.getElementById("btn-fullscreen");
  const portraitBanner = document.getElementById("portrait-banner");
  const dismissPortrait = document.getElementById("dismiss-portrait");

  // Preferences persistence
  function loadPrefs() {
    try {
      const raw = localStorage.getItem("mcoc_pad_prefs_v2");
      if (raw) return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
    } catch (_) {}
    return { ...DEFAULT_PREFS };
  }

  function savePrefs() {
    try {
      localStorage.setItem("mcoc_pad_prefs_v2", JSON.stringify(prefs));
    } catch (_) {}
  }

  // Tactile feedback (vibration + optional crisp audio tick)
  function triggerFeedback(kind) {
    if (prefs.haptics && typeof navigator.vibrate === "function") {
      if (kind === "heavy" || kind === "sp") navigator.vibrate(24);
      else if (kind === "dex" || kind === "medium") navigator.vibrate(14);
      else navigator.vibrate(8);
    }

    if (prefs.sound) {
      playClick(kind);
    }
  }

  function playClick(kind) {
    try {
      if (!audioCtx) {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return;
        audioCtx = new AudioContextClass();
      }
      if (audioCtx.state === "suspended") audioCtx.resume();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      const freqMap = {
        block: 260,
        dex: 520,
        light: 440,
        medium: 620,
        heavy: 190,
        sp: 780,
        relic: 680,
        pause: 320,
      };
      osc.type = "triangle";
      osc.frequency.value = freqMap[kind] || 400;
      gain.gain.setValueAtTime(0.06, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.035);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.038);
    } catch (_) {}
  }

  // Combo ticker HUD
  function pushCombo(action) {
    const meta = ACTION_META[action];
    if (!meta) return;
    comboHistory.push({ action, text: meta.short });
    if (comboHistory.length > 7) comboHistory.shift();

    comboTicker.innerHTML = "";
    for (const item of comboHistory) {
      const pill = document.createElement("span");
      pill.className = "combo-pill";
      pill.dataset.action = item.action;
      pill.textContent = item.text;
      comboTicker.appendChild(pill);
    }
  }

  // WebSocket Transport
  function setStatus(state, label) {
    statusChip.classList.remove("connected", "connecting");
    if (state) statusChip.classList.add(state);
    statusText.textContent = label;
  }

  function sendWS(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function sendActionDown(action) {
    sendWS({ t: "down", a: action });
    triggerFeedback(action);
    pushCombo(action);
  }

  function sendActionUp(action) {
    sendWS({ t: "up", a: action });
  }

  function sendActionTap(action) {
    sendWS({ t: "tap", a: action, ms: prefs.tapMs });
    triggerFeedback(action);
    pushCombo(action);
  }

  function connectWS() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try { ws.close(); } catch (_) {}
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws?role=controller`;
    setStatus("connecting", "連線中");

    try {
      ws = new WebSocket(url);
    } catch (_) {
      scheduleReconnect();
      return;
    }

    ws.addEventListener("open", () => {
      setStatus("connected", "已連線");
      startPingLoop();
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.t === "pong" && typeof msg.ts === "number") {
          const rtt = Math.max(1, Math.round(performance.now() - msg.ts));
          pingValue.textContent = `${rtt} ms`;
        } else if ((msg.t === "hello" || msg.t === "keymap_sync") && msg.keymap) {
          keymap = { ...keymap, ...msg.keymap };
          renderKeyBindings();
        }
      } catch (_) {}
    });

    ws.addEventListener("close", () => {
      setStatus("", "已斷線");
      pingValue.textContent = "-- ms";
      stopPingLoop();
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      try { ws.close(); } catch (_) {}
    });
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWS();
    }, 1400);
  }

  function startPingLoop() {
    stopPingLoop();
    const doPing = () => sendWS({ t: "ping", ts: performance.now() });
    doPing();
    pingTimer = setInterval(doPing, 2500);
  }

  function stopPingLoop() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  // Prevent iOS Safari scroll/back-swipe gesture latency on the combat deck
  const deckArea = document.querySelector(".deck-area");
  if (deckArea) {
    deckArea.addEventListener(
      "touchmove",
      (e) => {
        if (!settingsModal.classList.contains("open")) e.preventDefault();
      },
      { passive: false }
    );
  }

  // Safety: Release all held keys when tab hides or blurs
  function releaseAllSafely() {
    sendWS({ t: "release_all" });
    resetLeftZone();
    resetRightZone();
    document.querySelectorAll(".pressed").forEach((el) => el.classList.remove("pressed"));
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseAllSafely();
    else requestWakeLock();
  });
  window.addEventListener("blur", releaseAllSafely);

  // =========================================================================
  // VISUAL FEEDBACK HELPERS FOR TOUCH ZONES
  // =========================================================================
  const flashTimers = new WeakMap();

  function flashZone(zoneEl, labelEl, stateClass, text, durationMs = 190) {
    const prev = flashTimers.get(zoneEl);
    if (prev) clearTimeout(prev);

    zoneEl.classList.remove("state-block", "state-dex", "state-light", "state-medium", "state-heavy");
    if (stateClass) zoneEl.classList.add(stateClass);

    labelEl.textContent = text;
    labelEl.classList.add("visible");

    if (durationMs > 0) {
      const tid = setTimeout(() => {
        if (stateClass) zoneEl.classList.remove(stateClass);
        labelEl.classList.remove("visible");
      }, durationMs);
      flashTimers.set(zoneEl, tid);
    }
  }

  function clearZoneVisual(zoneEl, labelEl) {
    const prev = flashTimers.get(zoneEl);
    if (prev) clearTimeout(prev);
    zoneEl.classList.remove("state-block", "state-dex", "state-light", "state-medium", "state-heavy");
    labelEl.classList.remove("visible");
  }

  function spawnSwipeStreak(container, x1, y1, x2, y2, color) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.max(36, Math.hypot(dx, dy));
    const angle = Math.atan2(dy, dx) * (180 / Math.PI);

    const streak = document.createElement("div");
    streak.className = "swipe-streak";
    streak.style.left = `${x1}px`;
    streak.style.top = `${y1 - 3}px`;
    streak.style.width = `${dist}px`;
    streak.style.background = color;
    streak.style.transform = `rotate(${angle}deg)`;
    container.appendChild(streak);
    setTimeout(() => streak.remove(), 260);
  }

  function positionRing(ringEl, zoneEl, clientX, clientY, visible, charging = false) {
    if (!visible) {
      ringEl.classList.remove("active", "charging");
      return;
    }
    const rect = zoneEl.getBoundingClientRect();
    ringEl.style.left = `${clientX - rect.left}px`;
    ringEl.style.top = `${clientY - rect.top}px`;
    ringEl.classList.add("active");
    ringEl.classList.toggle("charging", charging);
  }

  // =========================================================================
  // LEFT TOUCH ZONE: BLOCK / PARRY (Hold) + DEX / DASH BACK (Swipe Left)
  // =========================================================================
  const leftTouch = {
    pointerId: null,
    startX: 0,
    startY: 0,
    startTime: 0,
    isBlocking: false,
    swiped: false,
    blockDelayTimer: null,
  };

  function resetLeftZone() {
    if (leftTouch.blockDelayTimer) {
      clearTimeout(leftTouch.blockDelayTimer);
      leftTouch.blockDelayTimer = null;
    }
    if (leftTouch.isBlocking) {
      sendActionUp("block");
      leftTouch.isBlocking = false;
    }
    leftTouch.pointerId = null;
    leftTouch.swiped = false;
    positionRing(ringLeft, padLeft, 0, 0, false);
    clearZoneVisual(padLeft, labelLeft);
  }

  padLeft.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    if (leftTouch.pointerId !== null) return;
    e.preventDefault();
    try { padLeft.setPointerCapture(e.pointerId); } catch (_) {}

    leftTouch.pointerId = e.pointerId;
    leftTouch.startX = e.clientX;
    leftTouch.startY = e.clientY;
    leftTouch.startTime = performance.now();
    leftTouch.swiped = false;
    leftTouch.isBlocking = false;

    positionRing(ringLeft, padLeft, e.clientX, e.clientY, true, false);

    if (prefs.instantParry) {
      // Literal 0ms Parry: immediately hold Block on touch
      leftTouch.isBlocking = true;
      sendActionDown("block");
      flashZone(padLeft, labelLeft, "state-block", ACTION_META.block.label, 0);
    } else {
      // 26ms Smart Parry (~1.5 frames): fast Dex flicks trigger cleanly with ZERO accidental block frame
      leftTouch.blockDelayTimer = setTimeout(() => {
        if (leftTouch.pointerId === e.pointerId && !leftTouch.swiped) {
          leftTouch.isBlocking = true;
          sendActionDown("block");
          flashZone(padLeft, labelLeft, "state-block", ACTION_META.block.label, 0);
        }
      }, 26);
    }
  });

  padLeft.addEventListener("pointermove", (e) => {
    if (e.pointerId !== leftTouch.pointerId) return;
    e.preventDefault();

    positionRing(ringLeft, padLeft, e.clientX, e.clientY, true, false);
    if (leftTouch.swiped) return;

    const dx = e.clientX - leftTouch.startX;
    const dy = e.clientY - leftTouch.startY;
    const elapsed = performance.now() - leftTouch.startTime;

    // Swipe Left -> Dexterity / Dash Back (0.55 ratio supports natural thumb-arc swipes)
    if (dx <= -prefs.swipeDist && Math.abs(dx) > Math.abs(dy) * 0.55 && elapsed <= 260) {
      leftTouch.swiped = true;
      if (leftTouch.blockDelayTimer) {
        clearTimeout(leftTouch.blockDelayTimer);
        leftTouch.blockDelayTimer = null;
      }

      const wasBlocking = leftTouch.isBlocking;
      if (wasBlocking) {
        sendActionUp("block");
        leftTouch.isBlocking = false;
      }

      const rect = padLeft.getBoundingClientRect();
      spawnSwipeStreak(
        fxLeft,
        leftTouch.startX - rect.left,
        leftTouch.startY - rect.top,
        e.clientX - rect.left,
        e.clientY - rect.top,
        "linear-gradient(90deg, rgba(45,212,191,0.2), #14b8a6)"
      );
      if (wasBlocking) {
        // Tiny 10ms separation so BlueStacks cleanly separates block release from left-swipe
        setTimeout(() => sendActionTap("dex"), 10);
      } else {
        sendActionTap("dex");
      }
      flashZone(padLeft, labelLeft, "state-dex", ACTION_META.dex.label, 220);
    }
  });

  function onLeftEnd(e) {
    if (e.pointerId !== leftTouch.pointerId) return;
    e.preventDefault();
    if (leftTouch.blockDelayTimer) {
      clearTimeout(leftTouch.blockDelayTimer);
      leftTouch.blockDelayTimer = null;
    }
    if (leftTouch.isBlocking) {
      sendActionUp("block");
      leftTouch.isBlocking = false;
      clearZoneVisual(padLeft, labelLeft);
    }
    leftTouch.pointerId = null;
    positionRing(ringLeft, padLeft, 0, 0, false);
  }

  padLeft.addEventListener("pointerup", onLeftEnd);
  padLeft.addEventListener("pointercancel", onLeftEnd);

  // =========================================================================
  // RIGHT TOUCH ZONE: TAP=LIGHT (L), SWIPE RIGHT=MEDIUM/DASH (M), HOLD=HEAVY (H)
  // =========================================================================
  const rightTouch = {
    pointerId: null,
    startX: 0,
    startY: 0,
    isHeavy: false,
    swiped: false,
    heavyTimer: null,
  };

  function resetRightZone() {
    if (rightTouch.heavyTimer) {
      clearTimeout(rightTouch.heavyTimer);
      rightTouch.heavyTimer = null;
    }
    if (rightTouch.isHeavy) {
      sendActionUp("heavy");
      rightTouch.isHeavy = false;
    }
    rightTouch.pointerId = null;
    rightTouch.swiped = false;
    positionRing(ringRight, padRight, 0, 0, false);
    clearZoneVisual(padRight, labelRight);
  }

  padRight.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    if (rightTouch.pointerId !== null) return;
    e.preventDefault();
    try { padRight.setPointerCapture(e.pointerId); } catch (_) {}

    rightTouch.pointerId = e.pointerId;
    rightTouch.startX = e.clientX;
    rightTouch.startY = e.clientY;
    rightTouch.swiped = false;
    rightTouch.isHeavy = false;

    positionRing(ringRight, padRight, e.clientX, e.clientY, true, false);

    rightTouch.heavyTimer = setTimeout(() => {
      if (rightTouch.pointerId === e.pointerId && !rightTouch.swiped) {
        rightTouch.isHeavy = true;
        sendActionDown("heavy");
        positionRing(ringRight, padRight, rightTouch.startX, rightTouch.startY, true, true);
        flashZone(padRight, labelRight, "state-heavy", ACTION_META.heavy.label, 0);
      }
    }, prefs.heavyMs);
  });

  padRight.addEventListener("pointermove", (e) => {
    if (e.pointerId !== rightTouch.pointerId) return;
    e.preventDefault();

    positionRing(ringRight, padRight, e.clientX, e.clientY, true, rightTouch.isHeavy);
    if (rightTouch.swiped || rightTouch.isHeavy) return;

    const dx = e.clientX - rightTouch.startX;
    const dy = e.clientY - rightTouch.startY;

    // Swipe Right -> Medium Attack / Dash Forward (0.55 ratio supports natural thumb-arc swipes)
    if (dx >= prefs.swipeDist && Math.abs(dx) > Math.abs(dy) * 0.55) {
      rightTouch.swiped = true;
      if (rightTouch.heavyTimer) {
        clearTimeout(rightTouch.heavyTimer);
        rightTouch.heavyTimer = null;
      }

      const rect = padRight.getBoundingClientRect();
      spawnSwipeStreak(
        fxRight,
        rightTouch.startX - rect.left,
        rightTouch.startY - rect.top,
        e.clientX - rect.left,
        e.clientY - rect.top,
        "linear-gradient(90deg, rgba(248,113,113,0.2), #ef4444)"
      );
      sendActionTap("medium");
      flashZone(padRight, labelRight, "state-medium", ACTION_META.medium.label, 220);
    }
  });

  function onRightEnd(e) {
    if (e.pointerId !== rightTouch.pointerId) return;
    e.preventDefault();

    if (rightTouch.heavyTimer) {
      clearTimeout(rightTouch.heavyTimer);
      rightTouch.heavyTimer = null;
    }

    if (rightTouch.isHeavy) {
      sendActionUp("heavy");
      rightTouch.isHeavy = false;
      clearZoneVisual(padRight, labelRight);
    } else if (!rightTouch.swiped) {
      // Quick tap without swiping -> Light Attack!
      sendActionTap("light");
      flashZone(padRight, labelRight, "state-light", ACTION_META.light.label, 170);
    }

    rightTouch.pointerId = null;
    positionRing(ringRight, padRight, 0, 0, false);
  }

  padRight.addEventListener("pointerup", onRightEnd);
  padRight.addEventListener("pointercancel", onRightEnd);

  // =========================================================================
  // DEDICATED BUTTONS (Floating Touch FABs + Arcade Mode Keycaps)
  // =========================================================================
  const activeButtonPointers = new Map();

  function bindActionButton(btn) {
    const action = btn.dataset.action;
    const mode = btn.dataset.mode || "tap";

    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { btn.setPointerCapture(e.pointerId); } catch (_) {}

      btn.classList.add("pressed");
      activeButtonPointers.set(e.pointerId, { btn, action, mode });

      if (mode === "hold") {
        sendActionDown(action);
      } else {
        sendActionTap(action);
      }
    });

    const onEnd = (e) => {
      const rec = activeButtonPointers.get(e.pointerId);
      if (!rec) return;
      e.preventDefault();
      e.stopPropagation();
      activeButtonPointers.delete(e.pointerId);
      rec.btn.classList.remove("pressed");
      if (rec.mode === "hold") {
        sendActionUp(rec.action);
      }
    };

    btn.addEventListener("pointerup", onEnd);
    btn.addEventListener("pointercancel", onEnd);
  }

  document.querySelectorAll("button[data-action]").forEach(bindActionButton);

  // =========================================================================
  // MODE SWITCHING, FULLSCREEN & WAKE LOCK
  // =========================================================================
  function applyMode(mode) {
    releaseAllSafely();
    prefs.mode = mode;
    savePrefs();

    const isTouch = mode === "touch";
    viewTouch.classList.toggle("active", isTouch);
    viewButtons.classList.toggle("active", !isTouch);
    btnModeTouch.classList.toggle("active", isTouch);
    btnModeTouch.setAttribute("aria-selected", String(isTouch));
    btnModeButtons.classList.toggle("active", !isTouch);
    btnModeButtons.setAttribute("aria-selected", String(!isTouch));
  }

  btnModeTouch.addEventListener("click", () => applyMode("touch"));
  btnModeButtons.addEventListener("click", () => applyMode("buttons"));

  async function requestWakeLock() {
    if ("wakeLock" in navigator) {
      try {
        wakeLock = await navigator.wakeLock.request("screen");
      } catch (_) {}
    }
  }

  btnFullscreen.addEventListener("click", async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
        if (screen.orientation && screen.orientation.lock) {
          screen.orientation.lock("landscape").catch(() => {});
        }
      } else {
        await document.exitFullscreen();
      }
    } catch (_) {}
    requestWakeLock();
  });

  if (dismissPortrait) {
    dismissPortrait.addEventListener("click", () => {
      portraitBanner.classList.add("dismissed");
    });
  }

  // =========================================================================
  // SETTINGS MODAL, KEYMAP EDITOR & BLUESTACKS GUIDE
  // =========================================================================
  const optSwipeDist = document.getElementById("opt-swipe-dist");
  const valSwipeDist = document.getElementById("val-swipe-dist");
  const optHeavyMs = document.getElementById("opt-heavy-ms");
  const valHeavyMs = document.getElementById("val-heavy-ms");
  const optTapMs = document.getElementById("opt-tap-ms");
  const valTapMs = document.getElementById("val-tap-ms");
  const optInstantParry = document.getElementById("opt-instant-parry");
  const optHaptics = document.getElementById("opt-haptics");
  const optSound = document.getElementById("opt-sound");
  const keymapGrid = document.getElementById("keymap-grid");
  const btnResetKeymap = document.getElementById("btn-reset-keymap");

  function syncSettingsUI() {
    optSwipeDist.value = String(prefs.swipeDist);
    valSwipeDist.textContent = `${prefs.swipeDist} px`;
    optHeavyMs.value = String(prefs.heavyMs);
    valHeavyMs.textContent = `${prefs.heavyMs} ms`;
    optTapMs.value = String(prefs.tapMs);
    valTapMs.textContent = `${prefs.tapMs} ms`;
    optInstantParry.setAttribute("aria-checked", String(prefs.instantParry));
    optHaptics.setAttribute("aria-checked", String(prefs.haptics));
    optSound.setAttribute("aria-checked", String(prefs.sound));
  }

  optSwipeDist.addEventListener("input", () => {
    prefs.swipeDist = Number(optSwipeDist.value);
    valSwipeDist.textContent = `${prefs.swipeDist} px`;
    savePrefs();
  });

  optHeavyMs.addEventListener("input", () => {
    prefs.heavyMs = Number(optHeavyMs.value);
    valHeavyMs.textContent = `${prefs.heavyMs} ms`;
    savePrefs();
  });

  optTapMs.addEventListener("input", () => {
    prefs.tapMs = Number(optTapMs.value);
    valTapMs.textContent = `${prefs.tapMs} ms`;
    savePrefs();
  });

  function wireToggle(el, key) {
    el.addEventListener("click", () => {
      prefs[key] = !prefs[key];
      el.setAttribute("aria-checked", String(prefs[key]));
      savePrefs();
      if (key === "sound" && prefs.sound) playClick("sp");
    });
  }

  wireToggle(optInstantParry, "instantParry");
  wireToggle(optHaptics, "haptics");
  wireToggle(optSound, "sound");

  function renderKeyBindings() {
    document.querySelectorAll("[data-bind]").forEach((el) => {
      const action = el.dataset.bind;
      if (keymap[action]) {
        el.textContent = keymap[action].toUpperCase();
      }
    });

    keymapGrid.innerHTML = "";
    Object.entries(ACTION_META).forEach(([action, meta]) => {
      const row = document.createElement("div");
      row.className = "keymap-item";

      const label = document.createElement("span");
      label.className = "setting-label";
      label.textContent = meta.name;

      const select = document.createElement("select");
      select.className = "keymap-select";
      select.setAttribute("aria-label", `${meta.name} 按鍵`);

      AVAILABLE_KEYS.forEach((k) => {
        const opt = document.createElement("option");
        opt.value = k;
        opt.textContent = k.toUpperCase();
        if (keymap[action] === k) opt.selected = true;
        select.appendChild(opt);
      });

      select.addEventListener("change", () => {
        keymap[action] = select.value;
        renderKeyBindings();
        sendWS({ t: "keymap", map: { [action]: select.value } });
      });

      row.appendChild(label);
      row.appendChild(select);
      keymapGrid.appendChild(row);
    });
  }

  btnResetKeymap.addEventListener("click", () => {
    sendWS({ t: "reset_keymap" });
  });

  // Modal open/close & tabs
  btnSettings.addEventListener("click", () => {
    releaseAllSafely();
    syncSettingsUI();
    renderKeyBindings();
    settingsModal.classList.add("open");
  });

  btnCloseModal.addEventListener("click", () => {
    settingsModal.classList.remove("open");
  });

  settingsModal.addEventListener("click", (e) => {
    if (e.target === settingsModal) settingsModal.classList.remove("open");
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((panel) => {
        panel.classList.toggle("active", panel.id === `tab-${tab}`);
      });
    });
  });

  // Boot
  applyMode(prefs.mode);
  syncSettingsUI();
  renderKeyBindings();
  connectWS();
  requestWakeLock();
})();
