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

/** Said before someone pays for a trial. A plan can't clean a trial video that already exists. */
export const TRIAL_MARK_NOTE = `Trial video shows a small "${TRIAL_MARK}" watermark. Any paid plan removes it from your next sessions.`;

/** How the database recognises a trial key (mint_studio_credentials). */
export const isTrialLabel = (label: string | null | undefined) => /^(free )?trial/i.test(label ?? "");

/** The dashboard, opened at the plans. */
export const PLANS_URL = "/dashboard?topup=1";
