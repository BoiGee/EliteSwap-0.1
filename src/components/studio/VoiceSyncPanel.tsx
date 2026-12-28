import { useCallback, useEffect, useRef, useState } from "react";
import { AudioLines } from "lucide-react";
import { Switch } from "@/components/ui/switch";

// The swapped video reaches the screen about a second after the camera, but a voice sent straight
// from the microphone doesn't wait for it. This plays the microphone late, by the same amount,
// into a device the user picks: a virtual cable that their call app or OBS uses as microphone.
const KEY = "eliteswap-voice-delay-ms";
export const DEFAULT_DELAY_MS = 1100;
export const MAX_DELAY_MS = 3000;

export function readDelay(raw: string | null): number {
  const n = raw === null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= MAX_DELAY_MS ? n : DEFAULT_DELAY_MS;
}
const loadDelay = () => { try { return readDelay(localStorage.getItem(KEY)); } catch { return DEFAULT_DELAY_MS; } };

interface Running { mic: MediaStream; ctx: AudioContext; delay: DelayNode; out: HTMLAudioElement }
type Sink = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };

export function VoiceSyncPanel() {
  const [delayMs, setDelayMs] = useState(loadDelay);
  const [on, setOn] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [sink, setSink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const running = useRef<Running | null>(null);
  const attempt = useRef(0);

  const stop = useCallback(() => {
    attempt.current++;
    const r = running.current;
    running.current = null;
    r?.out.pause();
    r?.mic.getTracks().forEach((t) => t.stop());
    void r?.ctx.close().catch(() => {});
    setOn(false);
  }, []);
  useEffect(() => stop, [stop]);

  const start = async () => {
    const mine = ++attempt.current;
    setError(null);
    setOn(true);
    let mic: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
      const outputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
      if (mine !== attempt.current) { mic.getTracks().forEach((t) => t.stop()); return; }
      setDevices(outputs);
      ctx = new AudioContext({ latencyHint: "interactive" });
      const delay = ctx.createDelay(MAX_DELAY_MS / 1000 + 0.1);
      delay.delayTime.value = delayMs / 1000;
      const target = ctx.createMediaStreamDestination();
      ctx.createMediaStreamSource(mic).connect(delay).connect(target);
      const out = new Audio();
      out.srcObject = target.stream;
      running.current = { mic, ctx, delay, out };
      // Silent until a device is picked: playing into the speakers would echo.
      if (sink) await play(sink);
    } catch (e: any) {
      console.error("[VoiceSyncPanel] start failed", e);
      mic?.getTracks().forEach((t) => t.stop());
      void ctx?.close().catch(() => {});
      if (mine !== attempt.current) return;
      stop();
      setError(e?.name === "NotAllowedError" ? "Allow the microphone in your browser, then try again." : "Couldn't start the voice delay. Check your microphone.");
    }
  };

  const play = async (id: string) => {
    const out = running.current?.out as Sink | undefined;
    if (!out) return;
    if (!out.setSinkId) { setError("This browser can't choose a sound device. Use Chrome or Edge."); return; }
    await out.setSinkId(id);
    await out.play();
  };

  const pickSink = (id: string) => {
    setSink(id);
    setError(null);
    if (!id) { running.current?.out.pause(); return; }
    play(id).catch(() => setError("That sound device can't be used. Pick another one."));
  };

  const pickDelay = (ms: number) => {
    setDelayMs(ms);
    try { localStorage.setItem(KEY, String(ms)); } catch { /* noop */ }
    const r = running.current;
    r?.delay.delayTime.setTargetAtTime(ms / 1000, r.ctx.currentTime, 0.05);
  };

  return (
    <div className="glass border border-border rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-heading font-semibold text-sm text-foreground/80 uppercase tracking-wider flex items-center gap-1.5">
          <AudioLines className="w-3.5 h-3.5" /> Match voice to lips
        </h2>
        <Switch checked={on} onCheckedChange={(v) => (v ? void start() : stop())} aria-label="Match voice to lips" />
      </div>
      <p className="text-xs text-muted-foreground">
        The swapped video arrives a moment after your camera. This holds your voice back so both arrive together.
      </p>
      <label className="block space-y-1 text-xs text-foreground/90">
        <span className="flex justify-between"><span>Voice delay</span><span>{(delayMs / 1000).toFixed(2)} s</span></span>
        <input type="range" min={0} max={MAX_DELAY_MS} step={50} value={delayMs} onChange={(e) => pickDelay(Number(e.target.value))} className="w-full accent-primary" />
      </label>
      {on && (
        <label className="block space-y-1 text-xs text-foreground/90">
          <span>Send the delayed voice to</span>
          <select value={sink} onChange={(e) => pickSink(e.target.value)} className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs">
            <option value="">Choose a sound device</option>
            {devices.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label || "Sound device"}</option>)}
          </select>
        </label>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
      <ul className="space-y-1 text-[11px] text-muted-foreground">
        <li>• Calls: pick a virtual audio cable here, and choose the same cable as the microphone in your call app.</li>
        <li>• OBS: you can instead set your microphone's Sync Offset to {delayMs} ms in Advanced Audio Properties.</li>
        <li>• To check it, pick your headphones and clap: move the slider until the sound meets the clap in the video.</li>
      </ul>
    </div>
  );
}
