import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import TrialWatermarkNotice from "./TrialWatermarkNotice";
import { isTrialLabel } from "@/lib/trialMark";

it("links to the plans in a new tab, before and during a session", () => {
  const { rerender } = render(<TrialWatermarkNotice live={false} />);
  for (const [live, name] of [[false, "Remove it with a plan"], [true, "Remove watermark"]] as const) {
    rerender(<TrialWatermarkNotice live={live} />);
    const link = screen.getByRole("link", { name });
    expect(link).toHaveAttribute("href", "/dashboard?topup=1");
    expect(link).toHaveAttribute("target", "_blank");
  }
});

it("knows trial keys by their label, like the database", () => {
  for (const label of ["Trial Key", "trial", "Free trial 3"]) expect(isTrialLabel(label)).toBe(true);
  for (const label of ["Basic", "Plan after trial", "", null, undefined]) expect(isTrialLabel(label)).toBe(false);
});
