(() => {
  "use strict";

  const ACTION_META = {
    block:  { name: "格擋 / 招架", short: "PARRY", label: "格擋中 BLOCK" },
    dex:    { name: "後撤閃避",   short: "DEX ←", label: "← 閃避 DEX" },
    light:  { name: "輕擊 L",     short: "L",     label: "輕擊 L" },
    medium: { name: "中擊 / 衝刺", short: "M →",  label: "中擊 M →" },
    heavy:  { name: "蓄力重擊 H", short: "HEAVY", label: "蓄力重擊 HEAVY" },
    sp:     { name: "SP 必殺技",  short: "SP",    label: "SP 必殺" },
    relic:  { name: "聖物 / 援護", short: "RELIC", label: "聖物 RELIC" },
    pause:  { name: "暫停",       short: "PAUSE", label: "暫停" },
  };

  const DEFAULT_PREFS = {
    mode: "touch",          // "touch" | "buttons"
    swipeDist: 24,          // px (snappy swipe while forgiving thumb wobble on Hold)
    heavyMs: 160,           // ms hold before Heavy Charge activates
    tapMs: 38,              // ms pulse sent to BlueStacks
    instantParry: true,     // 0ms Block on left touchstart for razor-sharp Parry timing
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
  let keepaliveTimer = null;
  let wakeLock = null;
  let audioCtx = null;
  let lastTouchActivityAt = 0;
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
      const raw = localStorage.getItem("mcoc_pad_prefs_v4");
      if (raw) return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
    } catch (_) {}
    return { ...DEFAULT_PREFS };
  }

  function savePrefs() {
    try {
      localStorage.setItem("mcoc_pad_prefs_v4", JSON.stringify(prefs));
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
    requestAnimationFrame(() => {
      triggerFeedback(action);
      pushCombo(action);
    });
  }

  function sendActionUp(action) {
    sendWS({ t: "up", a: action });
  }

  function sendActionTap(action) {
    sendWS({ t: "tap", a: action, ms: prefs.tapMs });
    requestAnimationFrame(() => {
      triggerFeedback(action);
      pushCombo(action);
    });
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
      if (event.data === '{"t":"k"}') return;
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
    pingTimer = setInterval(doPing, 1200);
    // Keep iOS/Android Wi-Fi radio permanently in Active mode (prevents 20-40ms Power-Save wake-up jitter before Parry!)
    keepaliveTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN && !document.hidden) {
        ws.send('{"t":"k"}');
      }
    }, 80);
  }

  function stopPingLoop() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  // =========================================================================
  // iOS SAFARI ZOOM, PINCH & LONG-PRESS CALLOUT LOCK (BULLETPROOF)
  // =========================================================================
  ["gesturestart", "gesturechange", "gestureend"].forEach((evt) => {
    document.addEventListener(evt, (e) => e.preventDefault(), { passive: false });
  });
  document.addEventListener("dblclick", (e) => e.preventDefault(), { passive: false });
  document.addEventListener("contextmenu", (e) => e.preventDefault());

  // Unconditionally block native browser touch gestures across the entire combat deck
  // (including gaps, padding, and borders between zones/buttons)
  const deckArea = document.querySelector(".deck-area");
  if (deckArea) {
    ["touchstart", "touchmove", "touchend", "touchcancel"].forEach((evt) => {
      deckArea.addEventListener(
        evt,
        (e) => {
          if (!settingsModal.classList.contains("open")) {
            e.preventDefault();
          }
        },
        { passive: false }
      );
    });
  }

  // Block multi-finger pinch zoom & rapid double-tap zoom anywhere outside modal
  let lastDocTouchEnd = 0;
  document.addEventListener(
    "touchstart",
    (e) => {
      if (!settingsModal.classList.contains("open") && e.touches.length > 1) {
        e.preventDefault();
      }
    },
    { passive: false }
  );

  document.addEventListener(
    "touchend",
    (e) => {
      if (settingsModal.classList.contains("open")) return;
      const now = performance.now();
      if (now - lastDocTouchEnd <= 450 && !e.target.closest(".top-bar button")) {
        e.preventDefault();
      }
      lastDocTouchEnd = now;
    },
    { passive: false }
  );

  document.addEventListener(
    "touchmove",
    (e) => {
      if (!settingsModal.classList.contains("open")) {
        e.preventDefault();
      }
    },
    { passive: false }
  );

  // Safety: Release all held keys when tab hides or blurs
  function releaseAllSafely() {
    sendWS({ t: "release_all" });
    resetLeftZone();
    resetRightZone();
    blockButtonHeld = false;
    activeButtonTouches.clear();
    activeMouseButton = null;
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

  function findTouchById(touchList, id) {
    for (let i = 0; i < touchList.length; i++) {
      if (touchList[i].identifier === id) return touchList[i];
    }
    return null;
  }

  // =========================================================================
  // LEFT TOUCH ZONE: BLOCK / PARRY (Hold) + DEX / DASH BACK (Swipe Left)
  // Uses native TouchEvents on mobile (zero iOS zoom/cancel) + Mouse fallback
  // =========================================================================
  const leftTouch = {
    id: null,
    startX: 0,
    startY: 0,
    trail: [],
    isBlocking: false,
    blockStartedAt: 0,
    minReleaseTimer: null,
    swiped: false,
    blockDelayTimer: null,
  };

  function resetLeftZone() {
    if (leftTouch.blockDelayTimer) {
      clearTimeout(leftTouch.blockDelayTimer);
      leftTouch.blockDelayTimer = null;
    }
    if (leftTouch.minReleaseTimer) {
      clearTimeout(leftTouch.minReleaseTimer);
      leftTouch.minReleaseTimer = null;
    }
    if (leftTouch.isBlocking) {
      sendActionUp("block");
      leftTouch.isBlocking = false;
    }
    leftTouch.id = null;
    leftTouch.trail = [];
    leftTouch.swiped = false;
    positionRing(ringLeft, padLeft, 0, 0, false);
    clearZoneVisual(padLeft, labelLeft);
  }

  function startLeftInput(id, clientX, clientY) {
    if (leftTouch.id !== null) return;
    const now = performance.now();
    if (leftTouch.minReleaseTimer) {
      clearTimeout(leftTouch.minReleaseTimer);
      leftTouch.minReleaseTimer = null;
    }

    leftTouch.id = id;
    leftTouch.startX = clientX;
    leftTouch.startY = clientY;
    leftTouch.trail = [{ x: clientX, y: clientY, t: now }];
    leftTouch.swiped = false;
    leftTouch.isBlocking = false;

    if (prefs.instantParry) {
      // CRITICAL PATH: Send Block packet FIRST before any DOM layout/reflow (0ms Parry!)
      leftTouch.isBlocking = true;
      leftTouch.blockStartedAt = now;
      sendActionDown("block");
      positionRing(ringLeft, padLeft, clientX, clientY, true, false);
      flashZone(padLeft, labelLeft, "state-block", ACTION_META.block.label, 0);
    } else {
      positionRing(ringLeft, padLeft, clientX, clientY, true, false);
      leftTouch.blockDelayTimer = setTimeout(() => {
        if (leftTouch.id === id && !leftTouch.swiped) {
          leftTouch.isBlocking = true;
          leftTouch.blockStartedAt = performance.now();
          sendActionDown("block");
          flashZone(padLeft, labelLeft, "state-block", ACTION_META.block.label, 0);
        }
      }, 26);
    }
  }

  function moveLeftInput(id, clientX, clientY) {
    if (id !== leftTouch.id) return;
    positionRing(ringLeft, padLeft, clientX, clientY, true, false);
    if (leftTouch.swiped) return;

    const now = performance.now();
    // Keep a rolling 180ms window (always retaining at least 1 resting anchor point)
    // so slow thumb drift while blocking never false-triggers, while any sudden left flick
    // after holding Block for ANY duration triggers Dex immediately!
    while (leftTouch.trail.length > 1 && now - leftTouch.trail[0].t > 180) {
      leftTouch.trail.shift();
    }
    const ref = leftTouch.trail[0] || { x: leftTouch.startX, y: leftTouch.startY };
    leftTouch.trail.push({ x: clientX, y: clientY, t: now });

    const dx = clientX - ref.x;
    const dy = clientY - ref.y;

    // Horizontal swipe on Left Zone (works both from rest AND directly out of Hold Block!)
    if (Math.abs(dx) >= prefs.swipeDist && Math.abs(dx) > Math.abs(dy) * 0.55) {
      const isLeftSwipe = dx < 0;
      const action = isLeftSwipe ? "dex" : "medium";
      const stateClass = isLeftSwipe ? "state-dex" : "state-medium";
      const streakColor = isLeftSwipe
        ? "linear-gradient(90deg, rgba(45,212,191,0.2), #14b8a6)"
        : "linear-gradient(90deg, rgba(248,113,113,0.2), #ef4444)";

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
        ref.x - rect.left,
        ref.y - rect.top,
        clientX - rect.left,
        clientY - rect.top,
        streakColor
      );
      if (wasBlocking) {
        // 15ms (~1 frame at 60fps) gap so BlueStacks cleanly finishes releasing Block before executing Swipe
        setTimeout(() => sendActionTap(action), 15);
      } else {
        sendActionTap(action);
      }
      flashZone(padLeft, labelLeft, stateClass, ACTION_META[action].label, 220);
    }
  }

  function endLeftInput(id) {
    if (id !== leftTouch.id) return;
    if (leftTouch.blockDelayTimer) {
      clearTimeout(leftTouch.blockDelayTimer);
      leftTouch.blockDelayTimer = null;
    }
    if (leftTouch.isBlocking) {
      const heldFor = performance.now() - leftTouch.blockStartedAt;
      const minParryHoldMs = 65;
      if (heldFor < minParryHoldMs) {
        // Ensure ultra-brief Parry taps stay held long enough for BlueStacks to register cleanly
        const remaining = Math.ceil(minParryHoldMs - heldFor);
        leftTouch.minReleaseTimer = setTimeout(() => {
          leftTouch.minReleaseTimer = null;
          if (leftTouch.id === null && leftTouch.isBlocking) {
            sendActionUp("block");
            leftTouch.isBlocking = false;
            clearZoneVisual(padLeft, labelLeft);
          }
        }, remaining);
      } else {
        sendActionUp("block");
        leftTouch.isBlocking = false;
        clearZoneVisual(padLeft, labelLeft);
      }
    } else if (!leftTouch.swiped) {
      // Quick tap on Left side (<26ms when Smart Parry is active) still fires a clean Parry tap
      sendActionTap("block");
      flashZone(padLeft, labelLeft, "state-block", ACTION_META.block.label, 140);
    }
    leftTouch.id = null;
    positionRing(ringLeft, padLeft, 0, 0, false);
  }

  padLeft.addEventListener(
    "touchstart",
    (e) => {
      if (e.target.closest("button")) return;
      e.preventDefault();
      lastTouchActivityAt = performance.now();
      const t = e.changedTouches[0];
      if (t) startLeftInput(t.identifier, t.clientX, t.clientY);
    },
    { passive: false }
  );

  padLeft.addEventListener(
    "touchmove",
    (e) => {
      if (leftTouch.id === null) return;
      e.preventDefault();
      const t = findTouchById(e.changedTouches, leftTouch.id);
      if (t) moveLeftInput(t.identifier, t.clientX, t.clientY);
    },
    { passive: false }
  );

  const onLeftTouchEnd = (e) => {
    if (leftTouch.id === null) return;
    const t = findTouchById(e.changedTouches, leftTouch.id);
    if (t) {
      e.preventDefault();
      endLeftInput(t.identifier);
    }
  };
  padLeft.addEventListener("touchend", onLeftTouchEnd, { passive: false });
  padLeft.addEventListener("touchcancel", onLeftTouchEnd, { passive: false });

  // Mouse fallback for desktop browser testing
  padLeft.addEventListener("mousedown", (e) => {
    if (e.target.closest("button") || performance.now() - lastTouchActivityAt < 800) return;
    e.preventDefault();
    startLeftInput("mouse", e.clientX, e.clientY);
  });
  window.addEventListener("mousemove", (e) => {
    if (leftTouch.id === "mouse") moveLeftInput("mouse", e.clientX, e.clientY);
  });
  window.addEventListener("mouseup", () => {
    if (leftTouch.id === "mouse") endLeftInput("mouse");
  });

  // =========================================================================
  // RIGHT TOUCH ZONE: TAP=LIGHT (L), SWIPE RIGHT=MEDIUM/DASH (M), HOLD=HEAVY (H)
  // =========================================================================
  const rightTouch = {
    id: null,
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
    rightTouch.id = null;
    rightTouch.swiped = false;
    positionRing(ringRight, padRight, 0, 0, false);
    clearZoneVisual(padRight, labelRight);
  }

  function startRightInput(id, clientX, clientY) {
    if (rightTouch.id !== null) return;
    rightTouch.id = id;
    rightTouch.startX = clientX;
    rightTouch.startY = clientY;
    rightTouch.swiped = false;
    rightTouch.isHeavy = false;

    positionRing(ringRight, padRight, clientX, clientY, true, false);

    rightTouch.heavyTimer = setTimeout(() => {
      if (rightTouch.id === id && !rightTouch.swiped) {
        rightTouch.isHeavy = true;
        sendActionDown("heavy");
        positionRing(ringRight, padRight, rightTouch.startX, rightTouch.startY, true, true);
        flashZone(padRight, labelRight, "state-heavy", ACTION_META.heavy.label, 0);
      }
    }, prefs.heavyMs);
  }

  function moveRightInput(id, clientX, clientY) {
    if (id !== rightTouch.id) return;
    positionRing(ringRight, padRight, clientX, clientY, true, rightTouch.isHeavy);
    if (rightTouch.swiped || rightTouch.isHeavy) return;

    const dx = clientX - rightTouch.startX;
    const dy = clientY - rightTouch.startY;

    // Horizontal swipe on Right Zone: Swipe Right -> Medium/Dash, Swipe Left -> Dex/Dash Back
    if (Math.abs(dx) >= prefs.swipeDist && Math.abs(dx) > Math.abs(dy) * 0.55) {
      const isLeftSwipe = dx < 0;
      const action = isLeftSwipe ? "dex" : "medium";
      const stateClass = isLeftSwipe ? "state-dex" : "state-medium";
      const streakColor = isLeftSwipe
        ? "linear-gradient(90deg, rgba(45,212,191,0.2), #14b8a6)"
        : "linear-gradient(90deg, rgba(248,113,113,0.2), #ef4444)";

      rightTouch.swiped = true;
      if (rightTouch.heavyTimer) {
        clearTimeout(rightTouch.heavyTimer);
        rightTouch.heavyTimer = null;
      }

      // If Left thumb is currently holding Block, cleanly release Block before firing Swipe
      let releasedBlock = false;
      if (leftTouch.isBlocking) {
        sendActionUp("block");
        leftTouch.isBlocking = false;
        clearZoneVisual(padLeft, labelLeft);
        releasedBlock = true;
      } else if (leftTouch.blockDelayTimer) {
        clearTimeout(leftTouch.blockDelayTimer);
        leftTouch.blockDelayTimer = null;
      }

      const rect = padRight.getBoundingClientRect();
      spawnSwipeStreak(
        fxRight,
        rightTouch.startX - rect.left,
        rightTouch.startY - rect.top,
        clientX - rect.left,
        clientY - rect.top,
        streakColor
      );
      if (releasedBlock) {
        setTimeout(() => sendActionTap(action), 15);
      } else {
        sendActionTap(action);
      }
      flashZone(padRight, labelRight, stateClass, ACTION_META[action].label, 220);
    }
  }

  function endRightInput(id) {
    if (id !== rightTouch.id) return;
    if (rightTouch.heavyTimer) {
      clearTimeout(rightTouch.heavyTimer);
      rightTouch.heavyTimer = null;
    }

    if (rightTouch.isHeavy) {
      sendActionUp("heavy");
      rightTouch.isHeavy = false;
      clearZoneVisual(padRight, labelRight);
    } else if (!rightTouch.swiped) {
      sendActionTap("light");
      flashZone(padRight, labelRight, "state-light", ACTION_META.light.label, 170);
    }

    rightTouch.id = null;
    positionRing(ringRight, padRight, 0, 0, false);
  }

  padRight.addEventListener(
    "touchstart",
    (e) => {
      if (e.target.closest("button")) return;
      e.preventDefault();
      lastTouchActivityAt = performance.now();
      const t = e.changedTouches[0];
      if (t) startRightInput(t.identifier, t.clientX, t.clientY);
    },
    { passive: false }
  );

  padRight.addEventListener(
    "touchmove",
    (e) => {
      if (rightTouch.id === null) return;
      e.preventDefault();
      const t = findTouchById(e.changedTouches, rightTouch.id);
      if (t) moveRightInput(t.identifier, t.clientX, t.clientY);
    },
    { passive: false }
  );

  const onRightTouchEnd = (e) => {
    if (rightTouch.id === null) return;
    const t = findTouchById(e.changedTouches, rightTouch.id);
    if (t) {
      e.preventDefault();
      endRightInput(t.identifier);
    }
  };
  padRight.addEventListener("touchend", onRightTouchEnd, { passive: false });
  padRight.addEventListener("touchcancel", onRightTouchEnd, { passive: false });

  // Mouse fallback for desktop browser testing
  padRight.addEventListener("mousedown", (e) => {
    if (e.target.closest("button") || performance.now() - lastTouchActivityAt < 800) return;
    e.preventDefault();
    startRightInput("mouse", e.clientX, e.clientY);
  });
  window.addEventListener("mousemove", (e) => {
    if (rightTouch.id === "mouse") moveRightInput("mouse", e.clientX, e.clientY);
  });
  window.addEventListener("mouseup", () => {
    if (rightTouch.id === "mouse") endRightInput("mouse");
  });

  // =========================================================================
  // DEDICATED BUTTONS (Floating Touch FABs + Arcade Mode Keycaps)
  // =========================================================================
  const activeButtonTouches = new Map();
  let activeMouseButton = null;

  let blockButtonHeld = false;

  function pressActionButton(btn, action, mode) {
    btn.classList.add("pressed");
    if (action === "block" && mode === "hold") {
      blockButtonHeld = true;
      sendActionDown(action);
      return;
    }
    if (action === "dex" && blockButtonHeld) {
      // Allow pressing Dex directly while holding Block button in Arcade Mode
      sendActionUp("block");
      blockButtonHeld = false;
      setTimeout(() => sendActionTap("dex"), 15);
      return;
    }
    if (mode === "hold") {
      sendActionDown(action);
    } else {
      sendActionTap(action);
    }
  }

  function releaseActionButton(btn, action, mode) {
    btn.classList.remove("pressed");
    if (action === "block" && mode === "hold") {
      if (blockButtonHeld) {
        blockButtonHeld = false;
        sendActionUp(action);
      }
      return;
    }
    if (mode === "hold") {
      sendActionUp(action);
    }
  }

  function bindActionButton(btn) {
    const action = btn.dataset.action;
    const mode = btn.dataset.mode || "tap";

    btn.addEventListener(
      "touchstart",
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        lastTouchActivityAt = performance.now();
        for (let i = 0; i < e.changedTouches.length; i++) {
          const t = e.changedTouches[i];
          activeButtonTouches.set(t.identifier, { btn, action, mode });
        }
        pressActionButton(btn, action, mode);
      },
      { passive: false }
    );

    const onBtnTouchEnd = (e) => {
      e.preventDefault();
      e.stopPropagation();
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        const rec = activeButtonTouches.get(t.identifier);
        if (rec) {
          activeButtonTouches.delete(t.identifier);
          releaseActionButton(rec.btn, rec.action, rec.mode);
        }
      }
    };
    btn.addEventListener("touchend", onBtnTouchEnd, { passive: false });
    btn.addEventListener("touchcancel", onBtnTouchEnd, { passive: false });

    // Mouse fallback for desktop browser testing
    btn.addEventListener("mousedown", (e) => {
      if (performance.now() - lastTouchActivityAt < 800) return;
      e.preventDefault();
      e.stopPropagation();
      activeMouseButton = { btn, action, mode };
      pressActionButton(btn, action, mode);
    });
  }

  window.addEventListener("mouseup", () => {
    if (!activeMouseButton) return;
    const rec = activeMouseButton;
    activeMouseButton = null;
    releaseActionButton(rec.btn, rec.action, rec.mode);
  });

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
