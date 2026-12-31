import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => {
  const channel = { on: () => channel, subscribe: () => channel };
  return { supabase: { rpc, channel: () => channel, removeChannel: vi.fn() } };
});
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("./UserDetailDrawer", () => ({ default: () => null }));

import KeyActivityManager from "./KeyActivityManager";

const key = (key_id: string, user_email: string) => ({
  key_id, user_id: key_id, user_email, label: "Plan", assigned_at: null, expires_at: null, remaining_ms: 60000, is_active: true,
  active_session_id: null, is_trial: false, sessions_count: 3, first_session_at: null, last_activity_at: null, total_used_ms: 60000,
  handshake_burn_ms: 0, unlinked_mint_count: 0, debt_collected_ms: 0, pending_debt_ms: 0, status: "active",
});
const engines = {
  summary: { active_provider: "elite", elite_sessions: 17, elite_ms: 3_900_000, failed_starts: 35, waits: 3, gpu_start_s: 245, gpus_rented: 7, gpu_rented_ms: 7_200_000 },
  keys: {
    a: { last_engine: "elite", elite_sessions: 2, failed_starts: 4, waits: 1 },
    b: { last_engine: "vidu", elite_sessions: 0, failed_starts: 0, waits: 0 },
  },
};
let engineAnswer: unknown;
beforeEach(() => {
  toast.mockReset();
  engineAnswer = { data: engines, error: null };
  rpc.mockReset().mockImplementation(async (name: string) => {
    if (name === "admin_list_key_activity") return { data: [key("a", "ann@example.com"), key("b", "bob@example.com")], error: null };
    if (name === "admin_key_activity_engines") return engineAnswer;
    if (name === "admin_key_session_detail") return { error: null, data: {
      key: {}, debts: { collected: [], outstanding_ms: 0, outstanding_detail: [] },
      sessions: [{ id: "s", session_id: "x", started_at: "2026-12-31T12:55:41Z", first_heartbeat_at: "2026-12-31T12:55:50Z", ended_at: "2026-12-31T12:59:11Z",
        end_reason: "user_pause", billed_ms: 214000, wall_ms: 214000, reconciled_ms: 0, is_open: false, engine: "elite", gpu: "elite-engine-1" }],
      mints: [{ id: "m", minted_at: "2026-12-31T12:51:54Z", ok: false, reason: "no_shared_key_available", penalty_ms: 0 }] } };
    return { data: [], error: null };
  });
});

it("shows the engine, failed starts and turned-away tries, and filters on them", async () => {
  render(<KeyActivityManager />);
  expect(await screen.findByText("2 on Elite")).toBeInTheDocument();
  expect(screen.getByText("4 / 1")).toBeInTheDocument();
  expect(screen.getByText("4m 5s")).toBeInTheDocument();
  expect(screen.getByText("Vidu")).toBeInTheDocument();
  for (const name of ["Used Elite", "Failed or turned away"]) {
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(screen.queryByText("bob@example.com")).toBeNull());
    expect(await screen.findByText("ann@example.com")).toBeInTheDocument();
    expect(rpc).toHaveBeenLastCalledWith("admin_key_activity_engines", { p_days: 90 });
  }
  expect(rpc.mock.calls.filter(([n]) => n === "admin_list_key_activity").every(([, a]) => a.p_filter === "all")).toBe(true);
});

it("still lists the keys when the engine data fails", async () => {
  engineAnswer = { data: null, error: { message: "nope" } };
  render(<KeyActivityManager />);
  expect(await screen.findByText("ann@example.com")).toBeInTheDocument();
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: "nope" }));
});

it("names the engine, GPU and reasons in the audit", async () => {
  render(<KeyActivityManager />);
  fireEvent.click((await screen.findAllByRole("button", { name: "Audit" }))[0]);
  expect(await screen.findByText("elite-engine-1")).toBeInTheDocument();
  expect(screen.getByText("ended by the user")).toBeInTheDocument();
  expect(screen.getByText("no GPU or provider key was free")).toBeInTheDocument();
});
