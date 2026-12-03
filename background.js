// MV3 service worker: orchestrates start/stop, owns the offscreen document,
// and relays subtitle/status messages from the offscreen document to the
// captured tab's overlay (content scripts can't receive runtime broadcasts).

import {
  DEBUG_FAKE_SUBTITLES,
  DEFAULT_BACKEND,
  DEFAULT_LOCAL_SERVER_URL,
  DEFAULT_TARGET_LANG,
} from "./config.js";

let activeTabId = null;
let activeBackend = null;
let running = false;

// Each backend keeps its own Detection tuning (popup → Detection tab).
const VAD_STORAGE_KEY = { gemini: "vadSettings", local: "localVadSettings" };

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg?.action) {
    case "START_CAPTURE":
      startCapture(msg.tabId)
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
      return true;
    case "STOP_CAPTURE":
      stopCapture()
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
      return true;
    case "GET_STATE":
      sendResponse({ running, tabId: activeTabId });
      return;
    case "UPDATE_SUBTITLES":
    case "UPDATE_SPEAKER":
      relayToTab(msg);
      return;
    case "SPEAKER_CUE":
      setCueSpeaker(msg.seq, msg.speaker);
      return;
    case "VOICE_COMMAND":
      // Popup → Voices tab; only the local pipeline knows voices.
      if (!running || activeBackend !== "local") {
        sendResponse({ ok: false, error: "Start the local backend first" });
        return;
      }
      chrome.runtime
        .sendMessage({ target: "offscreen", action: "VOICE_COMMAND", command: msg.command })
        .then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) }));
      return true;
    case "COST_UPDATE":
      // Offscreen documents can't use chrome.storage; persist for them.
      if (typeof msg.payload?.totalUsd === "number") {
        chrome.storage.local.set({ totalUsd: msg.payload.totalUsd });
      }
      return;
    case "DEBUG_LOG":
      appendDebugLog(msg.payload?.line);
      return;
    case "GET_VIDEO_TIME":
      // Offscreen can't reach tabs; ask the overlay for the video position.
      if (activeTabId === null) {
        sendResponse(null);
        return;
      }
      chrome.tabs
        .sendMessage(activeTabId, { action: "GET_VIDEO_TIME" })
        .then(sendResponse, () => sendResponse(null));
      return true;
    case "SUBTITLE_CUE":
      appendCue(msg.cue);
      return;
    case "STATUS_UPDATE":
      relayToTab(msg);
      appendDebugLog(
        `status: ${msg.payload?.status}` +
          (msg.payload?.message ? ` — ${msg.payload.message}` : "")
      );
      if (msg.payload?.status === "error" && running) {
        // Reconnect cutoff or capture failure — tear down so the popup shows
        // Start again and the offscreen document doesn't linger.
        stopCapture({ silent: true }).catch(() => {});
      }
      return;
  }
});

async function startCapture(tabId) {
  if (!Number.isInteger(tabId)) throw new Error("No target tab");
  const {
    apiKey = "",
    backend = DEFAULT_BACKEND,
    localServerUrl = DEFAULT_LOCAL_SERVER_URL,
    silenceGate = true,
    targetLang = DEFAULT_TARGET_LANG,
    totalUsd = 0,
    vadSettings,
    localVadSettings,
  } = await chrome.storage.local.get([
    "apiKey",
    "backend",
    "localServerUrl",
    "silenceGate",
    "targetLang",
    "totalUsd",
    "vadSettings",
    "localVadSettings",
  ]);
  // The local pipeline checks the language itself (Thai needs its Ollama
  // engine) and reports a clear error over the socket.
  if (backend !== "local" && !apiKey && !DEBUG_FAKE_SUBTITLES) {
    throw new Error("Save your Gemini API key first");
  }

  // Overlay first (activeTab was granted by the popup click). Restricted
  // pages (chrome://, Web Store) can't render subtitles; capture still works.
  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["content/overlay.css"],
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/overlay.js"],
    });
  } catch (e) {
    console.warn("[HoloTL Live] overlay injection failed:", e.message);
  }

  const streamId = DEBUG_FAKE_SUBTITLES
    ? null
    : await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });

  await ensureOffscreenDocument();
  const res = await chrome.runtime.sendMessage({
    target: "offscreen",
    action: "OFFSCREEN_START",
    streamId,
    apiKey,
    settings: {
      backend,
      localServerUrl,
      silenceGate,
      targetLang,
      vadSettings: backend === "local" ? localVadSettings : vadSettings,
    },
    baseTotalUsd: totalUsd,
  });
  if (res && res.ok === false) throw new Error(res.error || "capture failed");

  activeTabId = tabId;
  activeBackend = backend;
  running = true;
  resetSubtitleLog();
  appendDebugLog(`capture started on tab ${tabId} (backend: ${backend})`);
}

async function stopCapture({ silent = false } = {}) {
  if (running) appendDebugLog("capture stopped");
  running = false;
  try {
    await chrome.runtime.sendMessage({
      target: "offscreen",
      action: "OFFSCREEN_STOP",
    });
  } catch {
    /* offscreen already gone */
  }
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    /* not open */
  }
  if (!silent) {
    relayToTab({
      action: "STATUS_UPDATE",
      payload: { status: "stopped" },
    });
  }
  activeTabId = null;
  activeBackend = null;
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: "offscreen/offscreen.html",
    reasons: ["USER_MEDIA"],
    justification:
      "Capture tab audio and stream it to the Gemini Live API for subtitles",
  });
}

// Rolling debug log (popup Debug tab). chrome.storage.session survives the
// service worker idling but clears when the browser closes — right scope
// for diagnostics. Serialized through a promise chain so concurrent
// appends don't drop lines.
const DEBUG_LOG_MAX = 100;
let debugLogChain = Promise.resolve();
function appendDebugLog(line) {
  if (!line) return;
  debugLogChain = debugLogChain.then(async () => {
    const { debugLog = [] } = await chrome.storage.session.get("debugLog");
    debugLog.push(`${new Date().toLocaleTimeString()}  ${line}`);
    await chrome.storage.session.set({
      debugLog: debugLog.slice(-DEBUG_LOG_MAX),
    });
  });
}

// Subtitle file log (popup → Download subtitles). Kept in
// chrome.storage.local so it outlives the offscreen document and the
// popup; each Start begins a new log. Serialized like the debug log.
let cueChain = Promise.resolve();
// Speaker names that arrived before their cue (the cue waits for its
// window's end time); applied when the cue is appended.
const pendingSpeakers = new Map();
function resetSubtitleLog() {
  pendingSpeakers.clear();
  cueChain = cueChain.then(() =>
    chrome.storage.local.set({ subtitleLog: [], subtitleLogStartedAt: Date.now() })
  );
}
function appendCue(cue) {
  if (!cue) return;
  cueChain = cueChain
    .then(async () => {
      const { subtitleLog = [] } = await chrome.storage.local.get("subtitleLog");
      // Gemini can deliver one window's turn in two pieces, and cues can
      // land out of order (each waits for its own window's end time).
      const same = subtitleLog.findLast((c) => c.seq === cue.seq);
      if (same) {
        same.jp = [same.jp, cue.jp].filter(Boolean).join(" ");
        same.en = [same.en, cue.en].filter(Boolean).join(" ");
      } else {
        if (pendingSpeakers.has(cue.seq)) {
          cue.speaker = pendingSpeakers.get(cue.seq);
          pendingSpeakers.delete(cue.seq);
        }
        subtitleLog.push(cue);
      }
      await chrome.storage.local.set({ subtitleLog });
    })
    .catch((e) => appendDebugLog(`subtitle file write failed: ${e.message || e}`));
}
function setCueSpeaker(seq, speaker) {
  if (!Number.isInteger(seq) || typeof speaker !== "string" || !speaker) return;
  cueChain = cueChain
    .then(async () => {
      const { subtitleLog = [] } = await chrome.storage.local.get("subtitleLog");
      const cue = subtitleLog.findLast((c) => c.seq === seq);
      if (!cue) {
        pendingSpeakers.set(seq, speaker);
        return;
      }
      cue.speaker = speaker;
      await chrome.storage.local.set({ subtitleLog });
    })
    .catch((e) => appendDebugLog(`subtitle file write failed: ${e.message || e}`));
}

function relayToTab(msg) {
  if (activeTabId === null) return;
  chrome.tabs.sendMessage(activeTabId, msg).catch(() => {
    /* tab navigated or closed — overlay will be re-injected on next Start */
  });
}

// Live-applied settings (silence gate toggle, target language, the running
// backend's Detection tuning). API key, backend and server URL changes
// apply on the next Start.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !running) return;
  const settings = {};
  if (changes.silenceGate) settings.silenceGate = changes.silenceGate.newValue;
  if (changes.targetLang) settings.targetLang = changes.targetLang.newValue;
  const vadKey = VAD_STORAGE_KEY[activeBackend];
  if (changes[vadKey]) settings.vadSettings = changes[vadKey].newValue;
  if (Object.keys(settings).length === 0) return;
  try {
    await chrome.runtime.sendMessage({
      target: "offscreen",
      action: "SETTINGS_CHANGED",
      settings,
    });
  } catch {
    /* offscreen gone */
  }
});
