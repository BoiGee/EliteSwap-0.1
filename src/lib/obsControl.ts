// Controls OBS Studio through its built-in WebSocket server (obs-websocket v5, OBS 28+).
//
// Video-calling apps receive OBS's Virtual Camera, and the Virtual Camera always has the
// shape of OBS's canvas. The studio's portrait switch only changes the frames inside the
// Elite Swap browser source, so with a landscape canvas a call stayed landscape (a narrow
// portrait picture with black bars). Connected here, the studio turns OBS's canvas and the
// Elite Swap source to match its orientation, restarting the Virtual Camera around the
// change because OBS refuses video-setting changes while any output is running.
//
// Protocol: https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md

export type Orientation = "landscape" | "portrait";

export interface ObsVideoSettings {
  baseWidth: number;
  baseHeight: number;
  outputWidth: number;
  outputHeight: number;
}

export interface ObsSceneItemTransform {
  positionX: number;
  positionY: number;
  rotation: number;
  width: number;
  height: number;
  alignment: number;
  boundsType: string;
  boundsWidth: number;
  boundsHeight: number;
}

export type ObsErrorKind = "unreachable" | "auth" | "busy" | "no_source" | "request" | "timeout";

export class ObsError extends Error {
  constructor(public kind: ObsErrorKind, message: string) {
    super(message);
    this.name = "ObsError";
  }
}

const OP_HELLO = 0;
const OP_IDENTIFY = 1;
const OP_IDENTIFIED = 2;
const OP_REQUEST = 6;
const OP_REQUEST_RESPONSE = 7;
const CLOSE_AUTH_FAILED = 4009;
const EVENTS_NONE = 0;

// OBS_ALIGN_* bit flags.
const ALIGN_LEFT = 1;
const ALIGN_RIGHT = 2;
const ALIGN_TOP = 4;
const ALIGN_BOTTOM = 8;

export const OBS_DEFAULT_PORT = 4455;

export const orientationOf = (w: number, h: number): Orientation => (h > w ? "portrait" : "landscape");

async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** obs-websocket auth string: base64(sha256(base64(sha256(password + salt)) + challenge)). */
export async function obsAuthString(password: string, salt: string, challenge: string): Promise<string> {
  return sha256Base64((await sha256Base64(password + salt)) + challenge);
}

/** Canvas + output sizes turned to `target`, or null when both already have that shape. */
export function videoSettingsFor(cur: ObsVideoSettings, target: Orientation): ObsVideoSettings | null {
  const turn = (w: number, h: number) => (orientationOf(w, h) === target || w === h ? [w, h] : [h, w]);
  const [baseWidth, baseHeight] = turn(cur.baseWidth, cur.baseHeight);
  const [outputWidth, outputHeight] = turn(cur.outputWidth, cur.outputHeight);
  if (baseWidth === cur.baseWidth && outputWidth === cur.outputWidth) return null;
  return { baseWidth, baseHeight, outputWidth, outputHeight };
}

/** True when a scene item covers the whole canvas (it was fitted to the screen). Items placed
 *  in a custom layout are left alone. */
export function isFullFrame(t: ObsSceneItemTransform, canvasW: number, canvasH: number, slack = 2): boolean {
  if (Math.abs(t.rotation ?? 0) > 0.01) return false;
  const bounded = t.boundsType && t.boundsType !== "OBS_BOUNDS_NONE";
  const w = bounded ? t.boundsWidth : t.width;
  const h = bounded ? t.boundsHeight : t.height;
  const left = t.positionX - (t.alignment & ALIGN_LEFT ? 0 : t.alignment & ALIGN_RIGHT ? w : w / 2);
  const top = t.positionY - (t.alignment & ALIGN_TOP ? 0 : t.alignment & ALIGN_BOTTOM ? h : h / 2);
  return Math.abs(left) <= slack && Math.abs(top) <= slack &&
    Math.abs(w - canvasW) <= slack && Math.abs(h - canvasH) <= slack;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

interface ObsResponse {
  requestId: string;
  requestType: string;
  requestStatus: { result: boolean; code: number; comment?: string };
  responseData?: unknown;
}
interface ObsMessage {
  op: number;
  d: ObsResponse & { authentication?: { salt: string; challenge: string } };
}

export class ObsConnection {
  obsVersion: string | null = null;
  onClose: (() => void) | null = null;
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private closed = false;

  private constructor(private ws: WebSocket) {}

  /** Opens and authenticates a connection to OBS on this computer. */
  static connect(opts: { port?: number; password?: string; timeoutMs?: number }): Promise<ObsConnection> {
    const port = opts.port || OBS_DEFAULT_PORT;
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(`ws://127.0.0.1:${port}`);
      } catch {
        reject(new ObsError("unreachable", unreachableMessage));
        return;
      }
      const conn = new ObsConnection(ws);
      let identified = false;
      const timer = setTimeout(() => {
        if (identified) return;
        try { ws.close(); } catch { /* noop */ }
        reject(new ObsError("timeout", unreachableMessage));
      }, opts.timeoutMs ?? 6000);

      ws.onmessage = async (ev) => {
        let msg: ObsMessage;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.op === OP_HELLO) {
          const auth = msg.d?.authentication;
          if (auth && !opts.password) {
            clearTimeout(timer);
            try { ws.close(); } catch { /* noop */ }
            reject(new ObsError("auth", authMessage));
            return;
          }
          const authentication = auth ? await obsAuthString(opts.password!, auth.salt, auth.challenge) : undefined;
          ws.send(JSON.stringify({ op: OP_IDENTIFY, d: { rpcVersion: 1, authentication, eventSubscriptions: EVENTS_NONE } }));
        } else if (msg.op === OP_IDENTIFIED) {
          identified = true;
          clearTimeout(timer);
          try {
            const v = await conn.request<{ obsVersion: string }>("GetVersion");
            conn.obsVersion = v.obsVersion;
          } catch { /* version is only shown to the user */ }
          resolve(conn);
        } else if (msg.op === OP_REQUEST_RESPONSE) {
          conn.settle(msg.d);
        }
      };
      ws.onclose = (ev) => {
        conn.closed = true;
        for (const p of conn.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new ObsError("unreachable", "OBS closed the connection."));
        }
        conn.pending.clear();
        if (!identified) {
          clearTimeout(timer);
          reject(new ObsError(ev.code === CLOSE_AUTH_FAILED ? "auth" : "unreachable",
            ev.code === CLOSE_AUTH_FAILED ? authMessage : unreachableMessage));
        } else {
          conn.onClose?.();
        }
      };
      ws.onerror = () => { /* onclose follows with the reason */ };
    });
  }

  get isOpen() {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  request<T = Record<string, unknown>>(requestType: string, requestData?: Record<string, unknown>, timeoutMs = 8000): Promise<T> {
    if (!this.isOpen) return Promise.reject(new ObsError("unreachable", "Not connected to OBS."));
    const requestId = String(this.nextId++);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ObsError("timeout", `OBS didn't answer (${requestType}).`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws.send(JSON.stringify({ op: OP_REQUEST, d: { requestType, requestId, requestData } }));
    });
  }

  close() {
    this.onClose = null;
    try { this.ws.close(); } catch { /* noop */ }
  }

  private settle(d: ObsResponse) {
    const p = this.pending.get(d.requestId);
    if (!p) return;
    this.pending.delete(d.requestId);
    clearTimeout(p.timer);
    if (d.requestStatus?.result) p.resolve(d.responseData ?? {});
    else p.reject(new ObsError("request", `${d.requestType}: ${d.requestStatus?.comment ?? `code ${d.requestStatus?.code}`}`));
  }
}

const unreachableMessage =
  "Couldn't reach OBS on this computer. Open OBS and turn on Tools → WebSocket Server Settings → Enable WebSocket server.";
const authMessage =
  "OBS didn't accept the password. In OBS open Tools → WebSocket Server Settings → Show Connect Info and copy the Server Password.";

export interface ObsApplyResult {
  changed: boolean;
  canvas: string;
  output: string;
  sources: number;
  virtualCamRestarted: boolean;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isEliteSwapSource = (url: unknown) => typeof url === "string" && url.includes("/obs-output");

/**
 * Turns OBS to `target`: canvas and output resolution, every Elite Swap browser source, and
 * the scene items showing it full screen. Restarts the Virtual Camera around the canvas
 * change. Refuses while OBS is streaming or recording (it can't change video settings then).
 */
export async function applyObsOrientation(conn: ObsConnection, target: Orientation): Promise<ObsApplyResult> {
  const video = await conn.request<ObsVideoSettings>("GetVideoSettings");
  const next = videoSettingsFor(video, target);
  const W = next ? next.baseWidth : video.baseWidth;
  const H = next ? next.baseHeight : video.baseHeight;
  const outW = next ? next.outputWidth : video.outputWidth;
  const outH = next ? next.outputHeight : video.outputHeight;

  const { inputs } = await conn.request<{ inputs: { inputName: string }[] }>("GetInputList", { inputKind: "browser_source" });
  const ours: { name: string; width: number; height: number }[] = [];
  for (const input of inputs ?? []) {
    const { inputSettings } = await conn.request<{ inputSettings: Record<string, unknown> }>("GetInputSettings", { inputName: input.inputName });
    if (isEliteSwapSource(inputSettings?.url)) {
      ours.push({ name: input.inputName, width: Number(inputSettings.width) || 0, height: Number(inputSettings.height) || 0 });
    }
  }
  if (!ours.length) {
    throw new ObsError("no_source", "OBS has no Elite Swap source yet. Add the studio's OBS link as a Browser Source, then try again.");
  }
  const result = (changed: boolean, virtualCamRestarted: boolean): ObsApplyResult => ({
    changed, canvas: `${W}×${H}`, output: `${outW}×${outH}`, sources: ours.length, virtualCamRestarted,
  });
  if (!next && ours.every((s) => s.width === W && s.height === H)) return result(false, false);

  // Scene items showing an Elite Swap source full screen, measured on the canvas as it is now.
  const names = new Set(ours.map((s) => s.name));
  const { scenes } = await conn.request<{ scenes: { sceneName: string }[] }>("GetSceneList");
  const refit: { sceneName: string; sceneItemId: number }[] = [];
  for (const scene of scenes ?? []) {
    const { sceneItems } = await conn.request<{ sceneItems: { sceneItemId: number; sourceName: string; sceneItemTransform: ObsSceneItemTransform }[] }>(
      "GetSceneItemList", { sceneName: scene.sceneName });
    for (const item of sceneItems ?? []) {
      if (names.has(item.sourceName) && isFullFrame(item.sceneItemTransform, video.baseWidth, video.baseHeight)) {
        refit.push({ sceneName: scene.sceneName, sceneItemId: item.sceneItemId });
      }
    }
  }

  let virtualCamWasOn = false;
  if (next) {
    const [stream, record, vcam] = await Promise.all([
      conn.request<{ outputActive: boolean }>("GetStreamStatus"),
      conn.request<{ outputActive: boolean }>("GetRecordStatus"),
      conn.request<{ outputActive: boolean }>("GetVirtualCamStatus"),
    ]);
    const replay = await conn.request<{ outputActive: boolean }>("GetReplayBufferStatus").catch(() => ({ outputActive: false }));
    if (stream.outputActive || record.outputActive || replay.outputActive) {
      throw new ObsError("busy", "OBS is streaming or recording, and it can't change its canvas until that stops.");
    }
    virtualCamWasOn = vcam.outputActive;
    if (virtualCamWasOn) {
      await conn.request("StopVirtualCam");
      for (let i = 0; i < 30; i++) {
        const s = await conn.request<{ outputActive: boolean }>("GetVirtualCamStatus");
        if (!s.outputActive) break;
        await wait(100);
      }
    }
    try {
      await conn.request("SetVideoSettings", { ...next });
    } catch (e) {
      if (virtualCamWasOn) await conn.request("StartVirtualCam").catch(() => {});
      throw e;
    }
  }

  for (const s of ours) {
    await conn.request("SetInputSettings", { inputName: s.name, inputSettings: { width: W, height: H }, overlay: true });
  }
  for (const item of refit) {
    await conn.request("SetSceneItemTransform", {
      sceneName: item.sceneName,
      sceneItemId: item.sceneItemId,
      sceneItemTransform: {
        positionX: 0,
        positionY: 0,
        alignment: ALIGN_LEFT | ALIGN_TOP,
        boundsType: "OBS_BOUNDS_SCALE_INNER",
        boundsAlignment: 0,
        boundsWidth: W,
        boundsHeight: H,
      },
    });
  }
  if (virtualCamWasOn) await conn.request("StartVirtualCam");
  return result(true, virtualCamWasOn);
}
