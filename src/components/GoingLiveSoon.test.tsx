import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
const user = vi.hoisted(() => ({ id: "u1" }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user }) }));

import { ENGINE_NEEDED } from "@/lib/eliteEngine";
import GoingLiveSoon from "./GoingLiveSoon";

let state: any;
const show = () => render(<MemoryRouter initialEntries={["/dashboard"]}><GoingLiveSoon /></MemoryRouter>);
beforeEach(() => {
  sessionStorage.clear();
  state = { offered: true, state: "off", minutes: 7 };
  rpc.mockReset().mockImplementation(async (name: string) => {
    if (name === "elite_engine_request") state = { ...state, state: "starting" };
    return { data: { ...state }, error: null };
  });
});

it("asks, starts the engine and says when it is ready", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Yes, get it ready" }));
    expect(await screen.findByText(/about 7 min left/)).toBeInTheDocument();
    state = { ...state, state: "ready" };
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(await screen.findByRole("link", { name: "Open the studio" })).toBeInTheDocument();
  } finally { vi.useRealTimers(); }
});

it("asks only once, and starts nothing after a no", async () => {
  const first = show();
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  first.unmount();
  show();
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("Going live soon?")).toBeNull();
  expect(rpc).not.toHaveBeenCalledWith("elite_engine_request");
});

it("stays silent when not offered or when the check fails", async () => {
  state.offered = false;
  const first = show();
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  first.unmount();
  rpc.mockResolvedValue({ data: null, error: { message: "missing" } });
  show();
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("Going live soon?")).toBeNull();
});

it("starts an engine when Connect finds none ready", async () => {
  sessionStorage.setItem("going-live-asked-u1", "1");
  show();
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  await act(async () => { window.dispatchEvent(new Event(ENGINE_NEEDED)); });
  expect(rpc).toHaveBeenCalledWith("elite_engine_request");
  expect(await screen.findByText(/about 7 min left/)).toBeInTheDocument();
});

it("says so when no engine can be started", async () => {
  show();
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  rpc.mockResolvedValue({ data: { offered: false, state: "off", minutes: 7 }, error: null });
  await act(async () => { window.dispatchEvent(new Event(ENGINE_NEEDED)); });
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "No live engine is free right now" }));
});
