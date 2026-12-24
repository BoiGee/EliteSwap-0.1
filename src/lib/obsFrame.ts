// Size, crop and encoder settings for the video the studio sends to OBS over the direct (P2P)
// link. It used to be a fixed 854×480 (480×854 in portrait) whatever the stream's quality, so
// an HD or Full HD swap reached OBS, and the calls fed from it, at 480p. Now the frame keeps
// the swap's own resolution, cropped to the chosen orientation and capped on its long side.

export type Orientation = "landscape" | "portrait";

/** H.264 level 3.1 (up to 1280×720): what every OBS output page decodes. */
export const OBS_LONG_SIDE_COMPAT = 1280;
/** H.264 level 4.0 (up to 1920×1080): only for OBS pages that advertise `hd`. */
export const OBS_LONG_SIDE_HD = 1920;
export const OBS_FPS = 24;

export interface ObsEncodePlan {
  w: number;
  h: number;
  /** Source rectangle to keep (centre crop to the orientation's 16:9 or 9:16). */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** The crop is the whole frame, so the frame can go to the encoder untouched. */
  fullFrame: boolean;
  codec: string;
  bitrate: number;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function obsEncodePlan(srcW: number, srcH: number, orientation: Orientation, maxLong: number): ObsEncodePlan {
  if (!(srcW > 0 && srcH > 0)) {
    srcW = orientation === "portrait" ? 480 : 854;
    srcH = orientation === "portrait" ? 854 : 480;
  }
  const target = orientation === "portrait" ? 9 / 16 : 16 / 9;
  let sw = srcW;
  let sh = srcH;
  // Within 1% of the target shape counts as a match (e.g. 854×480 is 16:9 for this purpose).
  if (srcW / srcH > target * 1.01) sw = Math.round(srcH * target);
  else if (srcW / srcH < target / 1.01) sh = Math.round(srcW / target);
  const scale = Math.min(1, maxLong / Math.max(sw, sh));
  const w = even(sw * scale);
  const h = even(sh * scale);
  const macroblocks = Math.ceil(w / 16) * Math.ceil(h / 16);
  return {
    w,
    h,
    sx: Math.round((srcW - sw) / 2),
    sy: Math.round((srcH - sh) / 2),
    sw,
    sh,
    fullFrame: sw === srcW && sh === srcH,
    codec: macroblocks <= 3600 ? "avc1.42E01F" : "avc1.42E028",
    bitrate: Math.round(Math.min(6_000_000, Math.max(1_200_000, w * h * OBS_FPS * 0.09))),
  };
}

/** WebCodecs codec string from an avcC record (profile, constraints, level bytes). */
export function codecFromAvcC(avcC: Uint8Array): string {
  if (avcC.length < 4 || avcC[0] !== 1) return "avc1.42E01F";
  return "avc1." + [avcC[1], avcC[2], avcC[3]].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
