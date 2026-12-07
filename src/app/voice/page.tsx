"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Realtime voice chat against xAI's Grok Voice Agent API.
// One WebSocket, PCM16 @ 24 kHz both ways, server-side VAD decides turns,
// and we cut playback the instant the server hears the user start talking.

const RATE = 24000;
const MODEL = "grok-voice-latest";
const VOICES = ["eve", "ara", "rex", "sal", "leo", "luna", "orion", "helix", "celeste", "atlas"];

type Status = "idle" | "connecting" | "listening" | "hearing" | "thinking" | "speaking" | "error";
type Line = { id: string; who: "you" | "grok" | "tool"; text: string };

const STATUS_LABEL: Record<Status, string> = {
  idle: "Tap to talk",
  connecting: "Connecting…",
  listening: "Listening",
  hearing: "Hearing you",
  thinking: "Thinking",
  speaking: "Speaking",
  error: "Something broke",
};

// Mic capture runs in an AudioWorklet so the main thread can't stutter it.
const WORKLET = `
class Cap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2400); this.n = 0; }
  process(inputs) {
    const ch = inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice()); this.n = 0; }
    }
    return true;
  }
}
registerProcessor("cap", Cap);
`;

function toBase64PCM16(f32: Float32Array) {
  const bytes = new Uint8Array(f32.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function fromBase64PCM16(b64: string) {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    out[i] = v / 0x8000;
  }
  return out;
}

const TOOLS = [
  { type: "web_search" },
  {
    type: "function",
    name: "get_local_time",
    description: "Get the user's current local date and time.",
    parameters: { type: "object", properties: {} },
  },
];

function runTool(name: string): string {
  if (name === "get_local_time") {
    return JSON.stringify({ now: new Date().toString() });
  }
  return JSON.stringify({ error: `unknown tool ${name}` });
}

function store(k: string, v?: string) {
  try {
    if (v === undefined) return localStorage.getItem(k) ?? "";
    localStorage.setItem(k, v);
  } catch {}
  return "";
}

export default function VoicePage() {
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [voice, setVoice] = useState("eve");
  const [key, setKey] = useState("");
  const [passcode, setPasscode] = useState("");
  const [server, setServer] = useState<{ envKey: boolean; passcode: boolean } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [latency, setLatency] = useState<number | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const outRef = useRef<GainNode | null>(null);
  const micAnRef = useRef<AnalyserNode | null>(null);
  const outAnRef = useRef<AnalyserNode | null>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const cursorRef = useRef(0);
  const itemRef = useRef<{ id: string; start: number } | null>(null);
  const responseActive = useRef(false);
  const stopAt = useRef(0);
  const orbRef = useRef<HTMLDivElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setKey(store("xai-key"));
    setPasscode(store("voice-passcode"));
    setVoice(store("voice-voice") || "eve");
    fetch("/voice/token")
      .then((r) => r.json())
      .then(setServer)
      .catch(() => setServer({ envKey: false, passcode: false }));
  }, []);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: "smooth" });
  }, [lines]);

  const upsert = useCallback((id: string, who: Line["who"], text: string, append = false) => {
    setLines((ls) => {
      const i = ls.findIndex((l) => l.id === id);
      if (i === -1) return [...ls, { id, who, text }];
      const next = ls.slice();
      next[i] = { ...next[i], text: append ? next[i].text + text : text };
      return next;
    });
  }, []);

  // Drop everything queued for playback (barge-in), and tell the server how
  // much of the reply was actually heard so its context matches reality.
  const interrupt = useCallback(() => {
    const ctx = ctxRef.current;
    const ws = wsRef.current;
    for (const s of sourcesRef.current) {
      try {
        s.stop();
      } catch {}
    }
    sourcesRef.current.clear();
    if (ctx && ws && itemRef.current) {
      const heard = Math.max(0, Math.round((ctx.currentTime - itemRef.current.start) * 1000));
      ws.send(JSON.stringify({ type: "conversation.item.truncate", item_id: itemRef.current.id, content_index: 0, audio_end_ms: heard }));
    }
    if (ws && responseActive.current) ws.send(JSON.stringify({ type: "response.cancel" }));
    itemRef.current = null;
    cursorRef.current = 0;
  }, []);

  const play = useCallback((b64: string, itemId: string) => {
    const ctx = ctxRef.current;
    const out = outRef.current;
    if (!ctx || !out) return;
    const pcm = fromBase64PCM16(b64);
    const buf = ctx.createBuffer(1, pcm.length, RATE);
    buf.copyToChannel(pcm, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(out);
    const at = Math.max(ctx.currentTime + 0.02, cursorRef.current);
    if (!itemRef.current || itemRef.current.id !== itemId) itemRef.current = { id: itemId, start: at };
    src.start(at);
    cursorRef.current = at + buf.duration;
    sourcesRef.current.add(src);
    src.onended = () => {
      sourcesRef.current.delete(src);
      if (sourcesRef.current.size === 0 && !responseActive.current) {
        setStatus((s) => (s === "speaking" ? "listening" : s));
      }
    };
  }, []);

  const stop = useCallback(() => {
    wsRef.current?.close();
    wsRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    ctxRef.current?.close();
    ctxRef.current = null;
    sourcesRef.current.clear();
    itemRef.current = null;
    responseActive.current = false;
    setStatus("idle");
  }, []);

  const start = useCallback(async () => {
    setError("");
    setStatus("connecting");
    try {
      // Mic + audio graph first: both need the user gesture on iOS.
      const ctx = new AudioContext({ sampleRate: RATE });
      ctxRef.current = ctx;
      await ctx.resume();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      streamRef.current = stream;

      const tok = await fetch("/voice/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: key || undefined, passcode: passcode || undefined }),
      }).then((r) => r.json());
      if (!tok.value) throw new Error(tok.error || "Could not get a session token");

      await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" })));
      const mic = ctx.createMediaStreamSource(stream);
      const cap = new AudioWorkletNode(ctx, "cap");
      const micAn = ctx.createAnalyser();
      micAn.fftSize = 512;
      mic.connect(micAn);
      mic.connect(cap);
      micAnRef.current = micAn;

      const out = ctx.createGain();
      const outAn = ctx.createAnalyser();
      outAn.fftSize = 512;
      out.connect(outAn);
      outAn.connect(ctx.destination);
      outRef.current = out;
      outAnRef.current = outAn;

      const ws = new WebSocket(`wss://api.x.ai/v1/realtime?model=${MODEL}`, [`xai-client-secret.${tok.value}`]);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              voice,
              instructions:
                "You are Bender, Sinan's personal assistant, talking out loud. Keep replies short and conversational — one to three sentences unless asked for more. Never use markdown or lists; this is speech. Match the language the user speaks (Turkish or English).",
              turn_detection: { type: "server_vad" },
              audio: {
                input: { format: { type: "audio/pcm", rate: RATE } },
                output: { format: { type: "audio/pcm", rate: RATE } },
              },
              tools: TOOLS,
            },
          }),
        );
        cap.port.onmessage = (e) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: toBase64PCM16(e.data) }));
          }
        };
        setStatus("listening");
      };

      ws.onmessage = (e) => {
        const ev = JSON.parse(e.data);
        switch (ev.type) {
          case "input_audio_buffer.speech_started":
            interrupt();
            setStatus("hearing");
            break;
          case "input_audio_buffer.speech_stopped":
            stopAt.current = performance.now();
            setStatus("thinking");
            break;
          case "conversation.item.input_audio_transcription.completed":
          case "conversation.item.input_audio_transcription.updated":
            if (ev.transcript) upsert(ev.item_id, "you", ev.transcript);
            break;
          case "response.created":
            responseActive.current = true;
            break;
          case "response.output_audio.delta":
            if (stopAt.current) {
              setLatency(Math.round(performance.now() - stopAt.current));
              stopAt.current = 0;
            }
            setStatus("speaking");
            play(ev.delta, ev.item_id);
            break;
          case "response.output_audio_transcript.delta":
            upsert(ev.item_id, "grok", ev.delta, true);
            break;
          case "response.function_call_arguments.done": {
            upsert(ev.call_id, "tool", `${ev.name}()`);
            ws.send(
              JSON.stringify({
                type: "conversation.item.create",
                item: { type: "function_call_output", call_id: ev.call_id, output: runTool(ev.name) },
              }),
            );
            ws.send(JSON.stringify({ type: "response.create" }));
            break;
          }
          case "response.done":
            responseActive.current = false;
            if (sourcesRef.current.size === 0) setStatus((s) => (s === "thinking" || s === "speaking" ? "listening" : s));
            break;
          case "error":
            // Cancelling an already-finished response is harmless noise.
            if (!/cancel/i.test(JSON.stringify(ev.error ?? ev))) setError(ev.error?.message ?? JSON.stringify(ev));
            break;
        }
      };

      ws.onclose = (e) => {
        if (wsRef.current === ws) {
          if (e.code !== 1000 && e.code !== 1005) setError(`Connection closed (${e.code}${e.reason ? `: ${e.reason}` : ""})`);
          stop();
        }
      };
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      stop();
      setStatus("error");
    }
  }, [key, passcode, voice, interrupt, play, upsert, stop]);

  // Orb reacts to whichever side is louder.
  useEffect(() => {
    let raf = 0;
    const data = new Uint8Array(256);
    const level = (an: AnalyserNode | null) => {
      if (!an) return 0;
      an.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += ((v - 128) / 128) ** 2;
      return Math.sqrt(sum / data.length);
    };
    let smooth = 0;
    const tick = () => {
      const l = Math.min(1, Math.max(level(micAnRef.current), level(outAnRef.current)) * 4);
      smooth = smooth * 0.8 + l * 0.2;
      orbRef.current?.style.setProperty("--lvl", smooth.toFixed(3));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => stop, [stop]);

  const live = status !== "idle" && status !== "error";
  const needsKey = server && !server.envKey && !key;
  const hue = status === "speaking" ? "from-fuchsia-400 to-indigo-500" : status === "hearing" ? "from-emerald-300 to-cyan-500" : status === "thinking" ? "from-amber-300 to-rose-400" : "from-sky-300 to-indigo-500";

  return (
    <main className="flex min-h-dvh flex-col bg-neutral-950 text-neutral-100" style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
      <header className="flex items-center justify-between px-4 py-3">
        <h1 className="text-sm font-medium tracking-wide text-neutral-400">Voice · Grok realtime</h1>
        <button onClick={() => setShowSettings((s) => !s)} className="rounded-full px-3 py-1 text-sm text-neutral-400 hover:bg-neutral-800">
          {showSettings ? "Done" : "Settings"}
        </button>
      </header>

      {(showSettings || needsKey) && (
        <section className="mx-4 mb-2 space-y-3 rounded-2xl bg-neutral-900 p-4 text-sm">
          {server?.envKey && server.passcode && (
            <label className="block">
              <span className="text-neutral-400">Passcode</span>
              <input type="password" value={passcode} onChange={(e) => { setPasscode(e.target.value); store("voice-passcode", e.target.value); }} className="mt-1 w-full rounded-lg bg-neutral-800 px-3 py-2 outline-none" />
            </label>
          )}
          {!server?.envKey && (
            <label className="block">
              <span className="text-neutral-400">xAI API key (stays in this browser)</span>
              <input type="password" value={key} placeholder="xai-…" onChange={(e) => { setKey(e.target.value); store("xai-key", e.target.value); }} className="mt-1 w-full rounded-lg bg-neutral-800 px-3 py-2 outline-none" />
            </label>
          )}
          <label className="block">
            <span className="text-neutral-400">Voice (applies on next start)</span>
            <select value={voice} onChange={(e) => { setVoice(e.target.value); store("voice-voice", e.target.value); }} className="mt-1 w-full rounded-lg bg-neutral-800 px-3 py-2 outline-none">
              {VOICES.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
        </section>
      )}

      <div ref={logRef} className="flex-1 space-y-2 overflow-y-auto px-4 py-2">
        {lines.length === 0 && <p className="pt-8 text-center text-sm text-neutral-500">Just talk. Interrupt it whenever you like.</p>}
        {lines.map((l) => (
          <div key={l.id} className={l.who === "you" ? "flex justify-end" : "flex justify-start"}>
            <p className={`max-w-[85%] rounded-2xl px-3 py-2 text-[15px] leading-snug ${l.who === "you" ? "bg-sky-600/80" : l.who === "tool" ? "bg-transparent font-mono text-xs text-neutral-500" : "bg-neutral-800"}`}>{l.text}</p>
          </div>
        ))}
      </div>

      <div className="flex flex-col items-center gap-3 px-4 pb-8 pt-4">
        <button
          onClick={live ? stop : start}
          disabled={Boolean(needsKey)}
          aria-label={live ? "End conversation" : "Start conversation"}
          className="relative grid h-36 w-36 place-items-center disabled:opacity-40"
        >
          <div
            ref={orbRef}
            className={`absolute inset-0 rounded-full bg-gradient-to-br ${hue} transition-[background] duration-500 ${live ? "" : "opacity-60"} ${status === "thinking" ? "animate-pulse" : ""}`}
            style={{ transform: "scale(calc(0.8 + var(--lvl, 0) * 0.45))", filter: "blur(calc(var(--lvl, 0) * 6px))", transition: "transform 60ms linear" }}
          />
          <span className="relative text-sm font-medium text-white/90 drop-shadow">{live ? "End" : "Start"}</span>
        </button>
        <p className="text-sm text-neutral-400">
          {STATUS_LABEL[status]}
          {latency !== null && live && <span className="text-neutral-600"> · last reply {latency} ms</span>}
        </p>
        {error && <p className="max-w-md text-center text-xs text-rose-400">{error}</p>}
      </div>
    </main>
  );
}
