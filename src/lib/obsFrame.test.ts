import { describe, it, expect } from "vitest";
import { OBS_LONG_SIDE_COMPAT, OBS_LONG_SIDE_HD, codecFromAvcC, obsEncodePlan } from "./obsFrame";

describe("obsEncodePlan", () => {
  it("keeps a 720p swap at 720p in landscape, untouched", () => {
    expect(obsEncodePlan(1280, 720, "landscape", OBS_LONG_SIDE_COMPAT)).toMatchObject({ w: 1280, h: 720, fullFrame: true, codec: "avc1.42E01F" });
  });
  it("scales a 1080p swap to 720p for older OBS pages and keeps 1080p for HD ones", () => {
    expect(obsEncodePlan(1920, 1080, "landscape", OBS_LONG_SIDE_COMPAT)).toMatchObject({ w: 1280, h: 720, fullFrame: true });
    expect(obsEncodePlan(1920, 1080, "landscape", OBS_LONG_SIDE_HD)).toMatchObject({ w: 1920, h: 1080, codec: "avc1.42E028" });
  });
  it("crops the centre 9:16 of a landscape swap for portrait, at full height", () => {
    const p = obsEncodePlan(1280, 720, "portrait", OBS_LONG_SIDE_COMPAT);
    expect(p).toMatchObject({ w: 406, h: 720, sw: 405, sh: 720, sx: 438, sy: 0, fullFrame: false });
    expect(obsEncodePlan(1920, 1080, "portrait", OBS_LONG_SIDE_HD)).toMatchObject({ w: 608, h: 1080, fullFrame: false });
  });
  it("sends a phone's portrait swap whole", () => {
    expect(obsEncodePlan(720, 1280, "portrait", OBS_LONG_SIDE_COMPAT)).toMatchObject({ w: 720, h: 1280, fullFrame: true });
  });
  it("treats 854×480 as 16:9", () => {
    expect(obsEncodePlan(854, 480, "landscape", OBS_LONG_SIDE_COMPAT)).toMatchObject({ w: 854, h: 480, fullFrame: true });
  });
  it("scales bitrate with picture size", () => {
    expect(obsEncodePlan(1280, 720, "landscape", OBS_LONG_SIDE_COMPAT).bitrate).toBe(1_990_656);
    expect(obsEncodePlan(1920, 1080, "landscape", OBS_LONG_SIDE_HD).bitrate).toBe(4_478_976);
    expect(obsEncodePlan(1280, 720, "portrait", OBS_LONG_SIDE_COMPAT).bitrate).toBe(1_200_000);
  });
});

describe("codecFromAvcC", () => {
  it("reads profile, constraints and level", () => {
    expect(codecFromAvcC(new Uint8Array([1, 0x42, 0xe0, 0x28, 0xff]))).toBe("avc1.42E028");
    expect(codecFromAvcC(new Uint8Array([1, 0x64, 0x00, 0x1f]))).toBe("avc1.64001F");
  });
  it("falls back for anything else", () => {
    expect(codecFromAvcC(new Uint8Array([0, 1]))).toBe("avc1.42E01F");
  });
});
