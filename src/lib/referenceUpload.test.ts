import { describe, expect, it } from "vitest";
import { downscaleFactor } from "./referenceUpload";
import { MAX_LONG_EDGE } from "./referenceImageEnhance";

describe("downscaleFactor", () => {
  it("shrinks a phone photo's long edge to the cap", () => {
    expect(Math.round(4032 * downscaleFactor(3024, 4032))).toBe(MAX_LONG_EDGE);
    expect(Math.round(4000 * downscaleFactor(4000, 3000))).toBe(MAX_LONG_EDGE);
  });
  it("leaves photos at or under the cap alone", () => {
    expect(downscaleFactor(1280, 960)).toBe(1);
    expect(downscaleFactor(1024, 1024)).toBe(1);
    expect(downscaleFactor(640, 480)).toBe(1);
  });
});
