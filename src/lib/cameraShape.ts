// Shapes a computer's webcam before it reaches the swap, so portrait mode is made by the AI
// itself instead of being cut out of a landscape picture. The swapped output follows the shape
// of the camera it is fed (phones held upright already get portrait this way).
//
// Measured in Chrome with fake 480p / 720p / 1080p webcams:
// - plain width/height requests never give 9:16: a 720p webcam asked for 720x1280 returns
//   720x720, a 1080p one 720x1080;
// - an exact 9:16 aspect ratio with crop-and-scale does: 405x720 from 720p, 608x1080 from
//   1080p, 270x480 from 480p (Chrome crops the sides; it never upscales).
// Firefox and Safari may refuse the crop. The result is checked, and a camera that stays
// landscape is put back as it was, so the studio's own crop still applies.

export type CameraShape = "landscape" | "portrait";

/** The SDK's default camera profile (1280x720, any aspect): what landscape always used. */
const LANDSCAPE: Record<string, unknown> = { width: 1280, height: 720, aspectRatio: undefined, resizeMode: undefined };
const PORTRAIT: Record<string, unknown> = {
  width: { ideal: 720 },
  height: { ideal: 1280 },
  aspectRatio: { exact: 9 / 16 },
  resizeMode: "crop-and-scale",
};

/**
 * Keys for the video SDK's setCameraCapturerConfiguration(). The SDK merges them into its
 * camera profile and applies that to the live camera with applyConstraints, so undefined keys
 * clear what portrait set. frameRate is left alone: the SDK also copies it into the encoder
 * settings, where it must stay a plain number.
 */
export function cameraShapeConstraints(shape: CameraShape): Record<string, unknown> {
  return { ...(shape === "portrait" ? PORTRAIT : LANDSCAPE) };
}

export function shapeOf(settings: { width?: number; height?: number }): CameraShape | null {
  const { width, height } = settings;
  if (!width || !height) return null;
  return height > width ? "portrait" : "landscape";
}

export interface ShapeableEngine {
  setCameraCapturerConfiguration(config: Record<string, unknown>): Promise<unknown>;
  getVideoTrack(options: { streamType: number }): Promise<MediaStreamTrack | undefined | null>;
}

export interface CameraShapeResult {
  /** The camera now has the requested shape (or there is no camera open yet to check). */
  ok: boolean;
  width?: number;
  height?: number;
}

/**
 * Reshape the open camera and check it took. A portrait request the camera can't meet is
 * undone, so the SDK doesn't keep re-applying a constraint that fails.
 */
export async function applyCameraShape(engine: ShapeableEngine, shape: CameraShape, captureStreamType: number): Promise<CameraShapeResult> {
  try {
    await engine.setCameraCapturerConfiguration(cameraShapeConstraints(shape));
  } catch {
    return { ok: false };
  }
  const track = await engine.getVideoTrack({ streamType: captureStreamType }).catch(() => undefined);
  if (!track || track.readyState !== "live") return { ok: true };
  const settings = track.getSettings();
  const got = shapeOf(settings);
  // Landscape is the camera's own shape: nothing to undo even if a webcam reports otherwise.
  if (shape === "landscape" || got === null || got === shape) return { ok: true, width: settings.width, height: settings.height };
  try { await engine.setCameraCapturerConfiguration(cameraShapeConstraints("landscape")); } catch { /* noop */ }
  return { ok: false, width: settings.width, height: settings.height };
}
