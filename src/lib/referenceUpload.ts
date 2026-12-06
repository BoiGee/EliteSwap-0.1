// The reference photo travels as an inline data URI in the stream-creation request (and in a
// mid-session photo switch). Most photos already went through enhanceImage(), which caps them at
// MAX_LONG_EDGE; this is the last stop for any that didn't (gate off, scoring failed, or an
// enhance error that fell back to the original file), so a full-size phone photo never goes out.
import { JPEG_QUALITY, MAX_LONG_EDGE } from "./referenceImageEnhance";

/** Files at or under this size and edge are sent as they are (no second JPEG pass). */
const PASS_THROUGH_BYTES = 900 * 1024;

const readAsDataUri = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Failed to read reference image")));
    reader.onerror = () => reject(new Error("Failed to read reference image"));
    reader.readAsDataURL(blob);
  });

/** The long-edge scale to apply, 1 when the image is already small enough. */
export function downscaleFactor(width: number, height: number, maxEdge = MAX_LONG_EDGE): number {
  const long = Math.max(width, height);
  return long > maxEdge ? maxEdge / long : 1;
}

export async function referenceDataUri(file: Blob): Promise<string> {
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return readAsDataUri(file); // not decodable here; let the server judge it as before
  }
  const factor = downscaleFactor(bitmap.width, bitmap.height);
  if (factor === 1 && file.size <= PASS_THROUGH_BYTES) {
    bitmap.close();
    return readAsDataUri(file);
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * factor);
  canvas.height = Math.round(bitmap.height * factor);
  const ctx = canvas.getContext("2d");
  if (!ctx) { bitmap.close(); return readAsDataUri(file); }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", JPEG_QUALITY);
}
