import { useCallback, useEffect, useRef, useState } from "react";
import { brandMessage } from "@/lib/brandMessage";
import { cameraShapeConstraints, shapeOf, type CameraShape, type CameraShapeResult } from "@/lib/cameraShape";
import { describeViduEnd, mintStudioStream, ViduSessionError, type ConnectTimings, type ViduConnectionState, type ViduConnectParams } from "@/hooks/useViduRealtime";

// Our own GPU engine. Same surface as useViduRealtime, but plain WebRTC straight to the GPU:
// mint-elite-session reserves one and returns a one-time token, then the offer and the reference
// photo are posted to it. The same token changes the photo, orientation or background while the
// session runs. The returned video has no audio; the microphone is opened only for Go live.
const CONNECT_FAILED = "Couldn't connect to the studio. Please try again.";
const CAMERA_FAILED = "Could not access your camera. Check camera permissions and try again.";
const ICE_GATHER_MS = 5000;
const ANSWER_TIMEOUT_MS = 30000;
const OUTPUT_TIMEOUT_MS = 45000;
const DROP_GRACE_MS = 5000; // "disconnected" can recover by itself
const UPDATE_FAILED = "Couldn't apply that change. Please try again.";
// The engine works at 320x576, so a bigger upload only costs the user bandwidth.
const capture = (shape: CameraShape): MediaTrackConstraints => ({
  ...(shape === "portrait" ? { width: { ideal: 480 }, height: { ideal: 854 } } : { width: { ideal: 854 }, height: { ideal: 480 } }),
  frameRate: { ideal: 24 },
});
// A webcam is cut to 9:16 for portrait (see cameraShape).
const webcam = (shape: CameraShape): MediaTrackConstraints => ({ ...cameraShapeConstraints(shape), ...capture(shape) });
const MAX_UPLOAD_BPS = 1_500_000;

type Facing = "front" | "rear";

async function openCamera(facing: Facing | undefined, shape: CameraShape): Promise<MediaStream> {
  const side = facing ? { facingMode: facing === "rear" ? "environment" : "user" } : {};
  const tries: MediaTrackConstraints[] = [
    facing ? { ...capture(shape), ...side } : webcam(shape),
    // The engine centre-crops whatever it gets, so any camera shape still works.
    { ...side },
  ];
  for (let i = 0; ; i++) {
    try {
      return await navigator.mediaDevices.getUserMedia({ video: tries[i], audio: false });
    } catch (e: any) {
      if (e?.name !== "OverconstrainedError" || i === tries.length - 1) {
        console.error("[useEliteRealtime] camera failed", e);
        throw new Error(CAMERA_FAILED);
      }
    }
  }
}

const stopStream = (s: MediaStream | null | undefined) => s?.getTracks().forEach((t) => t.stop());

function iceGathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ICE_GATHER_MS);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); }
    });
  });
}

const toBlob = async (dataUri: string) => (await fetch(dataUri)).blob();

interface Attempt {
  pc: RTCPeerConnection | null;
  camera: MediaStream | null;
  microphone: MediaStream | null;
  /** Set once connected; what an update needs. */
  session: { updateUrl: string; token: string } | null;
  reference: string;
  shape: CameraShape;
  /** Updates run one at a time, in order. */
  queue: Promise<unknown>;
  timers: Set<ReturnType<typeof setTimeout>>;
  abort: AbortController;
  closed: boolean;
}

function closeAttempt(a: Attempt | null) {
  if (!a || a.closed) return;
  a.closed = true;
  a.abort.abort();
  a.timers.forEach(clearTimeout);
  a.pc?.close();
  stopStream(a.camera);
  stopStream(a.microphone);
}

export function useEliteRealtime() {
  const [connectionState, setConnectionState] = useState<ViduConnectionState>("disconnected");
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<Attempt | null>(null);
  const timingsRef = useRef<ConnectTimings | null>(null);
  const facingRef = useRef<Facing>("front");
  const phoneRef = useRef(false);
  const inputShapeRef = useRef<CameraShape>("landscape");
  const [backgroundState, setBackgroundState] = useState<"off" | "starting" | "on">("off");

  const connect = useCallback(async (params: ViduConnectParams) => {
    closeAttempt(attemptRef.current);
    const attempt: Attempt = {
      pc: null, camera: null, microphone: null, session: null, reference: params.referenceImageDataUri,
      shape: params.facing ? "portrait" : inputShapeRef.current, queue: Promise.resolve(), timers: new Set(), abort: new AbortController(), closed: false,
    };
    attemptRef.current = attempt;
    facingRef.current = params.facing ?? "front";
    phoneRef.current = !!params.facing;
    const marks: ConnectTimings = { started: performance.now() };
    timingsRef.current = marks;
    setConnectionState("connecting");
    setBackgroundState("off");
    setError(null);

    // Ends before connect() resolves surface as its own error; later ones go to onEnded.
    let armed = false;
    let endedEarly: string | null = null;
    const end = (reason: string) => {
      if (attempt.closed) return;
      const final = marks.firstFrame || reason === "no_output" ? reason : "start_failed";
      console.warn("[useEliteRealtime] session ended:", reason);
      closeAttempt(attempt);
      endedEarly = final;
      setError(describeViduEnd(final));
      setConnectionState("disconnected");
      setBackgroundState("off");
      if (armed) params.onEnded?.(final);
    };
    const goLive = params.rtmpUrls?.[0];
    const later = (fn: () => void, ms: number) => {
      const t = setTimeout(() => { attempt.timers.delete(t); fn(); }, ms);
      attempt.timers.add(t);
      return t;
    };
    const check = () => {
      if (attempt.closed) throw new Error(endedEarly ? describeViduEnd(endedEarly) : "The session ended before it finished connecting. Please try again.");
    };

    try {
      // Camera first: a reserved GPU is held for one minute, and a permission prompt can take longer.
      const camera = await openCamera(params.facing, attempt.shape);
      if (attempt.closed) stopStream(camera);
      check();
      attempt.camera = camera;
      // The engine sends back the shape the camera gives: a phone held sideways is landscape.
      if (params.facing) attempt.shape = shapeOf(camera.getVideoTracks()[0].getSettings()) ?? "portrait";
      else if (attempt.shape !== inputShapeRef.current) attempt.shape = inputShapeRef.current;
      if (goLive && !params.cameraOnly) {
        // Without a microphone the live stream is silent, not refused.
        const microphone = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
        if (attempt.closed) stopStream(microphone);
        check();
        attempt.microphone = microphone;
      }
      marks.cameraReady = performance.now();

      const session = await mintStudioStream("mint-elite-session", {
        p_key: params.pKey, p_session_id: params.sessionId, ...(goLive ? { go_live: true } : {}),
      }, CONNECT_FAILED);
      check();
      marks.streamCreated = performance.now();

      const pc = new RTCPeerConnection({ iceServers: session.ice_servers });
      attempt.pc = pc;
      pc.ontrack = ({ track }) => {
        if (track.kind !== "video") return;
        // The track exists as soon as the answer is applied; it unmutes when video really arrives.
        const deliver = () => {
          if (attempt.closed || marks.firstFrame) return;
          marks.firstFrame = performance.now();
          params.onRemoteStream(new MediaStream([track]));
          setConnectionState("connected");
        };
        if (track.muted) track.addEventListener("unmute", deliver, { once: true });
        else deliver();
      };
      let drop: ReturnType<typeof setTimeout> | null = null;
      pc.onconnectionstatechange = () => {
        if (drop) { clearTimeout(drop); attempt.timers.delete(drop); drop = null; }
        if (pc.connectionState === "connected") marks.joined ??= performance.now();
        else if (pc.connectionState === "failed") end("connection_failed");
        else if (pc.connectionState === "disconnected") drop = later(() => end("connection_failed"), DROP_GRACE_MS);
      };
      const sender = pc.addTrack(camera.getVideoTracks()[0], camera);
      const microphone = attempt.microphone?.getAudioTracks()[0];
      if (microphone) pc.addTrack(microphone, camera);
      if (goLive) {
        pc.createDataChannel("events").onmessage = ({ data }) => {
          if (String(data).includes("live_stream_failed") && !attempt.closed) params.onRelayLost?.();
        };
      }
      await pc.setLocalDescription(await pc.createOffer());
      try {
        const p = sender.getParameters();
        if (p.encodings?.length) { p.encodings[0].maxBitrate = MAX_UPLOAD_BPS; await sender.setParameters(p); }
      } catch { /* the browser's own limit applies */ }
      await iceGathered(pc);
      check();

      const form = new FormData();
      form.append("sdp", pc.localDescription!.sdp);
      form.append("reference", await toBlob(attempt.reference), "reference");
      form.append("orientation", attempt.shape);
      if (goLive) form.append("live_url", goLive);
      const giveUp = later(() => attempt.abort.abort(), ANSWER_TIMEOUT_MS);
      const reply = await fetch(session.connect_url, {
        method: "POST", body: form, signal: attempt.abort.signal, headers: { Authorization: `Bearer ${session.client_token}` },
      });
      const answer = await reply.json().catch(() => null);
      clearTimeout(giveUp);
      attempt.timers.delete(giveUp);
      check();
      if (!reply.ok || !answer?.sdp) {
        console.error("[useEliteRealtime] connect refused", reply.status, answer?.detail);
        if (reply.status === 422) {
          throw new ViduSessionError("Your live stream couldn't start: the streaming platform didn't accept the server URL or stream key. Check them under Go live, then reconnect.", "RTMP_INVALID");
        }
        throw new Error(CONNECT_FAILED);
      }
      await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      check();
      later(() => { if (!marks.firstFrame) end("no_output"); }, OUTPUT_TIMEOUT_MS);
      attempt.session = { updateUrl: session.connect_url.replace(/\/connect$/, "/update"), token: session.client_token };
      armed = true;
      return { stream: camera as MediaStream | null, relaying: !!goLive };
    } catch (err: any) {
      const current = attemptRef.current === attempt;
      closeAttempt(attempt);
      if (current) {
        setError(brandMessage(err?.message, CONNECT_FAILED));
        setConnectionState("disconnected");
      }
      throw err;
    }
  }, []);

  // Sends one change to the running session, after any change before it.
  const update = useCallback((fill: (form: FormData, attempt: Attempt) => Promise<void> | void): Promise<{ ok: boolean; message?: string }> => {
    const attempt = attemptRef.current;
    if (!attempt?.session || attempt.closed) return Promise.resolve({ ok: false, message: "Connect first, then make this change." });
    const run = attempt.queue.then(async () => {
      try {
        const form = new FormData();
        await fill(form, attempt);
        const reply = await fetch(attempt.session!.updateUrl, {
          method: "POST", body: form, signal: attempt.abort.signal, headers: { Authorization: `Bearer ${attempt.session!.token}` },
        });
        if (reply.ok) return { ok: true as const };
        const detail = (await reply.json().catch(() => null))?.detail;
        console.error("[useEliteRealtime] update refused", reply.status, detail);
        return { ok: false as const, message: brandMessage(typeof detail === "string" ? detail : null, UPDATE_FAILED) };
      } catch {
        return { ok: false as const, message: UPDATE_FAILED };
      }
    });
    attempt.queue = run;
    return run;
  }, []);

  const switchReference = useCallback(async (imageDataUri: string) => {
    const attempt = attemptRef.current;
    const res = await update(async (form, a) => {
      form.append("reference", await toBlob(imageDataUri), "reference");
      form.append("orientation", a.shape);
    });
    if (res.ok && attempt) attempt.reference = imageDataUri;
    return res;
  }, [update]);

  // Turns the picture. A computer's webcam is reshaped too; a phone's camera turns by itself.
  const turn = useCallback(async (shape: CameraShape) => {
    const attempt = attemptRef.current;
    if (!attempt?.session || attempt.closed || attempt.shape === shape) return;
    await update(async (form, a) => {
      a.shape = shape;
      form.append("reference", await toBlob(a.reference), "reference");
      form.append("orientation", shape);
    });
  }, [update]);

  const setInputShape = useCallback(async (shape: CameraShape): Promise<CameraShapeResult> => {
    inputShapeRef.current = shape;
    const attempt = attemptRef.current;
    if (!attempt?.session || attempt.closed || attempt.shape === shape) return { ok: true };
    const track = attempt.camera?.getVideoTracks()[0];
    // If the camera refuses, the engine's own centre crop gives the shape.
    await track?.applyConstraints(webcam(shape)).catch(() => track.applyConstraints(capture(shape)).catch(() => {}));
    await turn(shape);
    return { ok: true };
  }, [turn]);

  // Phones: follow the camera when the phone is turned during a session.
  useEffect(() => {
    const onTurn = () => {
      setTimeout(() => {
        const attempt = attemptRef.current;
        const track = attempt?.camera?.getVideoTracks()[0];
        const shape = track && shapeOf(track.getSettings());
        if (shape && phoneRef.current) void turn(shape);
      }, 700);
    };
    screen.orientation?.addEventListener?.("change", onTurn);
    return () => screen.orientation?.removeEventListener?.("change", onTurn);
  }, [turn]);

  const startBackground = useCallback(async (backgroundDataUri: string, _onFallback?: (reason: string) => void) => {
    setBackgroundState("starting");
    const res = await update(async (form) => { form.append("background", await toBlob(backgroundDataUri), "background"); });
    setBackgroundState(res.ok ? "on" : "off");
    return res;
  }, [update]);

  const stopBackground = useCallback(async () => {
    const res = await update((form) => { form.append("clear_background", "true"); });
    if (res.ok || !attemptRef.current?.session) setBackgroundState("off");
  }, [update]);

  // Phones can't open both cameras at once, so the old one closes first and comes back on failure.
  const flipCamera = useCallback(async (): Promise<{ ok: true; stream: MediaStream } | { ok: false; message: string; stream?: MediaStream }> => {
    const attempt = attemptRef.current;
    const sender = attempt?.pc?.getSenders().find((s) => s.track?.kind === "video");
    if (!attempt || attempt.closed || !sender) return { ok: false, message: "Connect first, then flip the camera." };
    const before = facingRef.current;
    const use = async (facing: Facing) => {
      const camera = await openCamera(facing, attempt.shape);
      if (attempt.closed) { stopStream(camera); throw new Error("closed"); }
      attempt.camera = camera;
      await sender.replaceTrack(camera.getVideoTracks()[0]);
      facingRef.current = facing;
      return camera;
    };
    stopStream(attempt.camera);
    try {
      return { ok: true, stream: await use(before === "front" ? "rear" : "front") };
    } catch {
      stopStream(attempt.camera);
      const stream = await use(before).catch(() => undefined);
      return { ok: false, message: "This device has no other camera to switch to.", stream };
    }
  }, []);

  const disconnect = useCallback(async () => {
    closeAttempt(attemptRef.current);
    attemptRef.current = null;
    setConnectionState("disconnected");
    setBackgroundState("off");
  }, []);

  useEffect(() => {
    const close = () => closeAttempt(attemptRef.current);
    window.addEventListener("pagehide", close);
    return () => { window.removeEventListener("pagehide", close); close(); };
  }, []);

  return {
    connectionState, error, connect, disconnect, switchReference, flipCamera, setInputShape,
    getConnectTimings: () => timingsRef.current, backgroundState, startBackground, stopBackground,
  };
}
