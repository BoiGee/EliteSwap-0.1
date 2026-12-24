import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  ObsConnection,
  ObsError,
  applyObsOrientation,
  isFullFrame,
  obsAuthString,
  videoSettingsFor,
  type ObsSceneItemTransform,
} from "./obsControl";

describe("videoSettingsFor", () => {
  const landscape = { baseWidth: 1920, baseHeight: 1080, outputWidth: 1280, outputHeight: 720 };
  it("turns a landscape canvas and output to portrait, keeping their sizes", () => {
    expect(videoSettingsFor(landscape, "portrait")).toEqual({ baseWidth: 1080, baseHeight: 1920, outputWidth: 720, outputHeight: 1280 });
  });
  it("does nothing when OBS already has that shape", () => {
    expect(videoSettingsFor(landscape, "landscape")).toBeNull();
  });
  it("fixes a mixed canvas/output", () => {
    expect(videoSettingsFor({ baseWidth: 1080, baseHeight: 1920, outputWidth: 1280, outputHeight: 720 }, "portrait"))
      .toEqual({ baseWidth: 1080, baseHeight: 1920, outputWidth: 720, outputHeight: 1280 });
  });
});

describe("isFullFrame", () => {
  const t = (o: Partial<ObsSceneItemTransform>): ObsSceneItemTransform => ({
    positionX: 0, positionY: 0, rotation: 0, width: 1920, height: 1080, alignment: 5,
    boundsType: "OBS_BOUNDS_NONE", boundsWidth: 0, boundsHeight: 0, ...o,
  });
  it("accepts a source filling the canvas", () => expect(isFullFrame(t({}), 1920, 1080)).toBe(true));
  it("accepts a bounded, centre-aligned item filling the canvas", () =>
    expect(isFullFrame(t({ alignment: 0, positionX: 960, positionY: 540, boundsType: "OBS_BOUNDS_SCALE_INNER", boundsWidth: 1920, boundsHeight: 1080 }), 1920, 1080)).toBe(true));
  it("leaves a picture-in-picture item alone", () =>
    expect(isFullFrame(t({ positionX: 1400, positionY: 700, width: 480, height: 270 }), 1920, 1080)).toBe(false));
  it("leaves a rotated item alone", () => expect(isFullFrame(t({ rotation: 90 }), 1920, 1080)).toBe(false));
});

// ---------------------------------------------------------------------------
// A simulated OBS: speaks the obs-websocket v5 handshake and the requests the studio uses,
// and like real OBS refuses SetVideoSettings while any output (incl. Virtual Camera) runs.
// ---------------------------------------------------------------------------
const PASSWORD = "s3cret-pass";
const SALT = "lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=";
const CHALLENGE = "+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=";

interface FakeItem { sceneItemId: number; sourceName: string; sceneItemTransform: ObsSceneItemTransform }
interface FakeState {
  video: { baseWidth: number; baseHeight: number; outputWidth: number; outputHeight: number };
  inputs: Record<string, { kind: string; settings: Record<string, unknown> }>;
  scenes: Record<string, FakeItem[]>;
  outputs: { stream: boolean; record: boolean; vcam: boolean };
  log: string[];
}
let state: FakeState;

class FakeObsSocket {
  static OPEN = 1;
  readyState = 0;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    setTimeout(() => {
      this.readyState = 1;
      this.emit({ op: 0, d: { obsWebSocketVersion: "5.6.3", rpcVersion: 1, authentication: { salt: SALT, challenge: CHALLENGE } } });
    }, 0);
  }
  private emit(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  close(code = 1000) { this.readyState = 3; setTimeout(() => this.onclose?.({ code }), 0); }
  async send(raw: string) {
    const { op, d } = JSON.parse(raw);
    if (op === 1) {
      if (d.authentication !== await obsAuthString(PASSWORD, SALT, CHALLENGE)) return this.close(4009);
      return this.emit({ op: 2, d: { negotiatedRpcVersion: 1 } });
    }
    if (op !== 6) return;
    const ok = (responseData?: unknown) => this.emit({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true, code: 100 }, responseData } });
    const fail = (code: number, comment: string) => this.emit({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: false, code, comment } } });
    const r = d.requestData ?? {};
    state.log.push(d.requestType);
    switch (d.requestType) {
      case "GetVersion": return ok({ obsVersion: "33.0.3" });
      case "GetVideoSettings": return ok({ ...state.video, fpsNumerator: 30, fpsDenominator: 1 });
      case "SetVideoSettings":
        if (state.outputs.stream || state.outputs.record || state.outputs.vcam) return fail(500, "Video settings cannot be changed while an output is active.");
        Object.assign(state.video, r);
        return ok();
      case "GetInputList":
        return ok({ inputs: Object.entries(state.inputs).filter(([, v]) => !r.inputKind || v.kind === r.inputKind).map(([inputName, v]) => ({ inputName, inputKind: v.kind })) });
      case "GetInputSettings": return ok({ inputSettings: { ...state.inputs[r.inputName].settings }, inputKind: state.inputs[r.inputName].kind });
      case "SetInputSettings": Object.assign(state.inputs[r.inputName].settings, r.inputSettings); return ok();
      case "GetSceneList": return ok({ scenes: Object.keys(state.scenes).map((sceneName) => ({ sceneName })) });
      case "GetSceneItemList": return ok({ sceneItems: state.scenes[r.sceneName].map((i) => ({ ...i, sceneItemTransform: { ...i.sceneItemTransform } })) });
      case "SetSceneItemTransform": {
        const item = state.scenes[r.sceneName].find((i) => i.sceneItemId === r.sceneItemId)!;
        Object.assign(item.sceneItemTransform, r.sceneItemTransform);
        return ok();
      }
      case "GetStreamStatus": return ok({ outputActive: state.outputs.stream });
      case "GetRecordStatus": return ok({ outputActive: state.outputs.record });
      case "GetReplayBufferStatus": return fail(604, "Replay buffer is not available.");
      case "GetVirtualCamStatus": return ok({ outputActive: state.outputs.vcam });
      case "StopVirtualCam": state.outputs.vcam = false; return ok();
      case "StartVirtualCam": state.outputs.vcam = true; return ok();
      default: return fail(204, "unknown request");
    }
  }
}

const fullFrame = (w: number, h: number): ObsSceneItemTransform => ({
  positionX: 0, positionY: 0, rotation: 0, width: w, height: h, alignment: 5, boundsType: "OBS_BOUNDS_NONE", boundsWidth: 0, boundsHeight: 0,
});

describe("applyObsOrientation (simulated OBS)", () => {
  const realWs = globalThis.WebSocket;
  beforeEach(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeObsSocket;
    state = {
      video: { baseWidth: 1920, baseHeight: 1080, outputWidth: 1280, outputHeight: 720 },
      inputs: {
        "eliteswap.online": { kind: "browser_source", settings: { url: "https://eliteswap.online/obs-output?key=k", width: 1920, height: 1080 } },
        "Chat overlay": { kind: "browser_source", settings: { url: "https://example.com/chat", width: 400, height: 600 } },
      },
      scenes: {
        Scene: [{ sceneItemId: 1, sourceName: "eliteswap.online", sceneItemTransform: fullFrame(1920, 1080) }],
        Stream: [
          { sceneItemId: 7, sourceName: "eliteswap.online", sceneItemTransform: { ...fullFrame(480, 270), positionX: 1400, positionY: 760 } },
          { sceneItemId: 8, sourceName: "Chat overlay", sceneItemTransform: fullFrame(1920, 1080) },
        ],
      },
      outputs: { stream: false, record: false, vcam: true },
      log: [],
    };
  });
  afterEach(() => { (globalThis as unknown as { WebSocket: unknown }).WebSocket = realWs; });

  it("turns OBS to portrait around a running Virtual Camera, and back", async () => {
    const conn = await ObsConnection.connect({ password: PASSWORD });
    expect(conn.obsVersion).toBe("33.0.3");

    const res = await applyObsOrientation(conn, "portrait");
    expect(res).toMatchObject({ changed: true, canvas: "1080×1920", output: "720×1280", sources: 1, virtualCamRestarted: true });
    expect(state.video).toEqual({ baseWidth: 1080, baseHeight: 1920, outputWidth: 720, outputHeight: 1280 });
    expect(state.inputs["eliteswap.online"].settings).toMatchObject({ width: 1080, height: 1920 });
    expect(state.inputs["Chat overlay"].settings).toMatchObject({ width: 400, height: 600 });
    expect(state.scenes.Scene[0].sceneItemTransform).toMatchObject({ boundsType: "OBS_BOUNDS_SCALE_INNER", boundsWidth: 1080, boundsHeight: 1920, positionX: 0, positionY: 0 });
    // A custom-layout copy of the swap and other sources keep their place.
    expect(state.scenes.Stream[0].sceneItemTransform).toMatchObject({ positionX: 1400, positionY: 760, boundsType: "OBS_BOUNDS_NONE" });
    expect(state.scenes.Stream[1].sceneItemTransform.boundsType).toBe("OBS_BOUNDS_NONE");
    expect(state.outputs.vcam).toBe(true);
    const order = state.log.filter((l) => ["StopVirtualCam", "SetVideoSettings", "StartVirtualCam"].includes(l));
    expect(order).toEqual(["StopVirtualCam", "SetVideoSettings", "StartVirtualCam"]);

    // Already portrait: nothing to do.
    expect((await applyObsOrientation(conn, "portrait")).changed).toBe(false);

    const back = await applyObsOrientation(conn, "landscape");
    expect(back).toMatchObject({ changed: true, canvas: "1920×1080", output: "1280×720" });
    expect(state.scenes.Scene[0].sceneItemTransform).toMatchObject({ boundsWidth: 1920, boundsHeight: 1080 });
    conn.close();
  });

  it("refuses while OBS is streaming, without touching anything", async () => {
    state.outputs.stream = true;
    const conn = await ObsConnection.connect({ password: PASSWORD });
    await expect(applyObsOrientation(conn, "portrait")).rejects.toMatchObject({ kind: "busy" });
    expect(state.video.baseWidth).toBe(1920);
    expect(state.outputs.vcam).toBe(true);
    conn.close();
  });

  it("asks for the source when OBS has none", async () => {
    delete state.inputs["eliteswap.online"];
    const conn = await ObsConnection.connect({ password: PASSWORD });
    await expect(applyObsOrientation(conn, "portrait")).rejects.toMatchObject({ kind: "no_source" });
    conn.close();
  });

  it("reports a wrong password", async () => {
    await expect(ObsConnection.connect({ password: "nope" })).rejects.toBeInstanceOf(ObsError);
    await expect(ObsConnection.connect({ password: "nope" })).rejects.toMatchObject({ kind: "auth" });
  });

  it("asks for the password when OBS needs one", async () => {
    await expect(ObsConnection.connect({})).rejects.toMatchObject({ kind: "auth" });
  });
});
