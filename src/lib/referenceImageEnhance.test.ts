import { afterEach, describe, expect, it, vi } from "vitest";
import { enhanceImage, naturalPhoto } from "./referenceImageEnhance";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("naturalPhoto", () => {
  it("returns the crop as it was before the colours were changed", async () => {
    const pixels = new Uint8ClampedArray(8 * 8 * 4).map((_, i) => 100 + (i % 40));
    vi.stubGlobal("createImageBitmap", async () => ({ width: 8, height: 8, close() {} }));
    vi.stubGlobal("ImageData", class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} });
    let changed = false;
    const ctx = {
      drawImage() {}, putImageData() { changed = true; },
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: w * h === 64 ? pixels : new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    };
    vi.spyOn(document, "createElement").mockReturnValue({
      getContext: () => ctx, toBlob: (done: (b: Blob) => void) => done(new Blob([changed ? "changed!" : "natural"])),
    } as unknown as HTMLElement);
    const out = await enhanceImage(new File(["x"], "me.png"), { faceBounds: null } as never);
    expect(out.size).toBe("changed!".length);
    expect(naturalPhoto(out).size).toBe("natural".length);
  });

  it("returns a photo that wasn't enhanced as it is", () => {
    const file = new File(["x"], "me.png");
    expect(naturalPhoto(file)).toBe(file);
  });
});
