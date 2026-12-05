// Popup: backend choice (Gemini Live or the local HOLOTLLOCAL pipeline),
// API key / server URL storage, start/stop, target language, silence gate,
// plus tabs — Appearance (live-applied overlay styling), Detection, and
// Debug (cost meter + rolling event log). Offscreen broadcasts reach us
// directly.

import {
  DEFAULT_BACKEND,
  DEFAULT_LOCAL_SERVER_URL,
  DEFAULT_SHOW_JP,
  DEFAULT_TARGET_LANG,
  DEFAULT_APPEARANCE,
  LOCAL_VAD_SETTINGS,
  VAD_SETTINGS,
} from "./config.js";
import { buildSrt, srtFilename } from "./srt.js";

const $ = (id) => document.getElementById(id);
const backendSelect = $("backend");
const keyInput = $("api-key");
const keySaved = $("key-saved");
const urlInput = $("local-url");
const urlSaved = $("url-saved");
const langSelect = $("target-lang");
const showSelect = $("show-mode");
const gateCheck = $("silence-gate");
const startBtn = $("start");
const stopBtn = $("stop");
const statusEl = $("status");
const costEl = $("cost");
const costDetailEl = $("cost-detail");
const logEl = $("debug-log");

// Appearance controls: element id → appearance key.
const APPEARANCE_CONTROLS = {
  "font-size": "fontSizePx",
  "jp-color": "jpColor",
  "en-color": "enColor",
  "outline-width": "outlineWidthPx",
  "outline-color": "outlineColor",
  "bg-opacity": "bgOpacity",
};
let appearance = { ...DEFAULT_APPEARANCE };

// Detection (VAD/chunking) controls: element id → vadSettings key + how to
// print the value. Stored per backend (Gemini streams short turns, the
// local Whisper pipeline wants sentence-length utterances) and applied live
// to the running chunker via background's storage.onChanged relay.
const VAD_CONTROLS = {
  "vad-threshold": { key: "vadThreshold", fmt: (v) => v.toFixed(2) },
  "volume-threshold": { key: "volumeThreshold", fmt: (v) => v.toFixed(3) },
  "silence-timeout": { key: "silenceTimeoutS", fmt: (v) => `${v.toFixed(1)}s` },
  "min-speech": { key: "minSpeechS", fmt: (v) => `${v.toFixed(2)}s` },
  "soft-cut-after": { key: "softCutAfterS", fmt: (v) => `${v.toFixed(1)}s` },
  "soft-cut-silence": { key: "softCutSilenceS", fmt: (v) => `${v.toFixed(2)}s` },
  "max-active": { key: "maxActiveS", fmt: (v) => `${v.toFixed(1)}s` },
};
const VAD_DEFAULTS = { gemini: VAD_SETTINGS, local: LOCAL_VAD_SETTINGS };
const VAD_STORAGE_KEY = { gemini: "vadSettings", local: "localVadSettings" };
let backend = DEFAULT_BACKEND;
let vadSettings = { ...VAD_SETTINGS };

init();

async function init() {
  const {
    apiKey = "",
    backend: storedBackend = DEFAULT_BACKEND,
    localServerUrl = DEFAULT_LOCAL_SERVER_URL,
    silenceGate = true,
    targetLang = DEFAULT_TARGET_LANG,
    showJp = DEFAULT_SHOW_JP,
    totalUsd = 0,
    appearance: storedAppearance,
  } = await chrome.storage.local.get([
    "apiKey",
    "backend",
    "localServerUrl",
    "silenceGate",
    "targetLang",
    "showJp",
    "totalUsd",
    "appearance",
  ]);
  if (apiKey) {
    keyInput.value = apiKey;
    keySaved.textContent = "key saved";
  }
  urlInput.value = localServerUrl;
  gateCheck.checked = silenceGate;
  langSelect.value = targetLang;
  showSelect.value = showJp ? "both" : "translation";
  renderCost(0, totalUsd);

  appearance = { ...DEFAULT_APPEARANCE, ...(storedAppearance || {}) };
  renderAppearanceControls();

  backend = storedBackend;
  renderBackend();
  await loadVadSettings();
  await renderSubtitleLog();

  const { debugLog = [] } = await chrome.storage.session.get("debugLog");
  renderLog(debugLog);

  const state = await chrome.runtime.sendMessage({ action: "GET_STATE" });
  setRunning(!!state?.running);
}

// ---- tabs ----

const tabs = [
  { btn: $("tab-btn-appearance"), panel: $("tab-appearance") },
  { btn: $("tab-btn-detection"), panel: $("tab-detection") },
  { btn: $("tab-btn-voices"), panel: $("tab-voices") },
  { btn: $("tab-btn-debug"), panel: $("tab-debug") },
];
for (const tab of tabs) {
  tab.btn.addEventListener("click", () => {
    for (const t of tabs) {
      t.btn.classList.toggle("active", t === tab);
      t.panel.hidden = t !== tab;
    }
    if (tab.panel.id === "tab-voices") voiceCommand({ type: "voices" });
  });
}

// ---- voices tab (HOLOTLLOCAL speaker names) ----

const NOT_RUNNING =
  "Not connected: pick Local pipeline and press Start first, then learn voices here.";
const SAFE_COLOR = /^#[0-9a-fA-F]{6}$/;
// A server message (learned, too short, an error) stays this long, even
// when the next update has none, so it can actually be read.
const MESSAGE_HOLD_MS = 20000;
let heldMessage = null;
let heldUntil = 0;

function setVoiceStatus(text, kind = "") {
  const el = $("voices-status");
  el.textContent = text || "";
  el.className = kind;
}

function holdMessage(text) {
  heldMessage = text;
  heldUntil = Date.now() + MESSAGE_HOLD_MS;
  setVoiceStatus(text, messageKind(text));
}

function messageKind(text) {
  if (/^Learned /.test(text)) return "done";
  if (/couldn't|unavailable|need|too short|Not connected|characters/i.test(text)) {
    return "problem";
  }
  return "";
}

// The server answers every command with a VOICES broadcast (rendered
// below); only a failure to reach it is reported here.
async function voiceCommand(command) {
  const res = await chrome.runtime.sendMessage({ action: "VOICE_COMMAND", command });
  if (!res?.ok) {
    renderLearning(null, false);
    holdMessage(
      res?.error === "Start the local backend first" ? NOT_RUNNING : res?.error || NOT_RUNNING
    );
  }
  return !!res?.ok;
}

// Progress bar + Learn button: learning, waiting for the voice model, or idle.
function renderLearning(enrolling, loading) {
  const busy = !!enrolling || loading;
  $("voice-learning").hidden = !busy;
  $("voice-learn").disabled = busy;
  $("voice-learn").textContent = busy ? "Learning…" : "Learn";
  const bar = $("voice-bar");
  if (enrolling) {
    const { name, collected, target } = enrolling;
    bar.max = target;
    bar.value = Math.min(collected, target);
    $("voice-progress").textContent =
      collected > 0
        ? `Learning ${name}: ${Math.round(collected)} / ${Math.round(target)} s of speech`
        : `Waiting for ${name} to talk… (0 / ${Math.round(target)} s)`;
  } else if (loading) {
    bar.removeAttribute("value"); // indeterminate: no progress to show yet
    $("voice-progress").textContent = "Loading the voice model…";
  }
}

function voiceListItem(v, typed) {
  const li = document.createElement("li");
  const dot = document.createElement("span");
  dot.className = "dot";
  dot.style.background = SAFE_COLOR.test(v.color || "") ? v.color : "#9ca3af";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = v.name;
  const kind = document.createElement("span");
  kind.className = "kind";
  kind.textContent = v.enrolled ? `${Math.round(v.seconds)}s` : "this session";
  li.append(dot, name, kind);
  if (v.enrolled) {
    // Two clicks: a deleted profile is gone for good.
    const del = document.createElement("button");
    del.textContent = "Delete";
    del.addEventListener("click", () => {
      if (del.textContent === "Delete") {
        del.textContent = "Sure?";
        setTimeout(() => (del.textContent = "Delete"), 3000);
        return;
      }
      voiceCommand({ type: "delete_voice", name: v.name });
    });
    li.append(del);
  } else {
    const input = document.createElement("input");
    input.placeholder = "name";
    input.maxLength = 40;
    input.dataset.label = v.name;
    input.value = typed.get(v.name) || "";
    const save = document.createElement("button");
    save.textContent = "Save";
    save.addEventListener("click", () => {
      if (input.value.trim()) {
        voiceCommand({ type: "name_speaker", label: v.name, name: input.value.trim() });
      }
    });
    li.append(input, save);
  }
  return li;
}

function renderVoices({ available, loading = false, voices = [], enrolling, message }) {
  const list = $("voices-list");
  // The list is rebuilt on every update (a new "Speaker N", each learning
  // step): keep what the user is typing into a Save field.
  const typed = new Map(
    [...list.querySelectorAll("input[data-label]")].map((i) => [i.dataset.label, i.value])
  );
  const focused = list.contains(document.activeElement)
    ? document.activeElement.dataset.label
    : undefined;
  list.replaceChildren();
  for (const v of voices) {
    list.append(voiceListItem(v, typed));
    if (!v.enrolled && v.name === focused) list.lastChild.querySelector("input").focus();
  }
  renderLearning(enrolling, loading);
  if (message) {
    holdMessage(message);
    if (/^Learned /.test(message)) $("voice-name").value = "";
  } else if (!heldMessage || Date.now() > heldUntil) {
    heldMessage = null;
    setVoiceStatus(available && !voices.length && !enrolling ? "No voices learned yet." : "");
  }
}

function learnVoice() {
  const name = $("voice-name").value.trim();
  if (!name) {
    holdMessage("Type a name first.");
    $("voice-name").focus();
    return;
  }
  heldMessage = null;
  setVoiceStatus("");
  voiceCommand({ type: "enroll", name, seconds: 30 });
}

$("voice-learn").addEventListener("click", learnVoice);
$("voice-name").addEventListener("keydown", (e) => {
  // isComposing: Enter that confirms a Japanese IME conversion isn't a submit.
  if (e.key === "Enter" && !e.isComposing && !$("voice-learn").disabled) learnVoice();
});

$("voice-cancel").addEventListener("click", () => voiceCommand({ type: "enroll_cancel" }));

// ---- main controls ----

$("save-key").addEventListener("click", async () => {
  await chrome.storage.local.set({ apiKey: keyInput.value.trim() });
  keySaved.textContent = keyInput.value.trim() ? "key saved" : "key cleared";
});

function renderBackend() {
  backendSelect.value = backend;
  $("gemini-settings").hidden = backend !== "gemini";
  $("local-settings").hidden = backend !== "local";
}

backendSelect.addEventListener("change", async () => {
  backend = backendSelect.value;
  await chrome.storage.local.set({ backend });
  renderBackend();
  await loadVadSettings();
  if (!stopBtn.disabled) setStatus("backend change applies on the next Start");
});

$("save-url").addEventListener("click", async () => {
  const url = urlInput.value.trim() || DEFAULT_LOCAL_SERVER_URL;
  if (!/^wss?:\/\//.test(url)) {
    urlSaved.textContent = "must start with ws:// or wss://";
    return;
  }
  urlInput.value = url;
  await chrome.storage.local.set({ localServerUrl: url });
  urlSaved.textContent = "saved (applies on the next Start)";
});

langSelect.addEventListener("change", () => {
  chrome.storage.local.set({ targetLang: langSelect.value });
});

// The overlay watches storage.onChanged, so this applies live.
showSelect.addEventListener("change", () => {
  chrome.storage.local.set({ showJp: showSelect.value === "both" });
});

gateCheck.addEventListener("change", () => {
  chrome.storage.local.set({ silenceGate: gateCheck.checked });
});

startBtn.addEventListener("click", async () => {
  startBtn.disabled = true;
  setStatus("starting…");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const res = await chrome.runtime.sendMessage({
    action: "START_CAPTURE",
    tabId: tab?.id,
  });
  if (res?.ok) {
    setRunning(true);
  } else {
    setRunning(false);
    setStatus(res?.error || "failed to start", "error");
  }
});

stopBtn.addEventListener("click", async () => {
  stopBtn.disabled = true;
  await chrome.runtime.sendMessage({ action: "STOP_CAPTURE" });
  setRunning(false);
  setStatus("stopped");
});

// ---- appearance tab ----

function renderAppearanceControls() {
  for (const [id, key] of Object.entries(APPEARANCE_CONTROLS)) {
    $(id).value = appearance[key];
  }
  $("font-size-val").textContent = `${appearance.fontSizePx}px`;
  $("outline-width-val").textContent = `${appearance.outlineWidthPx}px`;
  $("bg-opacity-val").textContent = `${appearance.bgOpacity}%`;
}

for (const [id, key] of Object.entries(APPEARANCE_CONTROLS)) {
  $(id).addEventListener("input", () => {
    const el = $(id);
    appearance[key] = el.type === "range" ? Number(el.value) : el.value;
    renderAppearanceControls();
    // The overlay watches storage.onChanged, so this applies live.
    chrome.storage.local.set({ appearance });
  });
}

$("reset-appearance").addEventListener("click", () => {
  appearance = { ...DEFAULT_APPEARANCE };
  renderAppearanceControls();
  chrome.storage.local.set({ appearance });
});

// Back to centred, 10% above the bottom, on every tab.
$("reset-position").addEventListener("click", () => {
  chrome.storage.local.remove("overlayPosition");
});

// ---- detection tab ----

async function loadVadSettings() {
  const key = VAD_STORAGE_KEY[backend];
  const { [key]: stored } = await chrome.storage.local.get(key);
  vadSettings = { ...VAD_DEFAULTS[backend], ...(stored || {}) };
  renderVadControls();
}

function renderVadControls() {
  for (const [id, { key, fmt }] of Object.entries(VAD_CONTROLS)) {
    $(id).value = vadSettings[key];
    $(`${id}-val`).textContent = fmt(vadSettings[key]);
  }
}

for (const [id, { key }] of Object.entries(VAD_CONTROLS)) {
  $(id).addEventListener("input", () => {
    vadSettings[key] = Number($(id).value);
    renderVadControls();
    // background relays storage changes to the offscreen document, which
    // re-applies them to the running chunker — live, no reconnect.
    chrome.storage.local.set({ [VAD_STORAGE_KEY[backend]]: vadSettings });
  });
}

$("reset-vad").addEventListener("click", () => {
  vadSettings = { ...VAD_DEFAULTS[backend] };
  renderVadControls();
  chrome.storage.local.set({ [VAD_STORAGE_KEY[backend]]: vadSettings });
});

// ---- subtitle file ----

async function renderSubtitleLog() {
  const { subtitleLog = [] } = await chrome.storage.local.get("subtitleLog");
  $("subs-count").textContent = subtitleLog.length
    ? `${subtitleLog.length} lines`
    : "no lines yet";
  $("download-srt").disabled = subtitleLog.length === 0;
}

$("download-srt").addEventListener("click", async () => {
  const {
    subtitleLog = [],
    subtitleLogStartedAt = Date.now(),
    showJp = DEFAULT_SHOW_JP,
  } = await chrome.storage.local.get([
    "subtitleLog",
    "subtitleLogStartedAt",
    "showJp",
  ]);
  const srt = buildSrt(subtitleLog, { translationOnly: !showJp });
  // BOM: Windows players otherwise misread UTF-8 Japanese/Thai.
  const blob = new Blob(["\ufeff" + srt], {
    type: "application/x-subrip",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = srtFilename(subtitleLogStartedAt);
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

// Lines arrive while the popup is open; Start clears the log.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.subtitleLog) renderSubtitleLog();
});

// ---- debug tab ----

$("clear-log").addEventListener("click", async () => {
  await chrome.storage.session.set({ debugLog: [] });
  renderLog([]);
});

function renderLog(lines) {
  logEl.textContent = lines.length ? lines.join("\n") : "(no events yet)";
  logEl.scrollTop = logEl.scrollHeight;
}

function appendLogLine(line) {
  if (logEl.textContent === "(no events yet)") logEl.textContent = "";
  logEl.textContent +=
    (logEl.textContent ? "\n" : "") +
    `${new Date().toLocaleTimeString()}  ${line}`;
  logEl.scrollTop = logEl.scrollHeight;
}

// ---- live updates from offscreen/background ----

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.action === "STATUS_UPDATE") {
    const { status, message } = msg.payload || {};
    setStatus(message ? `${status}: ${message}` : status, status);
    appendLogLine(`status: ${status}${message ? ` — ${message}` : ""}`);
    if (status === "error" || status === "stopped") {
      setRunning(false);
      renderLearning(null, false); // the server forgets learning on reconnect
    }
  } else if (msg?.action === "COST_UPDATE") {
    renderCost(
      msg.payload?.sessionUsd,
      msg.payload?.totalUsd,
      msg.payload?.audioSeconds,
      msg.payload?.wallSeconds
    );
  } else if (msg?.action === "DEBUG_LOG") {
    appendLogLine(msg.payload?.line || "");
  } else if (msg?.action === "VOICES") {
    renderVoices(msg.payload || {});
  }
});

function setRunning(running) {
  startBtn.disabled = running;
  stopBtn.disabled = !running;
  if (running && !statusEl.textContent) setStatus("running");
}

function setStatus(text, cls = "") {
  statusEl.textContent = text || "";
  statusEl.className = cls === "connected" || cls === "error" ? cls : "";
}

function renderCost(sessionUsd = 0, totalUsd = 0, audioSeconds, wallSeconds) {
  costEl.textContent =
    `this session $${(sessionUsd || 0).toFixed(3)} / ` +
    `total $${(totalUsd || 0).toFixed(3)}`;
  costDetailEl.textContent =
    audioSeconds !== undefined
      ? `${Math.round(audioSeconds)}s audio sent in ${wallSeconds ?? 0}s wall-clock`
      : "";
}
