/**
 * TikTok Native – enhancer
 *
 * Runs as an initialization script before every TikTok page in the webview.
 * - captures the page's signed item_list responses (video URLs, ads, captions)
 * - own HUD (shadow DOM) with DoomScroll, speed, download, settings
 * - clean UI, login/cookie banner handling, hotkeys
 * - bridge to Rust via window.__TAURI_INTERNALS__.invoke
 */
(() => {
  "use strict";

  if (window.__TTN || window.top !== window) return;
  if (!/(^|\.)tiktok\.com$/.test(location.hostname)) return;

  /* ------------------------------------------------------------------ *
   * Constants
   * ------------------------------------------------------------------ */

  const STORE_KEY = "ttn.settings.v1";
  const VERSION = "1.0.2";

  const DEFAULTS = {
    doomscroll: true,
    watchSeconds: 12,
    skipAds: true,
    loop: false,
    speed: 1.0,
    cleanUi: false,
    layout: 2,
    skipLoginWall: true,
    declineCookies: true,
    hud: true,
    debug: false,
  };

  const SEL = {
    card: '[data-e2e="recommend-list-item-container"]',
    cardId: "[data-player-item-id]",
    next: '[data-e2e="feed-navigation-next"]',
    prev: '[data-e2e="feed-navigation-prev"]',
    loginModal: '[data-e2e="login-modal"]',
    adTag: '[data-e2e="ad-tag"]',
    desc: '[data-e2e="video-desc"]',
    author: '[data-e2e="video-author-avatar"]',
    share: '[data-e2e="share-icon"]',
    repost: '[data-e2e="share-repost"]',
  };

  const API_PATTERN = /\/api\/.*(item_list|item_detail|item\/detail)/i;
  /** TikTok calls reposts "upvotes" in its API. */
  const REPOST_PATTERN = /\/upvote\/(publish|delete)/i;
  const SPEED_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

  /** Own navigation: replaces TikTok's sidebar in clean UI. */
  const NAV = [
    { path: "/foryou", label: "For You", icon: "home", match: /^\/(foryou)?$/ },
    { path: "/friends", label: "Friends", icon: "users", match: /^\/friends/ },
    { path: "/messages", label: "Chat", icon: "chat", match: /^\/(messages|chat)/ },
  ];

  /** Clean UI only applies to feed views; chat/search/profile keep their layout. */
  const FEED_ROUTE = /^\/(foryou|following|friends)?$/;
  /** Below this width (mini player) there is no room for the sidebar. */
  const COMPACT_WIDTH = 700;

  /** Opening comments changes the URL to /@user/video/<id> while the feed stays mounted. */
  function isFeedView() {
    if (FEED_ROUTE.test(location.pathname)) return true;
    return /^\/@[^/]+\/(video|photo)\//.test(location.pathname) && Boolean(document.querySelector("#column-list-container"));
  }

  function isCleanActive() {
    return (settings.cleanUi || window.innerWidth < COMPACT_WIDTH) && isFeedView();
  }

  /* ------------------------------------------------------------------ *
   * Settings (localStorage, survives restarts via the webview profile)
   * ------------------------------------------------------------------ */

  const settings = loadSettings();

  function loadSettings() {
    try {
      const stored = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      const merged = { ...DEFAULTS, ...(stored && typeof stored === "object" ? stored : {}) };
      // Layout 2 keeps TikTok's sidebar by default; reset the old clean-UI default once.
      if (stored?.layout !== DEFAULTS.layout) {
        merged.cleanUi = DEFAULTS.cleanUi;
        merged.layout = DEFAULTS.layout;
      }
      // --debug-log sets window.__TTN_DEBUG and takes precedence over the stored setting.
      if (window.__TTN_DEBUG) merged.debug = true;
      merged.watchSeconds = clamp(Number(merged.watchSeconds) || DEFAULTS.watchSeconds, 2, 120);
      merged.speed = clamp(Number(merged.speed) || 1, 0.25, 4);
      return merged;
    } catch {
      return { ...DEFAULTS };
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(settings));
    } catch {
      /* storage full or blocked – features keep working anyway */
    }
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  /* ------------------------------------------------------------------ *
   * Bridge to Rust
   * ------------------------------------------------------------------ */

  const tauri = window.__TAURI_INTERNALS__;

  function invoke(command, args) {
    if (!tauri || typeof tauri.invoke !== "function") return Promise.reject(new Error("no app bridge"));
    return tauri.invoke(command, args);
  }

  const logBuffer = [];
  let logTimer = 0;

  /** Writes a line to the app log (throttled). */
  function log(...parts) {
    const clock = new Date().toISOString().slice(11, 19);
    const line = `[${clock}] ${parts.join(" ")}`;
    logBuffer.push(line);
    if (logBuffer.length > 40) logBuffer.shift();
    if (logTimer) return;
    logTimer = window.setTimeout(() => {
      logTimer = 0;
      invoke("ttn_log", { lines: logBuffer.splice(0) }).catch(() => {});
    }, 1500);
  }

  window.addEventListener("error", (event) => {
    log("error", event.message || "unknown", `${event.filename || ""}:${event.lineno || 0}`);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const text = String(event.reason);
    // Aborted requests (navigation, card switch) are normal, not an error.
    if (!settings.debug || text.includes("AbortError")) return;
    log("rejection", text.slice(0, 200));
  });

  /* ------------------------------------------------------------------ *
   * Item store: tap into the signed API responses
   * ------------------------------------------------------------------ */

  /** @type {Map<string, object>} */
  const items = new Map();
  /** Order in which the feed delivered its items. */
  const feedOrder = [];

  function ingestJson(text) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    const list = payload?.itemList || payload?.item_list || payload?.data || [];
    if (Array.isArray(list)) {
      for (const raw of list) ingestItem(raw);
    }
    const single = payload?.itemInfo?.itemStruct || payload?.itemStruct;
    if (single) ingestItem(single);
    renderHud();
  }

  /**
   * The logged-in feed renders its first cards from the SSR state
   * (#__UNIVERSAL_DATA_FOR_REHYDRATION__ → __DEFAULT_SCOPE__["webapp.updated-items"]).
   * Without this step exactly those items are missing (no download, no ad flag).
   */
  function ingestSsrState() {
    const script = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
    if (!script) return 0;
    let scope;
    try {
      scope = JSON.parse(script.textContent || "")["__DEFAULT_SCOPE__"];
    } catch {
      return 0;
    }
    if (!scope) return 0;
    let count = 0;
    for (const value of Object.values(scope)) {
      if (!Array.isArray(value)) continue;
      for (const entry of value) {
        if (!entry || typeof entry !== "object" || !entry.id || !entry.video) continue;
        ingestItem(entry);
        count += 1;
      }
    }
    if (count > 0) log("ssr items", count);
    return count;
  }

  function ingestItem(raw) {
    const item = parseItem(raw);
    if (!item) return;
    if (!items.has(item.id)) feedOrder.push(item.id);
    items.set(item.id, item);
  }

  function parseItem(raw) {
    try {
      const it = raw?.itemStruct || raw;
      if (!it || !it.id) return null;
      const video = it.video || {};
      const candidates = (Array.isArray(video.bitrateInfo) ? video.bitrateInfo : [])
        .map((entry) => ({
          url: entry?.PlayAddr?.UrlList?.[0] || "",
          height: Number(entry?.PlayAddr?.Height) || 0,
          gear: String(entry?.GearName || ""),
        }))
        .filter((entry) => entry.url.startsWith("https://"))
        .sort((a, b) => qualityScore(b) - qualityScore(a));

      const playAddr = typeof video.playAddr === "string" && video.playAddr.startsWith("https://") ? video.playAddr : "";
      const url = candidates[0]?.url || playAddr;
      if (!url) return null;

      return {
        id: String(it.id),
        desc: String(it.desc || "").slice(0, 300),
        author: String(it.author?.uniqueId || ""),
        nick: String(it.author?.nickname || ""),
        isAd: Boolean(it.isAd || it.adInfo),
        duration: Number(video.duration) || 0,
        url,
        music: String(it.music?.title || ""),
        likes: Number(it.stats?.diggCount) || 0,
      };
    } catch {
      return null;
    }
  }

    /** Prefers 1080p portrait, then the highest resolution ≤ 1920. */
  function qualityScore(candidate) {
    const h = candidate.height;
    if (h >= 1600 && h <= 1920) return 10000 + h;
    if (h > 1920) return 5000 + h;
    return h;
  }

  function installNetworkHook() {
    const nativeFetch = window.fetch;
    if (typeof nativeFetch === "function") {
      window.fetch = function ttnFetch(...args) {
        const pending = nativeFetch.apply(this, args);
        try {
          const input = args[0];
          const url = typeof input === "string" ? input : input?.url || "";
          if (REPOST_PATTERN.test(url)) {
            pending
              .then(async (response) => reportRepost(response.ok, await response.clone().text()))
              .catch(() => reportRepost(false, ""));
          }
          if (API_PATTERN.test(url)) {
            pending
              .then((response) => response.clone().text().then(ingestJson))
              .catch(() => {
                /* AbortError on fast navigation – harmless */
              });
          }
        } catch {
          /* never break the page's own fetch */
        }
        return pending;
      };
    }

    const nativeOpen = XMLHttpRequest.prototype.open;
    const nativeSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function ttnOpen(method, url, ...rest) {
      this.__ttnUrl = String(url || "");
      return nativeOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function ttnSend(...args) {
      if (REPOST_PATTERN.test(this.__ttnUrl || "")) {
        this.addEventListener("loadend", () => {
          const text = ["", "text"].includes(this.responseType) ? this.responseText : JSON.stringify(this.response);
          reportRepost(this.status >= 200 && this.status < 300, text);
        });
      }
      if (API_PATTERN.test(this.__ttnUrl || "")) {
        this.addEventListener("load", () => {
          try {
            if (typeof this.responseText === "string") ingestJson(this.responseText);
          } catch {
            /* responseType != text */
          }
        });
      }
      return nativeSend.apply(this, args);
    };
  }

  /* ------------------------------------------------------------------ *
   * DOM helpers
   * ------------------------------------------------------------------ */

  function visibleCard() {
    const cards = document.querySelectorAll(SEL.card);
    const mid = window.innerHeight / 2;
    let fallback = null;
    let fallbackDist = Infinity;
    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      if (rect.height < 10) continue;
      if (rect.top <= mid && rect.bottom >= mid) return card;
      const dist = Math.min(Math.abs(rect.top - mid), Math.abs(rect.bottom - mid));
      if (dist < fallbackDist) {
        fallbackDist = dist;
        fallback = card;
      }
    }
    return fallback;
  }

  function currentVideo() {
    const card = visibleCard();
    return card?.querySelector("video") || document.querySelector("video");
  }

  function currentItemId() {
    const card = visibleCard();
    const id = card?.querySelector(SEL.cardId)?.getAttribute("data-player-item-id");
    if (id) return id;
    // Fallback: card index → order of the feed responses
    if (card && card.parentElement) {
      const index = [...card.parentElement.children].indexOf(card);
      if (index >= 0 && feedOrder.length > 0) return feedOrder[index % feedOrder.length] || "";
    }
    return "";
  }

  function currentItem() {
    const id = currentItemId();
    return id ? items.get(id) || null : null;
  }

  function allVideos() {
    return document.querySelectorAll("video");
  }

  /**
   * Releases decoder and buffers of far-away cards. TikTok keeps every loaded
   * video in the DOM – that costs renderer and GPU memory.
   */
    /** How many neighbouring cards may keep their video buffer. */
  const VIDEO_RELEASE_DISTANCE = 1;


  function releaseFarVideos() {
    const cards = [...document.querySelectorAll(SEL.card)];
    const active = cards.indexOf(visibleCard());
    if (active < 0) return;
    for (let index = 0; index < cards.length; index++) {
      if (Math.abs(index - active) <= VIDEO_RELEASE_DISTANCE) continue;
      for (const video of cards[index].querySelectorAll("video")) {
        if (video.dataset.ttnReleased === "1") continue;
        // Never release a playing video: TikTok may already be playing the next card.
        if (!video.paused) continue;
        video.dataset.ttnReleased = "1";
        video.dataset.ttnReleasePause = "1";
        video.pause();
        video.removeAttribute("src");
        try {
          video.load();
        } catch {
                    /* element may already be gone */
        }
        delete video.dataset.ttnReleasePause;
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Playback: speed, loop, mute, auto-pause
   * ------------------------------------------------------------------ */

  function applySpeed(video) {
    if (Math.abs(video.playbackRate - settings.speed) > 0.001) {
      video.preservesPitch = true;
      video.playbackRate = settings.speed;
    }
  }

  function applySpeedAll() {
    for (const video of allVideos()) applySpeed(video);
  }

  document.addEventListener("ratechange", (event) => {
    if (event.target instanceof HTMLVideoElement) applySpeed(event.target);
  }, true);

  document.addEventListener("play", (event) => {
    if (!(event.target instanceof HTMLVideoElement)) return;
    applySpeed(event.target);
    engine.userPaused = false;
  }, true);

  document.addEventListener("pause", (event) => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    // Pauses we trigger ourselves (minimise, release) do not count as a user pause.
    if (video.dataset.ttnAuto || video.dataset.ttnReleasePause) return;
    engine.userPaused = true;
  }, true);

  document.addEventListener("ended", (event) => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    if (!settings.loop) return;
    video.currentTime = 0;
    video.play().catch(() => {});
  }, true);

  function togglePlay() {
    const video = currentVideo();
    if (!video) return;
    if (video.paused) {
      engine.userPaused = false;
      video.play().catch(() => {});
    } else {
      engine.userPaused = true;
      video.pause();
    }
    renderHud();
  }

  function setPausedByHost(paused) {
    for (const video of allVideos()) {
      if (paused && !video.paused) {
        video.dataset.ttnAuto = "1";
        video.pause();
      } else if (!paused && video.dataset.ttnAuto) {
        delete video.dataset.ttnAuto;
        video.play().catch(() => {});
      }
    }
  }

  function toggleMute() {
    const video = currentVideo();
    if (!video) return;
    const muted = !video.muted;
    for (const v of allVideos()) v.muted = muted;
    renderHud();
  }

  function setSpeed(value) {
    settings.speed = clamp(Math.round(value * 100) / 100, 0.25, 4);
    saveSettings();
    applySpeedAll();
    renderHud();
    toast(`Speed ${formatSpeed(settings.speed)}`);
  }

  function stepSpeed(direction) {
    const index = SPEED_PRESETS.findIndex((preset) => preset > settings.speed + 0.001);
    if (direction > 0) {
      setSpeed(index === -1 ? SPEED_PRESETS[SPEED_PRESETS.length - 1] : SPEED_PRESETS[index]);
    } else {
      setSpeed([...SPEED_PRESETS].reverse().find((preset) => preset < settings.speed - 0.001) || SPEED_PRESETS[0]);
    }
  }

  function formatSpeed(value) {
    return `${value.toFixed(2).replace(/0$/, "").replace(/\.$/, "")}×`;
  }

  /* ------------------------------------------------------------------ *
   * Feed navigation + DoomScroll
   * ------------------------------------------------------------------ */

  const ADVANCE_COOLDOWN_MS = 1200;

  const engine = {
    itemId: "",
    watched: 0,
    last: performance.now(),
    lastAdvanceAt: 0,
    lastOverlayAction: 0,
    lastCleanPass: 0,
    lastStateLog: 0,
    lastRelease: 0,
    userPaused: false,
    stuckSince: 0,
  };

  function advance(direction = 1) {
    const now = performance.now();
    if (now - engine.lastAdvanceAt < ADVANCE_COOLDOWN_MS) return false;
    engine.lastAdvanceAt = now;

    const before = currentItemId();
    const button = document.querySelector(direction > 0 ? SEL.next : SEL.prev);
    if (button && !button.disabled && button.getAttribute("aria-disabled") !== "true") {
      button.click();
      if (settings.debug) log("advance", direction > 0 ? "next" : "prev", "button");
      window.setTimeout(() => {
        if (settings.debug) log("advance-result", before || "?", "->", currentItemId() || "?");
      }, ADVANCE_COOLDOWN_MS);
      resetWatch();
      return true;
    }
    if (settings.debug) log("advance", direction > 0 ? "next" : "prev", "key-fallback");
    window.setTimeout(() => {
      if (settings.debug) log("advance-result", before || "?", "->", currentItemId() || "?");
    }, ADVANCE_COOLDOWN_MS);
    // Fallback: TikTok's own key navigation
    const key = direction > 0 ? "ArrowDown" : "ArrowUp";
    for (const target of [document.activeElement, document.body, document]) {
      target?.dispatchEvent(new KeyboardEvent("keydown", {
        key,
        code: key,
        keyCode: direction > 0 ? 40 : 38,
        bubbles: true,
        cancelable: true,
      }));
    }
    resetWatch();
    return false;
  }

  function resetWatch() {
    engine.itemId = "";
    engine.watched = 0;
    engine.last = performance.now();
  }

  function isCurrentLive() {
    return currentItemId().startsWith("live_");
  }

  function isCurrentAd() {
    const card = visibleCard();
    if (card?.querySelector(SEL.adTag)) return true;
    return Boolean(currentItem()?.isAd);
  }

  function effectiveLimit() {
    if (isCurrentAd()) return 1.2;
    if (isCurrentLive()) return 4;
    return settings.watchSeconds;
  }

  /**
   * Videos the user paused on purpose stay paused. If playback hangs for no
   * reason (player state after a card switch), try to start it again after 6 s –
   * and advance when that is rejected.
   */
  function recoverStuckVideo(video, dt) {
    if (!settings.doomscroll || !video || !video.paused || video.ended || engine.userPaused) {
      engine.stuckSince = 0;
      return;
    }
    if (document.hidden || overlayBlocking()) return;
    engine.stuckSince += dt;
    if (engine.stuckSince < 6) return;
    engine.stuckSince = 0;
    if (settings.debug) log("watchdog play", currentItemId() || "-");
    const attempt = video.play();
    if (attempt && typeof attempt.catch === "function") {
      attempt.catch(() => {
        if (settings.debug) log("watchdog advance", currentItemId() || "-");
        advance();
      });
    }
  }

  function tick() {
    const now = performance.now();
    const dt = Math.min(0.5, (now - engine.last) / 1000);
    engine.last = now;

    const id = currentItemId();
    if (id !== engine.itemId) {
      engine.itemId = id;
      engine.watched = 0;
    }

    const video = currentVideo();
    const playing = Boolean(video && !video.paused && !video.ended && !document.hidden);
    if (playing) engine.watched += dt;
    recoverStuckVideo(video, dt);

    if (video && settings.doomscroll && !overlayBlocking()) {
      if (settings.loop) {
              // loop is handled by the ended listener
      } else if (isCurrentAd() && settings.skipAds && engine.watched >= 1.2) {
        if (settings.debug) log("ad skip", id || "-");
        advance();
        toast("Ad skipped");
      } else if (isCurrentLive() && engine.watched >= 4) {
        if (settings.debug) log("live skip", id || "-");
        advance();
      } else if (video.ended || engine.watched >= settings.watchSeconds) {
        advance();
      }
    }

    if (settings.debug && now - engine.lastStateLog > 4000) {
      engine.lastStateLog = now;
      const v = video;
      log(
        "state",
        `id=${id || "-"}`,
        `paused=${v ? v.paused : "novideo"}`,
        `ended=${v ? v.ended : "-"}`,
        `t=${v ? v.currentTime.toFixed(1) : "-"}`,
        `watched=${engine.watched.toFixed(1)}`,
        `cards=${document.querySelectorAll(SEL.card).length}`,
        `doom=${settings.doomscroll}`,
        `rate=${v ? v.playbackRate : "-"}`,
        `muted=${v ? v.muted : "-"}`,
        `path=${location.pathname}`,
        `clean=${document.documentElement.classList.contains("ttn-clean")}`,
        `dialogs=${document.querySelectorAll('[role="dialog"]').length}`,
      );
    }

    if (now - engine.lastRelease > 2000) {
      engine.lastRelease = now;
      releaseFarVideos();
    }

    handleOverlays(now);
    renderHud();
  }

  /* ------------------------------------------------------------------ *
   * Clean UI, login dialog, cookie banner
   * ------------------------------------------------------------------ */

  const overlayState = { cookieDeclined: false, loginFlowUntil: 0 };

  function applyCleanUi() {
    const active = isCleanActive();
    document.documentElement.classList.toggle("ttn-clean", active);
    if (!active) return;

    hideFooter();
    hideTopChrome();
  }

  /** Hides the header (log in, get app, coins) in feed views. */
  function hideTopChrome() {
    const anchors = [
      '[data-e2e="top-login-button"]',
      '[data-e2e="top-right-action-bar"]',
      '[data-e2e="top-right-action-bar-get-coin"]',
    ];
    for (const selector of anchors) {
      const node = document.querySelector(selector);
      if (!node) continue;
      // Hide the largest compact ancestor (the capsule with app icon + log in).
      let element = node;
      let capsule = node;
      for (let depth = 0; depth < 8 && element && element !== document.body; depth++) {
        const rect = element.getBoundingClientRect();
        if (rect.height <= 90 && rect.width <= 420 && rect.top <= 60) capsule = element;
        element = element.parentElement;
      }
      capsule.classList.add("ttn-hidden");
    }
  }

  function hideFooter() {
    const copyright = document.querySelector('[data-e2e="copyright"]');
    if (!copyright) return;
    let node = copyright;
    for (let depth = 0; depth < 6 && node && node !== document.body; depth++) {
      if (node.getBoundingClientRect().width > 240) {
        node.classList.add("ttn-hidden");
        return;
      }
      node = node.parentElement;
    }
  }

  /** Opens the TikTok login and suspends the auto-skip for five minutes. */
  function openLogin() {
    overlayState.loginFlowUntil = Date.now() + 5 * 60 * 1000;
    closePanel();
    const button = document.querySelector('[data-e2e="top-login-button"]');
    if (button) button.click();
    else navigate("/login");
    toast("Log in with a QR code or your credentials – you will stay signed in", "info", { duration: 5000 });
  }

  function handleOverlays(now) {
    // Login wall and onboarding dialogs: close them, at most every 2.5 s
    const wantLogin = Date.now() < overlayState.loginFlowUntil;
    if (settings.skipLoginWall && !wantLogin && now - engine.lastOverlayAction > 2500) {
      const loginModal = document.querySelector(SEL.loginModal);
      if (loginModal) {
        const skip = findClickable(loginModal, /überspringen|skip/i);
        if (skip) {
          skip.click();
          engine.lastOverlayAction = now;
          if (settings.debug) log("overlay login-modal skipped");
        }
      } else {
        // Onboarding dialogs only show up while logged out. When logged in, a dialog
        // (share, report, delete …) was opened by the user and must stay open.
        const loggedOut = Boolean(document.querySelector('[data-e2e="top-login-button"]'));
        const dialog =
          loggedOut &&
          [...document.querySelectorAll('[role="dialog"]')].find(
            (node) => node.getBoundingClientRect().width > 200 && !node.querySelector('[data-e2e="share-group"]'),
          );
        if (dialog) {
          // Order: "Skip" → close X → back arrow (sign-up steps) → Escape
          const skip = findClickable(dialog, /^(überspringen|skip|später|not now|nein danke)$/i);
          const closer =
            skip ||
            dialog.querySelector(
              '[aria-label="Schließen"], [aria-label="Close"], [data-e2e="modal-close-inner-button"], [aria-label*="chließen" i], [aria-label*="close" i], [aria-label^="Zurück" i], [aria-label*="back" i]',
            );
          if (closer) {
            closer.click();
            engine.lastOverlayAction = now;
            if (settings.debug) log("overlay dialog dismissed via", skip ? "skip-link" : "button");
          } else {
            dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
            if (settings.debug) log("overlay dialog escape fallback");
          }
        }
      }
    }

    // Cookie banner: decline optional cookies (once per session)
    if (settings.declineCookies && !overlayState.cookieDeclined) {
      const decline = findClickable(document.body, /optionale cookies ablehnen|decline optional cookies/i);
      if (decline) {
        decline.click();
        overlayState.cookieDeclined = true;
        log("cookie banner declined");
      }
    }

    // Clean-UI stragglers (TikTok renders parts of the navigation late)
    if (settings.cleanUi && now - engine.lastCleanPass > 4000) {
      engine.lastCleanPass = now;
      applyCleanUi();
    }
  }

  /**
   * Finds the deepest element with matching text. A click() on it bubbles up to
   * the React handlers of its parents – so it also works for div "buttons".
   */
  function findClickable(root, pattern) {
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let match = null;
    while (walker.nextNode()) {
      const element = walker.currentNode;
      if (element === root) continue;
      const label = `${element.textContent || ""} ${element.getAttribute("aria-label") || ""}`.trim();
      if (label.length > 0 && label.length <= 60 && pattern.test(label)) match = element;
    }
    return match;
  }

  /** true when an overlay (login wall, dialog) blocks advancing. */
  function overlayBlocking() {
    const modal = document.querySelector(SEL.loginModal);
    if (modal && modal.getBoundingClientRect().width > 100) return true;
    const dialog = document.querySelector('[role="dialog"]');
    return Boolean(dialog && dialog.getBoundingClientRect().width > 200);
  }

  /* ------------------------------------------------------------------ *
   * Hotkeys (only while no input field is focused)
   * ------------------------------------------------------------------ */

  /** Navigates inside the app (same webview, TikTok SPA route). */
  function navigate(path) {
    const target = `https://www.tiktok.com${path}`;
    if (location.pathname + location.search === path) return;
    window.setTimeout(() => location.assign(target), 0);
  }

  function isTyping(target) {
    if (!(target instanceof Element)) return false;
    const tag = target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (target.isContentEditable) return true;
    return Boolean(target.closest('[contenteditable="true"], [role="textbox"]'));
  }

  /** Hiding the HUD persists across restarts, so always say how to get it back. */
  function toggleHud() {
    settings.hud = !settings.hud;
    commitSetting();
    if (settings.hud) toast("Buttons visible");
    else toast("Buttons hidden – press H to show them again", "warn", { duration: 6000 });
  }

  function onKeyDown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // composedPath()[0] gives the real target – even from inside our shadow DOM.
    if (isTyping(event.composedPath()[0])) return;

    switch (event.key) {
      case " ":
      case "k":
        event.preventDefault();
        togglePlay();
        break;
      case "ArrowDown":
      case "j":
        event.preventDefault();
        advance(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        advance(-1);
        break;
      case "g":
        event.preventDefault();
        toggleDoomscroll();
        break;
      case "l":
        event.preventDefault();
        settings.loop = !settings.loop;
        commitSetting();
        toast(settings.loop ? "Loop on" : "Loop off");
        break;
      case "m":
        event.preventDefault();
        toggleMute();
        break;
      case "+":
      case "=":
        event.preventDefault();
        stepSpeed(1);
        break;
      case "-":
      case "_":
        event.preventDefault();
        stepSpeed(-1);
        break;
      case "0":
        event.preventDefault();
        setSpeed(1);
        break;
      case "d":
        event.preventDefault();
        downloadCurrent();
        break;
      case "c":
        event.preventDefault();
        settings.cleanUi = !settings.cleanUi;
        commitSetting();
        toast(settings.cleanUi ? "Clean UI on" : "Clean UI off");
        break;
      case "h":
        event.preventDefault();
        toggleHud();
        break;
      case "f":
        event.preventDefault();
        toggleFullscreen();
        break;
      case "?":
      case "F1":
        event.preventDefault();
        openPanel();
        break;
      case "Escape":
        if (!panel.hidden) closePanel();
        break;
      default:
        break;
    }
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  }

  function toggleDoomscroll() {
    settings.doomscroll = !settings.doomscroll;
    commitSetting();
    toast(settings.doomscroll ? "DoomScroll on" : "DoomScroll off");
  }

  function commitSetting() {
    saveSettings();
    applyCleanUi();
    applySpeedAll();
    renderHud();
    syncPanel();
    pushState();
    if (settings.debug) log("settings", JSON.stringify(settings));
  }

  /** Reports the toggle state to Rust so the tray check marks stay in sync. */
  function pushState() {
    invoke("ttn_sync", { state: { doomscroll: Boolean(settings.doomscroll) } }).catch(() => {});
  }

  /* ------------------------------------------------------------------ *
   * Download
   * ------------------------------------------------------------------ */

  const pendingJobs = new Set();
  let downloadPoll = 0;

  const REPOST_REMOVE = /entfernen|remove|undo|rückgängig/i;
  let repostBusy = false;
  let repostResult = null;

  /** Called by the network hooks with TikTok's answer to a repost request. */
  function reportRepost(ok, text) {
    let status = 0;
    try {
      const body = JSON.parse(text);
      status = Number(body.status_code ?? body.statusCode ?? 0);
    } catch {
      /* no JSON body: rely on the HTTP status */
    }
    repostResult = { ok: ok && status === 0, status };
  }

  async function waitFor(probe, timeout) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      const result = probe();
      if (result) return result;
      await new Promise((resolve) => window.setTimeout(resolve, 60));
    }
    return null;
  }

  /** The share button of the current video: inside the card (/friends) or next to it (/foryou). */
  function currentShareButton() {
    const visible = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.top < window.innerHeight && rect.bottom > 0;
    };
    const inCard = [...(visibleCard()?.querySelectorAll(SEL.share) || [])].find(visible);
    return inCard || [...document.querySelectorAll(SEL.share)].find(visible) || null;
  }

  /**
   * Reposts the current video, or removes the repost. TikTok only offers this in its
   * share dialog, so open that invisibly and press TikTok's own entry.
   */
  async function repostCurrent() {
    if (repostBusy) return;
    if (document.querySelector('[data-e2e="top-login-button"]')) {
      toast("Log in to repost videos", "warn");
      return;
    }
    const id = currentItemId();
    const share = currentShareButton();
    if (!share || isCurrentLive()) {
      toast("This video cannot be reposted", "warn");
      return;
    }

    repostBusy = true;
    const root = document.documentElement;
    root.classList.add("ttn-reposting");
    try {
      if (!document.querySelector(SEL.repost)) share.click();
      // Right after a page load TikTok needs several seconds before the dialog appears.
      const findEntry = () => document.querySelector(SEL.repost);
      let entry = await waitFor(findEntry, 800);
      if (!entry) {
        toast("Waiting for TikTok …", "info", { duration: 4000 });
        entry = await waitFor(findEntry, 12000);
      }
      if (!entry) {
        toast("This video cannot be reposted", "warn");
        return;
      }
      if (currentItemId() !== id) {
        toast("Video changed – repost cancelled", "warn");
        return;
      }
      const removing = REPOST_REMOVE.test(entry.textContent);
      repostResult = null;
      (entry.firstElementChild || entry).click();
      const result = await waitFor(() => repostResult, 6000);
      log(removing ? "repost remove" : "repost", id, result ? `ok=${result.ok} status=${result.status}` : "no answer");
      if (result?.ok) toast(removing ? "Repost removed" : "Reposted");
      else if (result) toast("TikTok rejected the repost", "err");
      else toast("No answer from TikTok – check whether the repost worked", "warn");
    } finally {
      await waitFor(() => !document.querySelector(SEL.repost), 600);
      document.querySelector(SEL.repost)?.closest('[role="dialog"]')?.querySelector('button[aria-label="close"]')?.click();
      await waitFor(() => !document.querySelector(SEL.repost), 1000);
      root.classList.remove("ttn-reposting");
      repostBusy = false;
    }
  }

  async function downloadCurrent() {
    if (isCurrentLive()) {
      toast("LIVE streams cannot be downloaded", "warn");
      return;
    }
    const item = currentItem();
    if (!item) {
      log("download: no item", `id=${currentItemId() || "-"}`, `items=${items.size}`);
      toast("Video not recognised yet – let it play first", "warn");
      return;
    }
    if (!tauri) {
      toast("Downloads only work in the desktop app", "warn");
      return;
    }
    log("download start", item.id, item.url.slice(0, 50));
    try {
      const job = await invoke("ttn_download", {
        req: { url: item.url, id: item.id, author: item.author || null, userAgent: navigator.userAgent },
      });
      pendingJobs.add(job);
      toast(`Download ${item.author ? "@" + item.author : ""} started`, "info", { id: `job-${job}`, progress: 0, duration: 60000 });
      pollDownloads();
    } catch (error) {
      log("download rejected", String(error));
      toast(`Download rejected: ${error}`, "err");
    }
  }

  function pollDownloads() {
    if (downloadPoll) return;
    downloadPoll = window.setInterval(async () => {
      if (pendingJobs.size === 0) {
        window.clearInterval(downloadPoll);
        downloadPoll = 0;
        return;
      }
      let jobs = [];
      try {
        jobs = await invoke("ttn_downloads");
      } catch {
        return;
      }
      for (const job of jobs) {
        if (!pendingJobs.has(job.job)) continue;
        const toastId = `job-${job.job}`;
        if (job.state === "running") {
          const ratio = job.total > 0 ? job.received / job.total : 0;
          toast(`Downloading ${job.file} … ${job.total > 0 ? Math.round(ratio * 100) + " %" : formatBytes(job.received)}`, "info", {
            id: toastId,
            progress: ratio,
            duration: 60000,
          });
        } else if (job.state === "done") {
          pendingJobs.delete(job.job);
          toast(`Saved: ${job.file}`, "ok", { id: toastId, progress: 1, duration: 4000 });
        } else {
          pendingJobs.delete(job.job);
          log("download failed", job.file, String(job.error || "unknown"));
          toast(`Download failed: ${job.error || "unknown"}`, "err", { id: toastId, duration: 5000 });
        }
      }
    }, 400);
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  /* ------------------------------------------------------------------ *
   * HUD (Shadow DOM)
   * ------------------------------------------------------------------ */

  const HUD_CSS = `
    :host { all: initial; }
    .hud, .hud * { box-sizing: border-box; }
    .hud {
      position: fixed; inset: 0; z-index: 2147483000; pointer-events: none;
      font-family: "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
      font-size: 12.5px; line-height: 1.3; color: #e9ecf5;
      -webkit-font-smoothing: antialiased;
    }
    /* deliberately without backdrop-filter: blur over a playing video costs frames */
    .glass {
      background: rgba(13, 15, 21, .86);
      border: 1px solid rgba(255, 255, 255, .085);
      box-shadow: 0 4px 14px rgba(0, 0, 0, .35);
    }
    button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; pointer-events: auto; }
    button:focus-visible { outline: 2px solid #8f9bff; outline-offset: 2px; }

    .top { position: absolute; top: 14px; left: 14px; right: 14px; display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; transition: opacity .25s ease; }
    .nav { display: inline-flex; align-items: center; gap: 2px; height: 32px; padding: 0 3px; border-radius: 999px; }
    .nav button { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 999px; color: #b6bccd; font-size: 12px; transition: background .16s ease, color .16s ease; }
    .nav button:hover { background: rgba(255, 255, 255, .08); color: #eef0f8; }
    .nav button.on { background: rgba(108, 125, 255, .22); color: #dfe3ff; }
    .nav svg, .find svg { width: 14px; height: 14px; flex: 0 0 auto; }
    .find { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 11px; border-radius: 999px; color: #8f96aa; }
    .find input { width: 132px; height: 24px; border: 0; outline: 0; background: transparent; color: #e9ecf5; font: inherit; transition: width .2s ease; }
    .find input::placeholder { color: #7d8496; }
    .find input:focus { width: 200px; }
    .find input::-webkit-search-cancel-button { display: none; }
    @media (max-width: 680px) {
      .nav button span { display: none; }
      .nav button { padding: 0 8px; }
      .find input { width: 78px; }
      .find input:focus { width: 120px; }
    }
    .pill { display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 12px; border-radius: 999px; white-space: nowrap; }
    .brand { font-weight: 700; letter-spacing: .08em; font-size: 11px; color: #c3c9ff; padding: 0 11px; }
    .pill.doom { padding-left: 9px; }
    .pill.doom .ring { width: 18px; height: 18px; transform: rotate(-90deg); }
    .pill.doom circle { fill: none; stroke-width: 2.4; }
    .pill.doom .track { stroke: rgba(255, 255, 255, .14); }
    .pill.doom .prog { stroke: #8f9bff; stroke-linecap: round; transition: stroke-dashoffset .2s linear; }
    .pill.doom.off { color: #8b90a0; }
    .pill.doom.off .prog { stroke: transparent; }
    .pill b { font-variant-numeric: tabular-nums; font-weight: 600; color: #cfd4ff; }
    .pill.speed { font-variant-numeric: tabular-nums; font-weight: 600; }
    .tag { height: 24px; font-size: 11px; letter-spacing: .01em; color: #ffd9a8; border-color: rgba(255, 176, 80, .35); }
    .tag.mute { color: #ffb4b4; border-color: rgba(255, 120, 120, .32); }
    .tag.loop { color: #a8ecd5; border-color: rgba(120, 255, 200, .28); }
    .tag[hidden] { display: none; }

    .rail { position: absolute; right: 14px; top: 58px; display: flex; flex-direction: column; gap: 8px; transition: opacity .25s ease; }
    .round { width: 38px; height: 38px; border-radius: 50%; display: grid; place-items: center; color: #dfe3f2; transition: background .16s ease, transform .16s ease; }
    .round:hover { background: rgba(40, 44, 60, .86); transform: translateY(-1px); }
    .round svg { width: 18px; height: 18px; }
    .round.active { color: #aab4ff; }

    .toasts { position: absolute; left: 50%; bottom: 22px; transform: translateX(-50%); display: flex; flex-direction: column; gap: 8px; align-items: center; }
    .toast { position: relative; overflow: hidden; padding: 9px 14px; border-radius: 10px; animation: pop .18s ease-out; max-width: 70vw; }
    .toast.ok { border-color: rgba(120, 255, 200, .25); color: #c9f5e6; }
    .toast.warn { border-color: rgba(255, 200, 110, .3); color: #ffe1b5; }
    .toast.err { border-color: rgba(255, 120, 120, .35); color: #ffc7c7; }
    .toast .bar { position: absolute; left: 0; bottom: 0; height: 2px; background: #8f9bff; transition: width .3s ease; }
    @keyframes pop { from { opacity: 0; transform: translateY(6px) scale(.98); } to { opacity: 1; transform: none; } }

    .panel { position: absolute; top: 14px; right: 14px; width: 330px; max-height: calc(100vh - 28px); border-radius: 16px; overflow: hidden; display: flex; flex-direction: column; pointer-events: auto; transition: opacity .18s ease, transform .18s ease; }
    .panel[hidden] { display: none; }
    .panel header { display: flex; align-items: flex-start; justify-content: space-between; padding: 14px 14px 10px 16px; border-bottom: 1px solid rgba(255, 255, 255, .07); }
    .panel .title { font-size: 14px; font-weight: 600; }
    .panel .sub { font-size: 11px; color: #8b90a0; margin-top: 2px; }
    .panel .x { width: 26px; height: 26px; border-radius: 8px; color: #9aa1b4; font-size: 17px; line-height: 1; display: grid; place-items: center; }
    .panel .x:hover { background: rgba(255, 255, 255, .07); color: #e9ecf5; }
    .panel .body { padding: 4px 16px 14px; overflow-y: auto; }
    .panel section { padding: 12px 0 4px; border-bottom: 1px solid rgba(255, 255, 255, .055); }
    .panel section:last-child { border-bottom: 0; }
    .panel h3 { margin: 0 0 8px; font-size: 11px; font-weight: 600; letter-spacing: .09em; text-transform: uppercase; color: #8b90a0; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 0; cursor: pointer; }
    .row.col { flex-direction: column; align-items: stretch; gap: 6px; }
    .row span { color: #d6dae8; }
    .row b { color: #cfd4ff; font-variant-numeric: tabular-nums; }
    .sw { appearance: none; -webkit-appearance: none; flex: 0 0 auto; width: 34px; height: 20px; border-radius: 999px; background: rgba(255, 255, 255, .12); position: relative; transition: background .16s ease; cursor: pointer; }
    .sw::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #c9cede; transition: transform .16s ease, background .16s ease; }
    .sw:checked { background: #5b67d8; }
    .sw:checked::after { transform: translateX(14px); background: #f4f6ff; }
    input[type="range"] { -webkit-appearance: none; appearance: none; width: 100%; height: 18px; background: transparent; cursor: pointer; }
    input[type="range"]::-webkit-slider-runnable-track { height: 4px; border-radius: 999px; background: rgba(255, 255, 255, .12); }
    input[type="range"]::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; margin-top: -5px; border-radius: 50%; background: #cdd3ff; border: 2px solid #5b67d8; }
    .seg { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 0 8px; }
    .seg button { height: 26px; padding: 0 10px; border-radius: 8px; background: rgba(255, 255, 255, .06); color: #c3c8d8; font-variant-numeric: tabular-nums; }
    .seg button:hover { background: rgba(255, 255, 255, .11); }
    .seg button.on { background: #5b67d8; color: #fff; }
    .keygrid { display: grid; grid-template-columns: auto 1fr; gap: 5px 12px; padding-bottom: 8px; }
    kbd { display: inline-block; min-width: 20px; padding: 1px 6px; border-radius: 6px; background: rgba(255, 255, 255, .07); border: 1px solid rgba(255, 255, 255, .1); font: 11px/1.5 "Cascadia Mono", Consolas, monospace; color: #cfd4e6; text-align: center; }
    .keygrid span { color: #9aa1b4; }
    .native-row { display: flex; gap: 8px; padding: 10px 0 4px; }
    .native-row button { flex: 1; height: 30px; border-radius: 9px; background: rgba(255, 255, 255, .06); color: #c3c8d8; }
    .native-row button:hover { background: rgba(255, 255, 255, .11); }
    .native-row button.on { background: #5b67d8; color: #fff; }
    .hint { margin: 6px 0 8px; font-size: 11.5px; line-height: 1.45; color: #8b90a0; }

    /* Next to TikTok's sidebar: one compact row, top right, left of open comments. */
    .hud.docked .brand, .hud.docked .nav, .hud.docked .find,
    .hud.docked #btn-prev, .hud.docked #btn-play, .hud.docked #btn-next { display: none; }
    .hud.docked .rail { top: 24px; right: calc(24px + var(--panel, 0px)); flex-direction: row; }
    .hud.docked .round { width: 32px; height: 32px; }
    .hud.docked .round svg { width: 16px; height: 16px; }
    .hud.docked .top { top: 24px; left: auto; right: calc(144px + var(--panel, 0px)); flex-wrap: nowrap; }
    .hud.docked.no-feed .top, .hud.docked.no-feed #btn-download, .hud.docked.no-feed #btn-repost { display: none; }
    .hud:not(.docked) .rail { right: calc(14px + var(--panel, 0px)); }

    .hud.idle .top, .hud.idle .rail { opacity: .22; }
    .hud.no-hud .top, .hud.no-hud .rail { display: none; }
  `;

  const ICONS = {
    repost: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2.5l3.5 3.5L17 9.5M3.5 11.5V9.5A3.5 3.5 0 0 1 7 6h13.5M7 21.5L3.5 18 7 14.5M20.5 12.5v2A3.5 3.5 0 0 1 17 18H3.5"/></svg>',
    prev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.2v14H7zM13.8 5H17v14h-3.2z"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/></svg>',
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 5.2a3.2 3.2 0 0 1 0 6M18 20c0-2.4-1-4.5-2.6-5.8"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4.5 3.5V16.5H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
  };

  const host = document.createElement("div");
  host.id = "ttn-host";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>${HUD_CSS}</style>
    <div class="hud" id="hud">
      <div class="top">
        <span class="pill brand glass" title="TikTok Native">TTN</span>
        <nav class="nav glass" id="nav">
          ${NAV.map((entry) => `<button data-path="${entry.path}" title="${entry.label}">${ICONS[entry.icon]}<span>${entry.label}</span></button>`).join("")}
        </nav>
        <form class="find glass" id="find-form" autocomplete="off">
          ${ICONS.search}
          <input id="find-input" type="search" placeholder="Search …" spellcheck="false" aria-label="Search TikTok" />
        </form>
        <button class="pill doom glass" id="pill-doom" title="DoomScroll (G) – advance automatically">
          <svg class="ring" viewBox="0 0 20 20"><circle class="track" cx="10" cy="10" r="8"/><circle class="prog" id="doom-ring" cx="10" cy="10" r="8" stroke-dasharray="50.27" stroke-dashoffset="0"/></svg>
          <span>DoomScroll</span><b id="doom-left">12s</b>
        </button>
        <button class="pill speed glass" id="pill-speed" title="Speed (+ / −)">1×</button>
        <span class="pill tag glass" id="tag-ad" hidden>Ad</span>
        <span class="pill tag mute glass" id="tag-mute" hidden>Muted</span>
        <span class="pill tag loop glass" id="tag-loop" hidden>Loop</span>
      </div>

      <div class="rail">
        <button class="round glass" id="btn-prev" title="Previous video (↑)">${ICONS.prev}</button>
        <button class="round glass" id="btn-play" title="Play/Pause (Space)">${ICONS.pause}</button>
        <button class="round glass" id="btn-next" title="Next video (↓)">${ICONS.next}</button>
        <button class="round glass" id="btn-repost" title="Repost / remove repost">${ICONS.repost}</button>
        <button class="round glass" id="btn-download" title="Download video (D)">${ICONS.download}</button>
        <button class="round glass" id="btn-settings" title="Settings (F1)">${ICONS.settings}</button>
      </div>

      <div class="toasts" id="toasts"></div>

      <div class="panel glass" id="panel" hidden>
        <header>
          <div>
            <div class="title">TikTok Native</div>
            <div class="sub">v${VERSION} · own HUD, no browser chrome</div>
          </div>
          <button class="x" id="panel-close" aria-label="Close">×</button>
        </header>
        <div class="body">
          <section>
            <h3>DoomScroll</h3>
            <label class="row"><span>Advance automatically</span><input type="checkbox" class="sw" data-set="doomscroll"></label>
            <label class="row col"><span>Advance after <b id="watch-value">12 s</b></span><input type="range" min="2" max="60" step="1" data-set="watchSeconds"></label>
            <label class="row"><span>Skip ads</span><input type="checkbox" class="sw" data-set="skipAds"></label>
            <label class="row"><span>Loop video</span><input type="checkbox" class="sw" data-set="loop"></label>
          </section>
          <section>
            <h3>Speed</h3>
            <div class="seg" id="speed-seg">${SPEED_PRESETS.map((value) => `<button data-speed="${value}">${value}×</button>`).join("")}</div>
            <input type="range" min="0.25" max="4" step="0.05" data-set="speed">
          </section>
          <section>
            <h3>Interface</h3>
            <label class="row"><span>Clean UI (hide TikTok navigation)</span><input type="checkbox" class="sw" data-set="cleanUi"></label>
            <label class="row"><span>Close login dialogs automatically</span><input type="checkbox" class="sw" data-set="skipLoginWall"></label>
            <label class="row"><span>Decline optional cookies</span><input type="checkbox" class="sw" data-set="declineCookies"></label>
            <label class="row"><span>Show HUD</span><input type="checkbox" class="sw" data-set="hud"></label>
            <label class="row"><span>Write diagnostic log</span><input type="checkbox" class="sw" data-set="debug"></label>
          </section>
          <section>
            <h3>Window</h3>
            <div class="native-row">
              <button id="btn-aot">Always on top</button>
              <button id="btn-mini">Mini player</button>
            </div>
          </section>
          <section>
            <h3>Account</h3>
            <div class="native-row">
              <button id="btn-login">Open TikTok login</button>
            </div>
            <p class="hint">Required for the friends feed and chat. The login is kept in the app profile.</p>
          </section>
          <section>
            <h3>Hotkeys</h3>
            <div class="keygrid">
              <kbd>Space</kbd><span>Play / Pause</span>
              <kbd>↓</kbd><span>Next video</span>
              <kbd>↑</kbd><span>Previous video</span>
              <kbd>G</kbd><span>Toggle DoomScroll</span>
              <kbd>+ / −</kbd><span>Speed up / down</span>
              <kbd>0</kbd><span>Speed 1×</span>
              <kbd>L</kbd><span>Loop</span>
              <kbd>M</kbd><span>Mute</span>
              <kbd>D</kbd><span>Download video</span>
              <kbd>C</kbd><span>Clean UI</span>
              <kbd>H</kbd><span>Toggle HUD</span>
              <kbd>F</kbd><span>Fullscreen</span>
              <kbd>F1</kbd><span>This panel</span>
            </div>
          </section>
        </div>
      </div>
    </div>
  `;

  const $ = (selector) => shadow.querySelector(selector);
  const hudRoot = $("#hud");
  const panel = $("#panel");
  const toastLayer = $("#toasts");
  const ringLength = 50.27;

  const ui = {
    doomPill: $("#pill-doom"),
    doomLeft: $("#doom-left"),
    doomRing: $("#doom-ring"),
    speedPill: $("#pill-speed"),
    tagAd: $("#tag-ad"),
    tagMute: $("#tag-mute"),
    tagLoop: $("#tag-loop"),
    playButton: $("#btn-play"),
  };

  let idleTimer = 0;
  let panelOpen = false;

  function bindHud() {
    $("#nav").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-path]");
      if (button) navigate(button.dataset.path);
    });
    $("#find-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const query = $("#find-input").value.trim();
      if (!query) return;
      navigate(`/search?q=${encodeURIComponent(query)}`);
      $("#find-input").blur();
    });
    $("#btn-prev").addEventListener("click", () => advance(-1));
    $("#btn-next").addEventListener("click", () => advance(1));
    ui.playButton.addEventListener("click", togglePlay);
    $("#btn-repost").addEventListener("click", repostCurrent);
    $("#btn-download").addEventListener("click", downloadCurrent);
    $("#btn-settings").addEventListener("click", () => (panelOpen ? closePanel() : openPanel()));
    $("#panel-close").addEventListener("click", closePanel);
    ui.doomPill.addEventListener("click", toggleDoomscroll);
    ui.speedPill.addEventListener("click", () => stepSpeed(1));

    panel.addEventListener("input", (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement)) return;
      const key = input.dataset.set;
      if (!key) return;
      let value = input.type === "checkbox" ? input.checked : Number(input.value);
      if (key === "speed") value = clamp(Math.round(value * 100) / 100, 0.25, 4);
      if (key === "watchSeconds") value = clamp(Math.round(value), 2, 60);
      settings[key] = value;
      commitSetting();
    });

    $("#speed-seg").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-speed]");
      if (button) setSpeed(Number(button.dataset.speed));
    });

    $("#btn-login").addEventListener("click", openLogin);
    $("#btn-aot").addEventListener("click", () => toggleNative("ttn_set_always_on_top", "alwaysOnTop"));
    $("#btn-mini").addEventListener("click", () => toggleNative("ttn_set_mini_player", "miniPlayer"));

    window.addEventListener("mousemove", () => {
      hudRoot.classList.remove("idle");
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        if (!panelOpen) hudRoot.classList.add("idle");
      }, 2600);
    }, { passive: true });
  }

  let native = { version: "", alwaysOnTop: false, miniPlayer: false };

  async function toggleNative(command, key) {
    const next = !native[key];
    try {
      await invoke(command, { on: next });
      native[key] = next;
      syncPanel();
    } catch (error) {
      toast(`Window action failed: ${error}`, "err");
    }
  }

  async function refreshNative() {
    try {
      native = { ...native, ...(await invoke("ttn_get_state")) };
      syncPanel();
    } catch {
      /* runs in the browser without a bridge – never mind */
    }
  }

  function openPanel() {
    panelOpen = true;
    panel.hidden = false;
    hudRoot.classList.remove("idle");
    syncPanel();
    refreshNative();
  }

  function closePanel() {
    panelOpen = false;
    panel.hidden = true;
  }

  /** Syncs the panel inputs with the settings. */
  function syncPanel() {
    for (const input of panel.querySelectorAll("input[data-set]")) {
      const key = input.dataset.set;
      if (!(key in settings)) continue;
      if (input.type === "checkbox") input.checked = Boolean(settings[key]);
      else input.value = String(settings[key]);
    }
    const watchValue = $("#watch-value");
    if (watchValue) watchValue.textContent = `${settings.watchSeconds} s`;
    for (const button of panel.querySelectorAll("button[data-speed]")) {
      button.classList.toggle("on", Math.abs(Number(button.dataset.speed) - settings.speed) < 0.001);
    }
    $("#btn-aot").classList.toggle("on", Boolean(native.alwaysOnTop));
    $("#btn-mini").classList.toggle("on", Boolean(native.miniPlayer));
  }

  let lastHudSignature = "";
  let lastLayout = "";

  /** Highlights the active tab (also after SPA navigation). */
  function renderNav() {
    const feed = isFeedView();
    const clean = isCleanActive();
    const comments = document.querySelector('[data-e2e="comment-sidebar"]')?.getBoundingClientRect();
    const panel = comments?.width ? Math.max(0, Math.round(window.innerWidth - comments.left)) : 0;
    const layout = [location.pathname, feed, clean, panel].join("|");
    if (lastLayout === layout) return;
    lastLayout = layout;
    hudRoot.classList.toggle("docked", !clean);
    hudRoot.classList.toggle("no-feed", !feed);
    hudRoot.style.setProperty("--panel", `${panel}px`);
    for (const button of shadow.querySelectorAll("#nav button[data-path]")) {
      const entry = NAV.find((candidate) => candidate.path === button.dataset.path);
      button.classList.toggle("on", Boolean(entry && entry.match.test(location.pathname)));
    }
    applyCleanUi();
  }

  function renderHud() {
    renderNav();
    hudRoot.classList.toggle("no-hud", !settings.hud);
    if (!settings.hud) return;

    const video = currentVideo();
    const ad = isCurrentAd();
    const limit = effectiveLimit();
    const remaining = Math.max(0, limit - engine.watched);
    const progress = settings.doomscroll ? clamp(engine.watched / limit, 0, 1) : 0;

    const playing = Boolean(video && !video.paused);
    const muted = Boolean(video && video.muted);

    // Only touch the DOM when something visible changed.
    const signature = [playing, muted, ad, settings.loop, settings.doomscroll, settings.speed, Math.round(remaining * 10)].join("|");
    if (signature === lastHudSignature) return;
    lastHudSignature = signature;

    ui.playButton.innerHTML = playing ? ICONS.pause : ICONS.play;
    ui.playButton.classList.toggle("active", !playing);
    ui.speedPill.textContent = formatSpeed(settings.speed);
    ui.doomPill.classList.toggle("off", !settings.doomscroll);
    ui.doomLeft.textContent = settings.doomscroll ? `${Math.ceil(remaining)}s` : "off";
    ui.doomRing.style.strokeDashoffset = String(ringLength * (1 - progress));
    ui.tagAd.hidden = !ad;
    ui.tagMute.hidden = !muted;
    ui.tagLoop.hidden = !settings.loop;
  }

  function toast(text, kind = "info", options = {}) {
    const existing = options.id ? toastLayer.querySelector(`[data-toast="${options.id}"]`) : null;
    const element = existing || document.createElement("div");
    if (!existing) {
      element.className = `toast glass ${kind}`;
      if (options.id) element.dataset.toast = options.id;
      element.innerHTML = '<span class="label"></span><div class="bar" hidden></div>';
      toastLayer.appendChild(element);
      while (toastLayer.children.length > 4) toastLayer.firstElementChild.remove();
    }
    element.querySelector(".label").textContent = text;
    if (existing && kind !== "info") element.className = `toast glass ${kind}`;

    const bar = element.querySelector(".bar");
    if (typeof options.progress === "number" && options.progress > 0) {
      bar.hidden = false;
      bar.style.width = `${Math.round(clamp(options.progress, 0, 1) * 100)}%`;
    } else {
      bar.hidden = true;
    }

    window.clearTimeout(element._ttnTimer);
    element._ttnTimer = window.setTimeout(() => element.remove(), options.duration || 2600);
  }

  /* ------------------------------------------------------------------ *
   * Public bridge (Rust hotkeys, tray, tests)
   * ------------------------------------------------------------------ */

  function cmd(action) {
    switch (action) {
      case "toggle-play": togglePlay(); break;
      case "next": advance(1); break;
      case "prev": advance(-1); break;
      case "toggle-doomscroll": toggleDoomscroll(); break;
      case "speed-up": stepSpeed(1); break;
      case "speed-down": stepSpeed(-1); break;
      case "toggle-mute": toggleMute(); break;
      case "toggle-loop":
        settings.loop = !settings.loop;
        commitSetting();
        break;
      case "download": downloadCurrent(); break;
      case "repost": repostCurrent(); break;
      case "pause": setPausedByHost(true); break;
      case "resume": setPausedByHost(false); break;
      case "toggle-cleanui":
        settings.cleanUi = !settings.cleanUi;
        commitSetting();
        break;
      case "toggle-hud":
        toggleHud();
        break;
      case "fullscreen": toggleFullscreen(); break;
      default: break;
    }
    renderHud();
  }

  window.__TTN = {
    cmd,
    onWindowVisible: () => {
      setPausedByHost(false);
      refreshNative();
    },
    debug: () => ({
      version: VERSION,
      href: location.href,
      items: items.size,
      itemIds: [...items.keys()],
      ads: [...items.values()].filter((item) => item.isAd).map((item) => item.id),
      currentId: currentItemId(),
      currentItem: currentItem(),
      settings: { ...settings },
      engine: { watched: Math.round(engine.watched * 10) / 10, ad: isCurrentAd(), videos: allVideos().length },
    }),
  };

  /* ------------------------------------------------------------------ *
   * Start
   * ------------------------------------------------------------------ */

  installNetworkHook();

  function boot() {
    // Attach page CSS + HUD
    const style = document.createElement("style");
    style.id = "ttn-page-css";
    style.textContent = window.__TTN_CSS || "";
    (document.head || document.documentElement).appendChild(style);
    document.documentElement.appendChild(host);

    bindHud();
    syncPanel();
    applyCleanUi();
    ingestSsrState();
    window.setTimeout(ingestSsrState, 3000);

    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) setPausedByHost(true);
      else setPausedByHost(false);
    });

    window.setInterval(tick, 250);
    refreshNative();
    pushState();
    log("boot ok");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();