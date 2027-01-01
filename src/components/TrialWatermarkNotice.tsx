import { PLANS_URL } from "@/lib/trialMark";

/** Tells trial users about the watermark, beside the video and never on it. */
export default function TrialWatermarkNotice({ live }: { live: boolean }) {
  return (
    <div className="mx-4 mt-3 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-foreground flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <span>{live ? "Trial session: your video has a watermark." : "Trial: your video will have a small watermark. With a paid plan, your next sessions won't."}</span>
      {/* A new tab, so a live session isn't cut off. */}
      <a href={PLANS_URL} target="_blank" rel="noopener" className="font-heading font-semibold text-primary underline underline-offset-2">
        {live ? "Remove watermark" : "Remove it with a plan"}
      </a>
    </div>
  );
}
