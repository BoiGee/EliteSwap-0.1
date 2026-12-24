import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ObsOrientationPanel, obsMismatch, type ObsSync } from "./ObsOrientationSync";

const notConnected: ObsSync = {
  connected: false, connecting: false, obsVersion: null, canvas: null, error: null, sync: true,
  port: 4455, password: "", setPort: () => {}, setPassword: () => {}, setSync: () => {},
  connect: async () => {}, disconnect: () => {},
};

describe("obsMismatch", () => {
  it("flags a landscape OBS frame while the studio is portrait, and the reverse", () => {
    expect(obsMismatch("portrait", { w: 1920, h: 1080 })).toBe("landscape");
    expect(obsMismatch("landscape", { w: 1080, h: 1920 })).toBe("portrait");
  });

  it("is quiet when the shapes match or nothing is known", () => {
    expect(obsMismatch("portrait", { w: 1080, h: 1920 })).toBeNull();
    expect(obsMismatch("landscape", { w: 1920, h: 1080 })).toBeNull();
    expect(obsMismatch("portrait", null)).toBeNull();
    expect(obsMismatch("portrait", { w: 1000, h: 1000 })).toBeNull();
  });
});

describe("ObsOrientationPanel", () => {
  it("warns that calls get black bars when OBS is still landscape", () => {
    render(<ObsOrientationPanel obs={notConnected} orientation="portrait" obsView={{ w: 1920, h: 1080 }} />);
    expect(screen.getByText(/OBS is still landscape \(1920x1080\)/)).toBeTruthy();
    expect(screen.getByText(/Connect OBS below/)).toBeTruthy();
  });

  it("confirms when OBS already has the studio's shape", () => {
    render(<ObsOrientationPanel obs={notConnected} orientation="portrait" obsView={{ w: 1080, h: 1920 }} />);
    expect(screen.getByText(/OBS is portrait \(1080x1920\), the same as the studio/)).toBeTruthy();
  });

  it("says nothing about OBS's shape when no output page is open in OBS", () => {
    render(<ObsOrientationPanel obs={notConnected} orientation="portrait" obsView={null} />);
    expect(screen.queryByText(/OBS is still/)).toBeNull();
    expect(screen.getByText(/Pick OBS Virtual Camera/)).toBeTruthy();
  });
});
