import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DELAY_MS, readDelay, VoiceSyncPanel } from "./VoiceSyncPanel";

const stopTrack = vi.fn(), play = vi.fn(async () => {}), pause = vi.fn(), setSinkId = vi.fn(async () => {}), close = vi.fn(async () => {});
const delayTime = { value: 0, setTargetAtTime: vi.fn() };
const node = { connect: (n: unknown) => n };
const mic = { getTracks: () => [{ stop: stopTrack }] };
let getUserMedia: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  getUserMedia = vi.fn(async () => mic);
  vi.stubGlobal("navigator", { ...navigator, mediaDevices: { getUserMedia, enumerateDevices: async () => [
    { kind: "audiooutput", deviceId: "cable", label: "CABLE Input" }, { kind: "audioinput", deviceId: "m", label: "Mic" }] } });
  vi.stubGlobal("AudioContext", class {
    currentTime = 0; close = close;
    createDelay = () => ({ ...node, delayTime });
    createMediaStreamDestination = () => ({ stream: {} });
    createMediaStreamSource = () => node;
  });
  vi.stubGlobal("Audio", class { play = play; pause = pause; setSinkId = setSinkId; srcObject = null; });
});
afterEach(() => vi.unstubAllGlobals());
const toggle = () => act(async () => { fireEvent.click(screen.getByRole("switch")); });

describe("VoiceSyncPanel", () => {
  it("falls back to the default for a missing or bad saved delay", () => {
    expect([readDelay(null), readDelay(""), readDelay("x"), readDelay("9999"), readDelay("0"), readDelay("800")])
      .toEqual([DEFAULT_DELAY_MS, DEFAULT_DELAY_MS, DEFAULT_DELAY_MS, DEFAULT_DELAY_MS, 0, 800]);
  });
  it("stays silent until a device is picked, then plays there", async () => {
    render(<VoiceSyncPanel />);
    await toggle();
    expect(delayTime.value).toBeCloseTo(1.1);
    expect(play).not.toHaveBeenCalled();
    await act(async () => { fireEvent.change(screen.getByRole("combobox"), { target: { value: "cable" } }); });
    expect(setSinkId).toHaveBeenCalledWith("cable");
    expect(play).toHaveBeenCalled();
    fireEvent.change(screen.getByRole("slider"), { target: { value: "900" } });
    expect(delayTime.setTargetAtTime).toHaveBeenCalledWith(0.9, 0, 0.05);
  });
  it("releases the microphone when switched off or closed", async () => {
    const view = render(<VoiceSyncPanel />);
    await toggle();
    await toggle();
    expect(stopTrack).toHaveBeenCalledTimes(1);
    await toggle();
    view.unmount();
    expect(stopTrack).toHaveBeenCalledTimes(2);
  });
  it("explains a refused microphone", async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error("no"), { name: "NotAllowedError" }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<VoiceSyncPanel />);
    await toggle();
    expect(screen.getByText(/Allow the microphone/)).toBeTruthy();
  });
});
