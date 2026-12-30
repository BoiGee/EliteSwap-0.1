import { describe, expect, it, vi } from "vitest";
import { TRIAL_MARK, drawTrialMark } from "./trialMark";

describe("trial watermark", () => {
  it("uses the exact text", () => expect(TRIAL_MARK).toBe("AI Generated video by Elite Toolz"));

  it.each([[480, 854], [854, 480], [1080, 1920], [1920, 1080]])("fits inside a %ix%i picture", (w, h) => {
    const ctx = {
      save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), fillText: vi.fn(),
      font: "", textBaseline: "", fillStyle: "", measureText: () => ({ width: 5000 }),
    };
    drawTrialMark(ctx as unknown as CanvasRenderingContext2D, w, h);
    const [x, y, bw, bh] = ctx.fillRect.mock.calls[0];
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x + bw).toBeLessThanOrEqual(w);
    expect(y + bh).toBeLessThanOrEqual(h);
    expect(ctx.fillText.mock.calls[0][0]).toBe(TRIAL_MARK);
    expect(ctx.fillText.mock.calls[0][3]).toBeLessThanOrEqual(w);
  });
});
