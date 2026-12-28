import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke } } }));

import { useEliteRealtime } from "./useEliteRealtime";

const track = (settings = {}) => Object.assign(new EventTarget(), {
  kind: "video", muted: true, stop: vi.fn(), getSettings: () => settings, applyConstraints: vi.fn(async () => {}),
}) as any;
const camera = (settings = {}) => { const t = track(settings); return { getTracks: () => [t], getVideoTracks: () => [t], getAudioTracks: () => [t] } as any; };

class FakePeer extends EventTarget {
  static last: FakePeer;
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription: any = null;
  ontrack: any; onconnectionstatechange: any;
  close = vi.fn();
  sender: any = { getParameters: () => ({ encodings: [{}] }), setParameters: vi.fn(), replaceTrack: vi.fn() };
  constructor(readonly config: any) { super(); FakePeer.last = this; }
  tracks: any[] = [];
  channel: any = {};
  createDataChannel() { return this.channel; }
  addTrack(t: any) { this.tracks.push(t); this.sender.track ??= t; return this.sender; }
  getSenders() { return [this.sender]; }
  async createOffer() { return { type: "offer", sdp: "offer-sdp" }; }
  async setLocalDescription(d: any) { this.localDescription = d; }
  setRemoteDescription = vi.fn();
  state(s: string) { this.connectionState = s; this.onconnectionstatechange(); }
}

const getUserMedia = vi.fn();
let post: any;
const params = () => ({
  pKey: "key", sessionId: "s1", referenceImageDataUri: "data:image/png;base64,AAAA", onRemoteStream: vi.fn(), onEnded: vi.fn(),
});

beforeEach(() => {
  invoke.mockReset().mockResolvedValue({ error: null, data: {
    ok: true, client_token: "tok", connect_url: "https://w/v1/connect", ice_servers: [{ urls: "turn:x" }] } });
  getUserMedia.mockReset().mockImplementation(async () => camera());
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  vi.stubGlobal("RTCPeerConnection", FakePeer);
  vi.stubGlobal("MediaStream", class { constructor(readonly tracks: any[]) {} });
  post = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ sdp: "answer-sdp" }) }));
  vi.stubGlobal("fetch", (url: string, init?: any) =>
    url.startsWith("data:") ? Promise.resolve({ blob: async () => new Blob(["x"], { type: "image/png" }) }) : post(url, init));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("useEliteRealtime", () => {
  it("connects with the one-time token and shows video only once it arrives", async () => {
    const p = params();
    const { result } = renderHook(() => useEliteRealtime());
    await act(async () => { await result.current.connect(p); });
    expect(invoke.mock.calls[0][0]).toBe("mint-elite-session");
    expect(invoke.mock.calls[0][1].body).toEqual({ p_key: "key", p_session_id: "s1" });
    expect(FakePeer.last.config.iceServers).toEqual([{ urls: "turn:x" }]);
    const [url, init] = post.mock.calls[0];
    expect(url).toBe("https://w/v1/connect");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.body.get("sdp")).toBe("offer-sdp");
    expect(init.body.get("reference")).toBeInstanceOf(Blob);

    const remote = track();
    act(() => FakePeer.last.ontrack({ track: remote }));
    expect(p.onRemoteStream).not.toHaveBeenCalled();
    expect(result.current.connectionState).toBe("connecting");
    act(() => { remote.dispatchEvent(new Event("unmute")); });
    expect(p.onRemoteStream).toHaveBeenCalledOnce();
    expect(result.current.connectionState).toBe("connected");
  });

  const sent = (call: number) => {
    const [url, init] = post.mock.calls[call];
    return { url, auth: init.headers.Authorization, fields: Object.fromEntries([...init.body.entries()].map(([k, v]: any) => [k, v instanceof Blob ? "file" : v])) };
  };

  it("changes the photo, orientation and background of a running session, in order", async () => {
    const { result } = renderHook(() => useEliteRealtime());
    expect((await result.current.switchReference("data:x")).ok).toBe(false);
    await act(async () => { await result.current.connect(params()); });
    expect(sent(0).fields.orientation).toBe("landscape");
    await act(async () => {
      await Promise.all([
        result.current.switchReference("data:image/png;base64,BBBB"),
        result.current.setInputShape("portrait"),
        result.current.startBackground("data:image/png;base64,CCCC"),
      ]);
    });
    expect([1, 2, 3].map((i) => sent(i).fields)).toEqual(expect.arrayContaining([
      { reference: "file", orientation: "landscape" }, { reference: "file", orientation: "portrait" }, { background: "file" },
    ]));
    expect(sent(1)).toMatchObject({ url: "https://w/v1/update", auth: "Bearer tok" });
    expect(result.current.backgroundState).toBe("on");
    await act(async () => { await result.current.stopBackground(); });
    expect(sent(4).fields).toEqual({ clear_background: "true" });
    expect(result.current.backgroundState).toBe("off");

    post.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ detail: "Unsupported or damaged image." }) });
    expect(await result.current.switchReference("data:bad")).toEqual({ ok: false, message: "Unsupported or damaged image." });
  });

  it("sends the microphone and address only for Go live, and reports a lost stream", async () => {
    const p = { ...params(), rtmpUrls: ["rtmp://x/app/key"], onRelayLost: vi.fn() };
    const { result } = renderHook(() => useEliteRealtime());
    let res: any;
    await act(async () => { res = await result.current.connect(p); });
    expect(res.relaying).toBe(true);
    expect(invoke.mock.calls[0][1].body).toEqual({ p_key: "key", p_session_id: "s1", go_live: true });
    expect(sent(0).fields.live_url).toBe("rtmp://x/app/key");
    expect(FakePeer.last.tracks).toHaveLength(2);
    FakePeer.last.channel.onmessage({ data: '{"event": "live_stream_failed"}' });
    expect(p.onRelayLost).toHaveBeenCalledOnce();

    post.mockResolvedValueOnce({ ok: false, status: 422, json: async () => ({ detail: "x" }) });
    await act(async () => { await expect(result.current.connect(p)).rejects.toMatchObject({ code: "RTMP_INVALID" }); });
  });

  it("uses a phone's own picture shape", async () => {
    getUserMedia.mockResolvedValue(camera({ width: 480, height: 854 }));
    const { result } = renderHook(() => useEliteRealtime());
    await act(async () => { await result.current.connect({ ...params(), facing: "rear" }); });
    expect(sent(0).fields.orientation).toBe("portrait");
    expect(FakePeer.last.tracks).toHaveLength(1);
  });

  it("releases the camera and reports the reason when no GPU is free", async () => {
    const cam = camera();
    getUserMedia.mockResolvedValue(cam);
    invoke.mockResolvedValue({ data: null, error: { context: { json: async () => ({ code: "ELITE_BUSY", message: "The studio is busy right now." }) } } });
    const { result } = renderHook(() => useEliteRealtime());
    await act(async () => { await expect(result.current.connect(params())).rejects.toMatchObject({ code: "ELITE_BUSY" }); });
    expect(cam.getTracks()[0].stop).toHaveBeenCalled();
    expect(result.current.connectionState).toBe("disconnected");
  });

  it("survives a brief drop but ends on a lasting one", async () => {
    const p = params();
    const { result } = renderHook(() => useEliteRealtime());
    await act(async () => { await result.current.connect(p); });
    const remote = track();
    act(() => { FakePeer.last.ontrack({ track: remote }); remote.dispatchEvent(new Event("unmute")); });
    vi.useFakeTimers();
    act(() => { FakePeer.last.state("disconnected"); FakePeer.last.state("connected"); vi.advanceTimersByTime(6000); });
    expect(p.onEnded).not.toHaveBeenCalled();
    act(() => { FakePeer.last.state("disconnected"); vi.advanceTimersByTime(6000); });
    expect(p.onEnded).toHaveBeenCalledExactlyOnceWith("connection_failed");
    expect(FakePeer.last.close).toHaveBeenCalled();
  });

  it("ends as no_output when video never arrives", async () => {
    const p = params();
    const { result } = renderHook(() => useEliteRealtime());
    vi.useFakeTimers();
    await act(async () => { await result.current.connect(p); });
    act(() => { vi.advanceTimersByTime(46000); });
    expect(p.onEnded).toHaveBeenCalledExactlyOnceWith("no_output");
  });

  it("reopens the first camera when the other one is missing", async () => {
    const { result } = renderHook(() => useEliteRealtime());
    await act(async () => { await result.current.connect({ ...params(), facing: "front" }); });
    const back = camera();
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error(), { name: "NotFoundError" })).mockResolvedValueOnce(back);
    const res = await result.current.flipCamera();
    expect(res).toMatchObject({ ok: false, stream: back });
    expect(FakePeer.last.sender.replaceTrack).toHaveBeenCalledExactlyOnceWith(back.getVideoTracks()[0]);
  });
});
