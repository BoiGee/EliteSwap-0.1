import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ViduCreditRow } from "./ViduCreditPanel";

let rows: ViduCreditRow[] = [];

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({ select: () => ({ order: async () => ({ data: rows, error: null }) }) }),
    functions: { invoke: vi.fn() },
  },
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { ViduCreditBanner, ViduCreditCard } from "./ViduCreditPanel";

const row = (over: Partial<ViduCreditRow>): ViduCreditRow => ({
  account_id: "pkg:1",
  key_labels: ["5", "7a6af6e7"],
  credit_total: 10000,
  credit_remain: 7982,
  pct: 79.82,
  level: "ok",
  concurrency_limit: 5,
  current_concurrency: 1,
  credits_per_hour: 100,
  error: null,
  checked_at: "2026-12-19T21:13:22Z",
  ...over,
});

describe("ViduCreditBanner", () => {
  beforeEach(() => { rows = []; });

  it("stays hidden while every account is fine", async () => {
    rows = [row({})];
    const { container } = render(<ViduCreditBanner />);
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it("warns when an account is at 10% or less", async () => {
    rows = [row({ level: "low", credit_remain: 950, pct: 9.5 })];
    render(<ViduCreditBanner onOpen={() => {}} />);
    expect(await screen.findByText(/Studio credit low \(keys 5, 7a6af6e7\): 9% left, 950 of 10,000 credits/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View balance" })).toBeInTheDocument();
  });

  it("says when the credit is used up", async () => {
    rows = [row({ level: "empty", credit_remain: 5, pct: 0.05 })];
    render(<ViduCreditBanner />);
    expect(await screen.findByText(/Studio credit is used up .*5 credits left/)).toBeInTheDocument();
  });
});

describe("ViduCreditCard", () => {
  it("shows the balance, streaming time and pace", async () => {
    rows = [row({})];
    render(<ViduCreditCard />);
    expect(await screen.findByText("7,982")).toBeInTheDocument();
    expect(screen.getByText(/of 10,000 credits · 79% left/)).toBeInTheDocument();
    expect(screen.getByText(/≈ 2 h of streaming/)).toBeInTheDocument();
    expect(screen.getByText(/≈ 3 days at the last day's pace \(100 credits\/h\)/)).toBeInTheDocument();
    expect(screen.getByText("Streams now: 1 of 5")).toBeInTheDocument();
  });
});
