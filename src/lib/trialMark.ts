/** Shown on every trial output, on the page and in OBS. mint-elite-session sends the same text to our own engine. */
export const TRIAL_MARK = "AI Generated video by Elite Toolz";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Draws the trial watermark into a w×h picture, lower left (where our own engine puts it). */
export function drawTrialMark(ctx: Ctx, w: number, h: number) {
  const size = Math.max(12, Math.round(Math.min(w, h) / 24));
  const pad = Math.round(size / 3);
  const margin = Math.round(size / 2);
  ctx.save();
  ctx.font = `600 ${size}px sans-serif`;
  ctx.textBaseline = "middle";
  const room = w - 2 * (margin + pad);
  const textW = Math.min(room, ctx.measureText(TRIAL_MARK).width);
  const boxH = size + 2 * pad;
  ctx.fillStyle = "rgba(0,0,0,0.55)";
  ctx.fillRect(margin, h - margin - boxH, textW + 2 * pad, boxH);
  ctx.fillStyle = "rgba(255,255,255,0.92)";
  ctx.fillText(TRIAL_MARK, margin + pad, h - margin - boxH / 2, room);
  ctx.restore();
}
