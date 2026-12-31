import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));

import GpuCostsManager from "./GpuCostsManager";

const PRO = "NVIDIA RTX PRO 6000 Blackwell Server Edition";
const row = (o: object) => ({ id: "1", at: "2026-12-31T12:55:46Z", ended_at: "2026-12-31T12:59:11Z", user_id: "u", who: "ann@example.com", gpu: "elite-engine-1",
  gpu_type: PRO, hourly_usd: 2.69, used: true, managed: true, running: false, live_s: 205, live_usd: 0.15, total_usd: 0.64, ...o });
const data = {
  rentals: { count: 3, running: 0, total_usd: 2.23 },
  rows: [
    row({}),
    row({ id: "2", gpu_type: "NVIDIA H100 80GB HBM3", hourly_usd: 4.39, total_usd: 0.9 }),
    row({ id: "3", used: false, ended_at: null, live_s: 0, live_usd: 0, total_usd: 0.69 }),
    row({ id: "4", who: "bob@example.com", managed: false, gpu_type: null, hourly_usd: null, live_usd: null, total_usd: null }),
  ],
};
beforeEach(() => { rpc.mockReset().mockResolvedValue({ data, error: null }); });

it("shows user, GPU type and cost per session, and totals per user", async () => {
  render(<GpuCostsManager />);
  const sessions = within(await screen.findByRole("table", { name: "Cost per session" })).getAllByRole("row").slice(1);
  expect(sessions[0]).toHaveTextContent(/ann@example\.com.*RTX PRO 6000.*\$2\.69.*3m 25s.*\$0\.15.*\$0\.49.*\$0\.64/);
  expect(sessions[1]).toHaveTextContent(/H100.*\$4\.39/);
  expect(sessions[2]).toHaveTextContent("Nobody connected (asked for by ann@example.com)");
  expect(sessions[3]).toHaveTextContent("Test GPU rented by hand");
  const users = within(screen.getByRole("table", { name: "Cost per user" })).getAllByRole("row").slice(1);
  expect(users[0]).toHaveTextContent(/ann@example\.com2.*\$1\.54/);
  expect(users[2]).toHaveTextContent(/nobody connected to\$0\.69/);
});

it("filters and changes the period", async () => {
  render(<GpuCostsManager />);
  await screen.findByRole("table", { name: "Cost per session" });
  fireEvent.change(screen.getByPlaceholderText(/Filter by user/), { target: { value: "h100" } });
  expect(within(screen.getByRole("table", { name: "Cost per session" })).getAllByRole("row")).toHaveLength(2);
  fireEvent.change(screen.getByLabelText("Period"), { target: { value: "7" } });
  expect(rpc).toHaveBeenLastCalledWith("admin_gpu_costs", { p_days: 7 });
});

it("says so when it can't load", async () => {
  rpc.mockResolvedValue({ data: null, error: { message: "forbidden" } });
  render(<GpuCostsManager />);
  expect(await screen.findByText(/forbidden/)).toBeInTheDocument();
});
