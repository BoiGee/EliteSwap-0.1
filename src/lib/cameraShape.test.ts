import { describe, expect, it } from "vitest";
import { applyCameraShape, cameraShapeConstraints, shapeOf, type ShapeableEngine } from "./cameraShape";

// Mimics the video SDK: setCameraCapturerConfiguration merges keys into its camera profile
// (undefined clears a key) and applies the profile to the live camera, swallowing failures.
class FakeEngine implements ShapeableEngine {
  profile: Record<string, unknown> = { width: 1280, height: 720, frameRate: 30, maxBitrate: 2000 };
  calls: Record<string, unknown>[] = [];
  track: { readyState: string; settings: { width: number; height: number }; getSettings: () => { width: number; height: number } } | null;
  constructor(private camera: { w: number; h: number; canCrop: boolean } | null) {
    this.track = camera ? { readyState: "live", settings: { width: camera.w, height: camera.h }, getSettings: () => this.track!.settings } : null;
  }
  async setCameraCapturerConfiguration(config: Record<string, unknown>) {
    this.calls.push(config);
    this.profile = { ...this.profile, ...config };
    if (!this.track || !this.camera) return;
    const ar = this.profile.aspectRatio as { exact?: number } | undefined;
    if (ar?.exact && this.camera.canCrop) {
      const h = Math.min(this.camera.h, 1280);
      this.track.settings = { width: Math.round(h * ar.exact), height: h };
    } else if (!ar) {
      this.track.settings = { width: this.camera.w, height: this.camera.h };
    } // a browser that can't crop leaves the camera as it was (the SDK swallows the error)
  }
  async getVideoTrack() {
    return this.track as unknown as MediaStreamTrack;
  }
}

describe("cameraShapeConstraints", () => {
  it("asks for an exact 9:16 crop in portrait", () => {
    expect(cameraShapeConstraints("portrait")).toEqual({
      width: { ideal: 720 }, height: { ideal: 1280 }, aspectRatio: { exact: 9 / 16 }, resizeMode: "crop-and-scale",
    });
  });

  it("puts landscape back to the SDK default and clears what portrait set", () => {
    const c = cameraShapeConstraints("landscape");
    expect(c).toMatchObject({ width: 1280, height: 720 });
    expect("aspectRatio" in c && c.aspectRatio === undefined).toBe(true);
    expect("resizeMode" in c && c.resizeMode === undefined).toBe(true);
  });

  it("never touches frameRate (the SDK copies it into the encoder settings)", () => {
    expect("frameRate" in cameraShapeConstraints("portrait")).toBe(false);
    expect("frameRate" in cameraShapeConstraints("landscape")).toBe(false);
  });
});

describe("shapeOf", () => {
  it("reads the shape from track settings", () => {
    expect(shapeOf({ width: 405, height: 720 })).toBe("portrait");
    expect(shapeOf({ width: 1280, height: 720 })).toBe("landscape");
    expect(shapeOf({ width: 720, height: 720 })).toBe("landscape");
    expect(shapeOf({})).toBeNull();
  });
});

describe("applyCameraShape", () => {
  it("turns a 720p webcam portrait and back", async () => {
    const engine = new FakeEngine({ w: 1280, h: 720, canCrop: true });
    expect(await applyCameraShape(engine, "portrait", 0)).toEqual({ ok: true, width: 405, height: 720 });
    expect(engine.profile.frameRate).toBe(30);
    expect(await applyCameraShape(engine, "landscape", 0)).toEqual({ ok: true, width: 1280, height: 720 });
    expect(engine.profile.aspectRatio).toBeUndefined();
  });

  it("undoes portrait when the camera can't be cropped", async () => {
    const engine = new FakeEngine({ w: 1280, h: 720, canCrop: false });
    expect(await applyCameraShape(engine, "portrait", 0)).toEqual({ ok: false, width: 1280, height: 720 });
    expect(engine.calls.at(-1)).toEqual(cameraShapeConstraints("landscape"));
    expect(engine.profile.aspectRatio).toBeUndefined();
  });

  it("only stores the shape when no camera is open yet", async () => {
    const engine = new FakeEngine(null);
    expect(await applyCameraShape(engine, "portrait", 0)).toEqual({ ok: true });
    expect(engine.profile.aspectRatio).toEqual({ exact: 9 / 16 });
  });

  it("reports a failure when the SDK throws", async () => {
    const engine = new FakeEngine({ w: 1280, h: 720, canCrop: true });
    engine.setCameraCapturerConfiguration = async () => { throw new Error("not ready"); };
    expect(await applyCameraShape(engine, "portrait", 0)).toEqual({ ok: false });
  });
});
