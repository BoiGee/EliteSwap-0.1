import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/hooks/use-toast", () => { const toast = vi.fn(); return { useToast: () => ({ toast }) }; });

import { EliteEngineCard } from "./EliteEngineCard";

const scaling = { enabled: false, min_spare: 1, max_workers: 2, idle_minutes: 10, fallback: true, last_error: null };
beforeEach(() => {
  rpc.mockReset().mockImplementation(async (name: string) => name === "admin_elite_status"
    ? { data: { test_admins: false, scaling, workers: [{ id: "elite-engine-1", state: "ready", last_seen_at: null }] }, error: null }
    : { data: scaling, error: null });
});

it("shows GPUs and the spending limit, and saves only when asked", async () => {
  render(<EliteEngineCard />);
  expect(await screen.findByText("elite-engine-1")).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Start and stop GPUs automatically"));
  fireEvent.change(screen.getByLabelText("Most at once"), { target: { value: "5" } });
  expect(screen.getByText(/never more than \$21\.95 an hour/)).toBeInTheDocument();
  expect(rpc.mock.calls.every(([name]) => name === "admin_elite_status")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Save GPU settings" }));
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("admin_set_elite_scaling", { p_enabled: true, p_min_spare: 1, p_max_workers: 5, p_idle_minutes: 10, p_fallback: true }));
});

it("switches the admin-only test", async () => {
  render(<EliteEngineCard />);
  await screen.findByText("elite-engine-1");
  fireEvent.click(screen.getByLabelText("Test with admin accounts only"));
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("admin_set_elite_test", { p_on: true }));
});
