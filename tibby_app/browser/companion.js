// Browser controls adapted from christierust/Tibby-App, commit 448906b.
import { createHttpBackend } from '../src/services/httpBackend';
import { captureBoardAudio, BOARD_AUDIO } from '../src/services/boardAudio';

(() => {
  // ---------- Settings ----------
  const DEVICE_NAME = "TIBBY_peripheral";
  // Full 128-bit UUIDs: some phone browsers (e.g. Bluefy) don't accept the short numbers
  const SERVICE_UUID = "0000180d-0000-1000-8000-00805f9b34fb";  // TIBBY service (0x180D)
  const STREAM_UUID = "00002a37-0000-1000-8000-00805f9b34fb";   // "BTN" messages (0x2A37)
  const MIN_RECORD_MS = 1000;           // ignore a "stop" press sooner than this
  const api = createHttpBackend(process.env.EXPO_PUBLIC_BACKEND_URL || "https://tibby-backend-9le6.onrender.com");
  let session, board, capture, requestId = 0;
  let controller = new AbortController();
  async function openSession(signal) {
    const [first] = await api.start(signal);
    if (!first) throw new Error("No demo encounter available.");
    const encounterToken = await api.selectEncounter(first.id, signal);
    return { encounterId: first.id, encounterToken, contextVersion: 1 };
  }

  // ---------- Elements ----------
  const $ = (id) => document.getElementById(id);
  const orb = $("orb"), orbText = $("orbText"), stateText = $("stateText"), hintText = $("hintText");
  const connectBtn = $("connectBtn"), connPill = $("connPill"), connText = $("connText");
  const errorBox = $("errorBox"), log = $("log");
  const EMPTY_TEXT = $("emptyLog").textContent;
  let run = 0;                   // goes up on Clear, so an old question can't finish into a cleared screen

  // ---------- State ----------
  let state = "idle";            // idle | recording | thinking | speaking
  let device = null, characteristic = null, wantConnected = false;
  let micStream = null, recorder = null, chunks = [], recStart = 0, recTimer = null, tickTimer = null;
  let wakeLock = null;

  function setState(s, hint) {
    state = s;
    $("source").disabled = s !== "idle" || !!device?.gatt.connected;
    orb.dataset.state = s;
    const labels = {
      idle: ["Tap to talk", "Ready"],
      recording: ["Tap to stop", "Listening..."],
      thinking: ["Thinking", "Thinking..."],
      speaking: ["Speaking", "Speaking..."],
    };
    orbText.textContent = labels[s][0];
    stateText.textContent = labels[s][1];
    orb.disabled = (s === "thinking" || s === "speaking");
    if (hint !== undefined) hintText.textContent = hint;
  }

  function setConn(mode, text) {
    $("source").disabled = mode !== "off" || state !== "idle";
    connPill.dataset.conn = mode;
    connText.textContent = text;
    connectBtn.textContent = mode === "connected" ? "Disconnect" : "Connect to TIBBY";
    const allBtn = document.getElementById("allBtn");
    if (allBtn) allBtn.hidden = mode === "connected";
  }

  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  }

  function addMsg(who, text) {
    const e = $("emptyLog"); if (e) e.remove();
    const div = document.createElement("div");
    div.className = "msg " + (who === "You" ? "you" : "tibby");
    const name = document.createElement("span");
    name.className = "who";
    name.textContent = who;
    div.appendChild(name);
    div.appendChild(document.createTextNode(text));
    log.appendChild(div);
    div.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  // ---------- Bluetooth ----------
  async function connect(all) {
    showError("");
    if (!navigator.bluetooth) {
      showError("This browser can't use Bluetooth. On iPhone, open this page in the Bluefy app. " +
        "You can still use the on-screen button.");
      return;
    }
    unlockSpeech();
    // Search the way that worked on the iPad first (by exact name). Only if the browser
    // refuses that search do we try broader ones. "Show all" lists every nearby device.
    const searches = all
      ? [{ acceptAllDevices: true, optionalServices: [SERVICE_UUID] }]
      : [
          { filters: [{ name: DEVICE_NAME }], optionalServices: [SERVICE_UUID] },
          { filters: [{ namePrefix: "TIBBY" }], optionalServices: [SERVICE_UUID] },
          { acceptAllDevices: true, optionalServices: [SERVICE_UUID] },
        ];
    let lastErr = null;
    device = null;
    for (const opts of searches) {
      try {
        device = await navigator.bluetooth.requestDevice(opts);
        break;
      } catch (e) {
        if (e && e.name === "NotFoundError") {
          // List closed or nothing picked
          showError(all
            ? "No device picked. Make sure TIBBY is on and not connected to anything else " +
              "(the laptop, nRF Connect, or the iPad's Bluetooth settings), press B2, and try again."
            : "Didn't see TIBBY? Press B2 on the board, wait 5 seconds, and try again, " +
              "or tap \"Show all Bluetooth devices\".");
          return;
        }
        lastErr = e;
      }
    }
    if (!device) {
      showError("Couldn't search for TIBBY. The phone said: " + (lastErr && lastErr.name ? lastErr.name + ": " : "") +
        (lastErr && lastErr.message ? lastErr.message : lastErr) +
        " | Check Bluetooth is on and this browser is allowed to use it (iPad: Settings > Bluefy > Bluetooth).");
      return;
    }
    wantConnected = true;
    device.addEventListener("gattserverdisconnected", onDisconnected);
    setConn("connecting", "Connecting...");
    if ($("source").value === "phone") {
      await getMic().then(releaseMic).catch(() => {});
    }
    await connectGatt();
    keepAwake();
  }

  async function connectGatt() {
    setConn("connecting", "Connecting...");
    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(SERVICE_UUID);
      if ($("source").value === "board") {
        try {
          board = await service.getCharacteristic(BOARD_AUDIO);
          await board.writeValueWithResponse(new Uint8Array([1]));
        } catch { wantConnected = false; device.gatt.disconnect(); throw new Error("Board microphone requires the dual-mic firmware."); }
      }
      characteristic = await service.getCharacteristic(STREAM_UUID);
      characteristic.addEventListener("characteristicvaluechanged", onNotify);
      await characteristic.startNotifications();
      setConn("connected", "Connected");
      if (state === "idle") hintText.textContent = "Press B1 on TIBBY (or tap the button) to start.";
      return true;
    } catch (e) {
      setConn("off", "Not connected");
      const notTibby = e && e.name === "NotFoundError";
      showError(notTibby
        ? "That device isn't TIBBY (it doesn't have TIBBY's Bluetooth service). Try again and pick another one."
        : "Couldn't connect to TIBBY: " + (e && e.name ? e.name + ": " : "") + (e && e.message ? e.message : e) +
          ". Check it's powered on and not connected to a laptop.");
      if (notTibby) { wantConnected = false; try { device.gatt.disconnect(); } catch {} }
      return false;
    }
  }

  async function onDisconnected() {
    board = null;
    capture?.cancel(); capture = null;
    if (state === "recording") { stopCapture(); clearTimeout(recTimer); clearInterval(tickTimer); setState("idle", "Recording cancelled."); }
    characteristic = null;
    if (!wantConnected) { setConn("off", "Not connected"); return; }
    for (let attempt = 1; attempt <= 5 && wantConnected; attempt++) {
      setConn("connecting", "Reconnecting...");
      await new Promise((r) => setTimeout(r, 1500 * attempt));
      if (!wantConnected) break;
      if (await connectGatt()) { showError(""); return; }
    }
    if (wantConnected) {
      setConn("off", "Not connected");
      showError("Lost TIBBY. Check its battery, then tap Connect again.");
    }
  }

  function disconnect() {
    wantConnected = false;
    try { if (device && device.gatt.connected) device.gatt.disconnect(); } catch {}
    setConn("off", "Not connected");
  }

  function onNotify(event) {
    const v = event.target.value;
    // Audio chunks are ~250 bytes; button messages are short text
    if (v.byteLength > 16) return;
    let msg = "";
    for (let i = 0; i < v.byteLength; i++) msg += String.fromCharCode(v.getUint8(i));
    msg = msg.trim().toUpperCase();
    if (msg.startsWith("BTN")) { flashButton(); onButton(); }                          // current firmware
    else if (msg.startsWith("START") && state === "idle") startRecording();   // teammate firmware
    else if (msg.startsWith("STOP") && state === "recording") stopRecording();
  }

  function flashButton() {
    connText.textContent = "B1 pressed";
    setTimeout(() => { if (connPill.dataset.conn === "connected") connText.textContent = "Connected"; }, 800);
  }

  // ---------- Button: press to start, press to stop ----------
  function onButton() {
    if (state === "idle") startRecording();
    else if (state === "recording" && Date.now() - recStart >= MIN_RECORD_MS) stopRecording();
    // presses while thinking or speaking are ignored
  }

  // ---------- Microphone ----------
  // Records the raw sound with Web Audio and builds a WAV file itself.
  // (The browser's built-in MediaRecorder often saves an EMPTY file on iPad/iPhone in-app browsers.)
  const WAV_RATE = 16000;            // what speech-to-text needs
  let audioCtx = null, pcm = [], pcmRate = 48000;

  function wakeAudio() {
    // iPads only start audio after a tap, so this runs on every tap (Connect, the circle, Test AI)
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx && audioCtx.state !== "running") audioCtx.resume();
    } catch {}
  }

  async function getMic() {
    const live = micStream && micStream.getAudioTracks().some((t) => t.readyState === "live" && !t.muted);
    if (live) return micStream;
    if (micStream) micStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    return micStream;
  }

  async function startRecording() {
    showError("");
    if ($("source").value === "board") {
      if (!board) { showError("Connect a PCB with onboard microphone firmware first."); return; }
      setState("recording", "Recording on PCB. Press B1 to finish.");
      capture = captureBoardAudio({
        progress: seconds => { hintText.textContent = seconds.toFixed(1) + "s on PCB"; },
        complete: wav => { capture = null; handleRecording(new Blob([wav])); },
        error: e => { capture = null; setState("idle", "Press B1 to retry."); showError(e.message); }
      }, (receive, fail) => {
        const ch = board;
        const listener = event => {
          const v = event.target.value;
          receive(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
        };
        ch.addEventListener("characteristicvaluechanged", listener);
        ch.startNotifications().catch(fail);
        return () => { ch.removeEventListener("characteristicvaluechanged", listener); ch.stopNotifications().catch(() => {}); };
      });
      return;
    }
    unlockSpeech();
    try {
      await getMic();
    } catch (e) {
      showError("Microphone not available: " + (e && e.message ? e.message : e) +
        ". Allow the microphone (iPad: Settings > Bluefy > Microphone), then reopen the app.");
      return;
    }
    if (!audioCtx) {
      showError("This browser can't record audio. Try updating iOS or the browser.");
      return;
    }
    if (audioCtx.state !== "running") {
      try { await audioCtx.resume(); } catch {}
    }
    if (audioCtx.state !== "running") {
      showError("The iPad paused the microphone. Tap the big circle once to wake it up, then press B1 again.");
      return;
    }
    pcm = [];
    pcmRate = audioCtx.sampleRate;
    const src = audioCtx.createMediaStreamSource(micStream);
    const proc = audioCtx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (e) => {
      if (state === "recording") pcm.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    };
    src.connect(proc);
    proc.connect(audioCtx.destination);   // needed for it to run; it outputs silence, so no echo
    recorder = { src, proc };
    recStart = Date.now();
    const max = 30;
    setState("recording", "0s · press B1 again when you're done");
    tickTimer = setInterval(() => {
      const s = Math.floor((Date.now() - recStart) / 1000);
      hintText.textContent = s + "s · press B1 again when you're done";
    }, 250);
    recTimer = setTimeout(() => { if (state === "recording") stopRecording(); }, max * 1000);
  }

  function releaseMic() {
    // Close the microphone. While it's open, iPads switch to "phone call" audio,
    // which makes the spoken answer go quiet or silent.
    if (micStream) micStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
    micStream = null;
  }

  function stopCapture() {
    if (recorder) {
      try { recorder.src.disconnect(); } catch {}
      try { recorder.proc.disconnect(); } catch {}
      recorder.proc.onaudioprocess = null;
      recorder = null;
    }
    releaseMic();
  }

  function stopRecording() {
    if (capture) return; // Board END validates the final packet before upload.
    clearTimeout(recTimer); clearInterval(tickTimer);
    setState("thinking", "Working out what you said...");
    stopCapture();
    let total = 0;
    for (const c of pcm) total += c.length;
    if (!total) {
      pcm = [];
      showError("No audio was recorded: the microphone sent nothing. Tap the big circle once to wake it, " +
        "and check Settings > Bluefy > Microphone is on.");
      setState("idle", "Press B1 to try again.");
      return;
    }
    // Join the pieces, then shrink to 16 kHz by averaging
    const ratio = pcmRate / WAV_RATE;
    const n = Math.floor(total / ratio);
    const all = new Float32Array(total);
    let o = 0;
    for (const c of pcm) { all.set(c, o); o += c.length; }
    pcm = [];
    const out = new Float32Array(n);
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * ratio), b = Math.min(total, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = a; j < b; j++) sum += all[j];
      out[i] = b > a ? sum / (b - a) : all[a];
      peak = Math.max(peak, Math.abs(out[i]));
    }
    if (peak < 0.0005) {
      showError("The microphone only heard silence. Check Settings > Bluefy > Microphone is on, " +
        "then fully close and reopen Bluefy.");
      setState("idle", "Press B1 to try again.");
      return;
    }
    handleRecording(toWav(out, WAV_RATE));
  }

  function toWav(samples, rate) {
    const v = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const text = (at, t) => { for (let i = 0; i < t.length; i++) v.setUint8(at + i, t.charCodeAt(i)); };
    text(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); text(8, "WAVE");
    text(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    text(36, "data"); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const x = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true);
    }
    return new Blob([v.buffer], { type: "audio/wav" });
  }

  // ---------- AI ----------
  async function handleRecording(blob) {
    const my = run;
    setState("thinking", "Sending recording to Tibby...");
    try {
      session ??= openSession(controller.signal).catch(error => { if (my === run) session = null; throw error; });
      const context = await session;
      if (my !== run) return;
      const result = await api.askAudio({ ...context, requestId: ++requestId }, new Uint8Array(await blob.arrayBuffer()), controller.signal, undefined, "record");
      if (my !== run) return;
      if (result.transcript) addMsg("You", result.transcript);
      addMsg(api.audioMode === "check" ? "Audio receipt" : "TIBBY", result.text);
      for (const source of result.sources) addMsg("Source", source.title + " | " + source.detail);
      await speak(result.text);
    } catch (e) { if (my === run) showError(e.message); }
    if (my === run) setState("idle", "Press B1 to ask another question.");
  }

  // ---------- Speech ----------
  // iPads/iPhones only let a page speak after a tap. Speaking a short, silent word
  // during a tap "unlocks" speech so answers can play later (after a B1 press).
  let speechWorked = false;
  function unlockSpeech() {
    wakeAudio();
    if (speechWorked || !window.speechSynthesis) return;
    try {
      try { speechSynthesis.resume(); } catch {}
      const u = new SpeechSynthesisUtterance("ready");
      u.volume = 0;
      u.rate = 2;
      speechSynthesis.speak(u);
    } catch {}
  }

  function pickVoice() {
    try {
      const voices = speechSynthesis.getVoices() || [];
      return voices.find((v) => /^en[-_]US/i.test(v.lang) && v.localService) ||
             voices.find((v) => /^en/i.test(v.lang)) || null;
    } catch { return null; }
  }

  function forSpeech(text) {
    return text
      .replace(/\\\(|\\\)|\\\[|\\\]/g, "")
      .replace(/\^2\b/g, " squared").replace(/\^3\b/g, " cubed")
      .replace(/[*_#`>|]/g, "")
      .replace(/\s+/g, " ").trim();
  }

  function speak(text, fromTap) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis) {
        showError("This browser can't speak answers out loud. The answer is shown on screen.");
        resolve(); return;
      }
      setState("speaking", "");
      releaseMic();
      // Only cancel if something is already talking: on iPads, cancel() right before
      // speak() can make the new speech silently disappear.
      if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
      try { speechSynthesis.resume(); } catch {}
      const u = new SpeechSynthesisUtterance(forSpeech(text));
      const voice = pickVoice();
      try { if (voice) u.voice = voice; } catch {}
      u.lang = (voice && voice.lang) || "en-US";
      u.rate = 1.0;
      u.volume = 1.0;
      let done = false, started = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (state === "speaking") setState("idle", "Press B1 to ask another question.");
        resolve();
      };
      u.onstart = () => { started = true; speechWorked = true; };
      u.onend = finish;
      u.onerror = finish;
      // If the iPad blocked automatic speech, say so and offer the Play button
      setTimeout(() => {
        if (!started && !done) {
          showError("The answer didn't play. Turn off Silent mode (the bell in Control Center), " +
            "turn the volume up, and tap Connect once so the iPad allows sound.");
          finish();
        }
      }, 2500);
      // Safety net: some devices never fire "end"
      setTimeout(finish, Math.max(6000, text.length * 120));
      speechSynthesis.speak(u);
    });
  }

  // ---------- Keep the screen awake while connected ----------
  async function keepAwake() {
    try {
      if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
    } catch {}
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && wantConnected) keepAwake();
  });

  // ---------- Settings ----------
  // ---------- Clear & reset ----------
  function clearAndReset() {
    run++;
    capture?.cancel(); capture = null;
    controller.abort(); controller = new AbortController(); session = null;
    void api.end().catch(() => {});
    clearTimeout(recTimer); clearInterval(tickTimer);
    stopCapture();
    pcm = [];
    try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch {}
    log.innerHTML = "";
    const p = document.createElement("p");
    p.className = "empty"; p.id = "emptyLog"; p.textContent = EMPTY_TEXT;
    log.appendChild(p);
    showError("");
    setState("idle", characteristic ? "Cleared. Press B1 to ask a question."
                                     : "Cleared. Connect to TIBBY, then press B1 to start.");
  }

  // ---------- Wire up ----------
  $("clearBtn").addEventListener("click", clearAndReset);
  connectBtn.addEventListener("click", () => {
    if (connPill.dataset.conn === "connected") disconnect(); else connect(false);
  });
  $("allBtn").addEventListener("click", () => {
    if (connPill.dataset.conn !== "connected") connect(true);
  });
  orb.addEventListener("click", () => { unlockSpeech(); if ($("source").value === "board") { hintText.textContent = "Use B1 on the PCB to record."; return; } onButton(); });


  setState("idle");
  if (!navigator.bluetooth) {
    hintText.textContent = "Bluetooth isn't available in this browser. On iPhone, use the Bluefy app.";
  }
})();
