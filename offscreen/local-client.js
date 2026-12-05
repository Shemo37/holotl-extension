// WebSocket client for the HOLOTLLOCAL pipeline server: HoloLiveTL run
// headless on the user's own GPU (kotoba-whisper ASR + filters + FuguMT /
// DeepL / Ollama). The wire protocol is defined in that repo's server.py:
//   → JSON    {type:"hello", target_lang:"en"|"th"} on open, and again
//             to switch language (Thai needs the server's Ollama engine)
//   → JSON    voice commands: {type:"voices"|"enroll"|"enroll_cancel"|
//             "name_speaker"|"delete_voice", ...} (speaker names)
//   → binary  one whole utterance: 4-byte little-endian uint32 utterance
//             id, then PCM16 little-endian mono 16 kHz
//   ← JSON    {type:"status", status:"loading"|"ready", message}
//             {type:"subtitle", id, utterance_id, jp, en, confidence}
//             {type:"speaker", utterance_id, name, color, score}
//             {type:"voices", available, loading, voices, enrolling, message}
//             {type:"error", message}   fatal; the server exits after it
//
// Whisper decodes whole utterances, so unlike the Gemini Live path nothing
// streams mid-sentence: offscreen.js buffers each VAD window and sends it
// with sendUtterance() when the window closes.

// Close code the server uses when a newer connection displaces this one.
export const CLOSE_REPLACED = 4001;

// Voice commands the server understands (popup → Voices tab).
export const VOICE_COMMANDS = [
  "voices",
  "enroll",
  "enroll_cancel",
  "name_speaker",
  "delete_voice",
];

export class LocalPipelineClient {
  /**
   * @param {object} opts
   * @param {string} opts.url                    e.g. "ws://127.0.0.1:8765"
   * @param {string} [opts.targetLang]           "en" (default) or "th"
   * @param {number} opts.reconnectDelayMs
   * @param {number} opts.maxConsecutiveFailures connection attempts that never
   *   open, in a row, before giving up with an "error" status
   * @param {(sub: {jp: string, en: string, utteranceId: ?number}) => void}
   *   opts.onSubtitleUpdate  utteranceId echoes sendUtterance's id (null
   *   from servers that predate it)
   * @param {(s: {utteranceId: ?number, name: ?string, color: ?string,
   *   score: ?number}) => void} [opts.onSpeaker]  who said a line; follows
   *   its subtitle (name null = unlabeled)
   * @param {(v: object) => void} [opts.onVoices]  voice list / enrollment
   * @param {(status: string, message?: string) => void} opts.onStatusChange
   * @param {(line: string) => void} [opts.onDebug]
   * @param {typeof WebSocket} [opts.WebSocketImpl]  injectable for tests
   */
  constructor(opts) {
    this.url = opts.url;
    this.targetLang = opts.targetLang || "en";
    this.reconnectDelayMs = opts.reconnectDelayMs ?? 500;
    this.maxConsecutiveFailures = opts.maxConsecutiveFailures ?? 10;
    this.onSubtitleUpdate = opts.onSubtitleUpdate || (() => {});
    this.onSpeaker = opts.onSpeaker || (() => {});
    this.onVoices = opts.onVoices || (() => {});
    this.onStatusChange = opts.onStatusChange || (() => {});
    this.onDebug = opts.onDebug || (() => {});
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;

    this.ws = null;
    this.intentionalClose = false;
    this.consecutiveFailures = 0;
    this._reconnectTimer = null;
    this._opened = false;
    this.ready = false;
  }

  connect() {
    if (this.intentionalClose) return;
    this._opened = false;
    this.ready = false;
    this.onStatusChange(
      this.consecutiveFailures > 0 ? "reconnecting" : "connecting"
    );

    let ws;
    try {
      ws = new this.WebSocketImpl(this.url);
    } catch (e) {
      // Malformed URL: retrying can't help.
      this._fail(`Bad local server URL "${this.url}": ${e.message}`);
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (ws !== this.ws) return;
      this._opened = true;
      this.consecutiveFailures = 0;
      this.onDebug(`local pipeline socket open (${this.url})`);
      this._sendHello();
    };

    ws.onmessage = (event) => {
      if (ws !== this.ws) return;
      this._handleMessage(event.data);
    };

    ws.onerror = () => {
      /* the paired close event carries the code */
    };

    ws.onclose = (event) => {
      if (ws !== this.ws) return;
      this.ready = false;
      if (this.intentionalClose) {
        this.onStatusChange("stopped");
        return;
      }
      if (event.code === CLOSE_REPLACED) {
        this._fail(
          "Another client connected to the local pipeline server and took " +
            "it over. Stop the other one, then Start again."
        );
        return;
      }
      if (!this._opened) this.consecutiveFailures++;
      this.onDebug(
        `local pipeline socket closed (code ${event.code}` +
          (event.reason ? `, reason "${event.reason}"` : "") +
          `), reconnecting in ${this.reconnectDelayMs}ms`
      );
      if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
        this._fail(
          `Local pipeline server not reachable at ${this.url}. Start ` +
            "HOLOTLLOCAL (StartServer.bat or python server.py), wait for " +
            '"Pipeline ready", then Start again.'
        );
        return;
      }
      this.onStatusChange("reconnecting");
      this._reconnectTimer = setTimeout(
        () => this.connect(),
        this.reconnectDelayMs
      );
    };
  }

  _handleMessage(data) {
    if (typeof data !== "string") {
      this.onDebug("local pipeline sent an unexpected binary frame (ignored)");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      this.onDebug(`local pipeline sent non-JSON: ${data.slice(0, 120)}`);
      return;
    }
    switch (msg.type) {
      case "status":
        this.ready = msg.status === "ready";
        if (this.ready) {
          this.onDebug(`local pipeline ready (${msg.message || "?"})`);
          this.onStatusChange("connected", msg.message);
        } else {
          // Models still loading; audio sent now would be dropped server-side.
          this.onStatusChange("connecting", msg.message);
        }
        return;
      case "subtitle":
        this.onSubtitleUpdate({
          jp: msg.jp || "",
          en: msg.en || "",
          utteranceId: Number.isInteger(msg.utterance_id) ? msg.utterance_id : null,
        });
        return;
      case "speaker":
        this.onSpeaker({
          utteranceId: Number.isInteger(msg.utterance_id) ? msg.utterance_id : null,
          name: typeof msg.name === "string" && msg.name ? msg.name : null,
          color: typeof msg.color === "string" ? msg.color : null,
          score: typeof msg.score === "number" ? msg.score : null,
        });
        return;
      case "voices":
        this.onVoices({
          available: msg.available !== false,
          loading: msg.loading === true, // voice model loading after Learn
          voices: Array.isArray(msg.voices) ? msg.voices : [],
          enrolling: msg.enrolling || null,
          message: msg.message || null,
        });
        return;
      case "error":
        this._fail(`Local pipeline: ${msg.message}`);
        return;
      default:
        this.onDebug(`local pipeline sent unknown type "${msg.type}"`);
    }
  }

  /** Send one whole utterance (ArrayBuffer of PCM16 LE @ 16 kHz) tagged
   * with utteranceId, which comes back on its subtitle. Returns true if
   * sent; false while disconnected or the models are loading. */
  sendUtterance(pcm16Buffer, utteranceId = 0) {
    if (!this.ready || !this.ws || this.ws.readyState !== 1 /* OPEN */) {
      return false;
    }
    const message = new Uint8Array(4 + pcm16Buffer.byteLength);
    new DataView(message.buffer).setUint32(0, utteranceId >>> 0, true);
    message.set(new Uint8Array(pcm16Buffer), 4);
    this.ws.send(message.buffer);
    return true;
  }

  /** Send a voice command ({type, ...} with type in VOICE_COMMANDS); the
   * reply arrives through onVoices. Returns false when not connected or
   * the type is unknown. */
  voiceCommand(command) {
    if (!VOICE_COMMANDS.includes(command?.type)) return false;
    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return false;
    this.ws.send(JSON.stringify(command));
    return true;
  }

  /** Switch the translation language on the live session (no reconnect). */
  setTargetLang(lang) {
    this.targetLang = lang;
    this._sendHello();
  }

  _sendHello() {
    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return;
    this.ws.send(JSON.stringify({ type: "hello", target_lang: this.targetLang }));
  }

  disconnect() {
    this.intentionalClose = true;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }

  // Unrecoverable: report once and stop reconnecting.
  _fail(message) {
    this.intentionalClose = true;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    const ws = this.ws;
    this.ws = null; // its close event must not report "stopped" over this
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    this.onStatusChange("error", message);
  }
}
