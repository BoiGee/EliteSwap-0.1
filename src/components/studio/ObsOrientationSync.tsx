import { useCallback, useEffect, useRef, useState } from "react";
import { MonitorSmartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { ObsConnection, ObsError, OBS_DEFAULT_PORT, applyObsOrientation, type Orientation } from "@/lib/obsControl";

// Keeps OBS's canvas (and so the Virtual Camera that video-calling apps receive) in the
// studio's orientation. Video calls get the shape of OBS's canvas, not of the studio's frame:
// without this, portrait reached a call as a narrow picture inside a landscape camera.
// The hook lives at the studio's top level so syncing continues with the OBS panel collapsed.

const STORAGE_KEY = "eliteswap-obs-control";

interface Saved { port: number; password: string; sync: boolean }

function loadSaved(): Saved | null {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (s && typeof s.password === "string") return { port: Number(s.port) || OBS_DEFAULT_PORT, password: s.password, sync: s.sync !== false };
  } catch { /* noop */ }
  return null;
}
function save(s: Saved | null) {
  try {
    if (s) localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* noop */ }
}

// Chrome asks before a website may reach programs on the same computer ("Apps on this device").
async function localAccessHint(): Promise<string | null> {
  try {
    const s = await navigator.permissions.query({ name: "loopback-network" as PermissionName });
    if (s.state === "denied") {
      return "Chrome is blocking this site from reaching OBS. Click the icon left of the address bar, open Site settings, allow access to apps on this device, then connect again.";
    }
    if (s.state === "prompt") return "If Chrome asks to let this site reach apps on this device, click Allow, then press Connect again.";
  } catch { /* other browsers: no such permission */ }
  return null;
}

export interface ObsSync {
  connected: boolean;
  connecting: boolean;
  obsVersion: string | null;
  canvas: string | null;
  error: string | null;
  sync: boolean;
  port: number;
  password: string;
  setPort: (p: number) => void;
  setPassword: (p: string) => void;
  setSync: (on: boolean) => void;
  connect: () => Promise<void>;
  disconnect: () => void;
}

export function useObsOrientationSync(orientation: Orientation, obsLive: boolean): ObsSync {
  const { toast } = useToast();
  const saved = useRef(loadSaved());
  const [port, setPort] = useState(saved.current?.port ?? OBS_DEFAULT_PORT);
  const [password, setPassword] = useState(saved.current?.password ?? "");
  const [sync, setSyncState] = useState(saved.current?.sync ?? true);
  const [conn, setConn] = useState<ObsConnection | null>(null);
  const connRef = useRef<ObsConnection | null>(null);
  const setConnection = useCallback((c: ObsConnection | null) => {
    if (connRef.current && connRef.current !== c) connRef.current.close();
    connRef.current = c;
    setConn(c);
  }, []);
  const [connecting, setConnecting] = useState(false);
  const [canvas, setCanvas] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const orientationRef = useRef(orientation);
  orientationRef.current = orientation;
  const queue = useRef<Promise<void>>(Promise.resolve());
  const hintShown = useRef(false);

  // One change at a time, always to the orientation current when it runs.
  const schedule = useCallback((c: ObsConnection) => {
    queue.current = queue.current.then(async () => {
      if (!c.isOpen) return;
      const target = orientationRef.current;
      try {
        const res = await applyObsOrientation(c, target);
        setCanvas(res.canvas);
        setError(null);
        if (res.changed) {
          toast({
            title: `OBS switched to ${target}`,
            description: `Canvas ${res.canvas}, Virtual Camera ${res.output}.` +
              (res.virtualCamRestarted ? " The Virtual Camera restarted: if your call still shows the old shape, turn your camera off and on in the call." : ""),
          });
        }
      } catch (e) {
        const message = e instanceof ObsError ? e.message : "Couldn't change OBS. Try again.";
        setError(message);
        toast({ title: "OBS didn't switch", description: message, variant: "destructive" });
      }
    });
  }, [toast]);

  const connect = useCallback(async (silent = false) => {
    if (connecting) return;
    setConnecting(true);
    if (!silent) setError(null);
    try {
      const c = await ObsConnection.connect({ port, password: password.trim() || undefined });
      c.onClose = () => {
        if (connRef.current !== c) return;
        connRef.current = null;
        setConn(null);
        setCanvas(null);
      };
      setConnection(c);
      save({ port, password: password.trim(), sync });
    } catch (e) {
      if (!silent) {
        let message = e instanceof ObsError ? e.message : "Couldn't connect to OBS.";
        if (!(e instanceof ObsError) || e.kind !== "auth") {
          const hint = await localAccessHint();
          if (hint) message = `${message} ${hint}`;
        }
        setError(message);
      }
    } finally {
      setConnecting(false);
    }
  }, [connecting, port, password, sync, setConnection]);

  const disconnect = useCallback(() => {
    setConnection(null);
    setCanvas(null);
    save(null);
    setPassword("");
  }, [setConnection]);

  const setSync = useCallback((on: boolean) => {
    setSyncState(on);
    const s = loadSaved();
    if (s) save({ ...s, sync: on });
  }, []);

  // Reconnect quietly to a previously connected OBS when the studio opens.
  useEffect(() => {
    if (saved.current?.password) void connect(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => { connRef.current?.close(); connRef.current = null; }, []);

  // Follow the studio's orientation (also on connect and when sync is switched on).
  useEffect(() => {
    if (conn && sync) schedule(conn);
  }, [conn, sync, orientation, schedule]);

  // OBS is showing the swap but isn't connected: say once why a call would stay landscape.
  useEffect(() => {
    if (conn || !obsLive || orientation !== "portrait" || hintShown.current) return;
    hintShown.current = true;
    toast({
      title: "Calls follow OBS's canvas",
      description: "Video calls get the shape of OBS's canvas. If yours is landscape, calls stay landscape: connect OBS in the OBS panel and the studio will turn it for you.",
    });
  }, [conn, obsLive, orientation, toast]);

  return {
    connected: !!conn, connecting, obsVersion: conn?.obsVersion ?? null, canvas, error, sync, port, password,
    setPort, setPassword, setSync, connect: () => connect(false), disconnect,
  };
}

/** The OBS panel's "Portrait in video calls" section. */
export function ObsOrientationPanel({ obs, orientation }: { obs: ObsSync; orientation: Orientation }) {
  return (
    <div className="rounded-lg border border-border/60 bg-muted/10 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-heading font-semibold text-foreground flex items-center gap-1.5">
          <MonitorSmartphone className="w-3.5 h-3.5 text-primary" /> Portrait &amp; landscape in video calls
        </div>
        {obs.connected && (
          <span className="text-[10px] font-heading text-success">Connected{obs.obsVersion ? ` · OBS ${obs.obsVersion}` : ""}</span>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground leading-snug">
        Video-call apps get the shape of OBS's canvas, not the studio's. Connect OBS once and the studio turns OBS and its
        Virtual Camera whenever you switch portrait or landscape.
      </p>

      {obs.connected ? (
        <div className="space-y-2">
          <label className="flex items-center justify-between gap-2 text-xs">
            <span>Switch OBS with the studio</span>
            <Switch checked={obs.sync} onCheckedChange={obs.setSync} aria-label="Switch OBS with the studio" />
          </label>
          {obs.canvas && <p className="text-[11px] text-muted-foreground">OBS canvas now: {obs.canvas} ({orientation}).</p>}
          {obs.error && <p className="text-[11px] text-destructive">{obs.error}</p>}
          <Button size="sm" variant="outline" className="font-heading text-xs" onClick={obs.disconnect}>Disconnect OBS</Button>
        </div>
      ) : (
        <div className="space-y-2">
          <ol className="text-[11px] text-muted-foreground list-decimal pl-4 space-y-0.5">
            <li>In OBS: Tools → WebSocket Server Settings → tick Enable WebSocket server.</li>
            <li>Click Show Connect Info and copy the Server Password.</li>
            <li>Paste it here and press Connect. If Chrome asks to let this site reach apps on this device, click Allow.</li>
          </ol>
          <div className="flex gap-2">
            <Input
              type="password"
              autoComplete="off"
              placeholder="OBS WebSocket password"
              value={obs.password}
              onChange={(e) => obs.setPassword(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void obs.connect(); }}
              className="h-8 text-xs bg-muted/30"
            />
            <Input
              type="number"
              inputMode="numeric"
              aria-label="OBS WebSocket port"
              title="Server Port (4455 unless you changed it)"
              value={obs.port}
              onChange={(e) => obs.setPort(Number(e.target.value) || OBS_DEFAULT_PORT)}
              className="h-8 w-20 text-xs bg-muted/30"
            />
          </div>
          <Button size="sm" className="w-full font-heading text-xs" onClick={() => void obs.connect()} disabled={obs.connecting}>
            {obs.connecting ? "Connecting…" : "Connect OBS"}
          </Button>
          {obs.error && <p className="text-[11px] text-destructive leading-snug">{obs.error}</p>}
          <p className="text-[10px] text-muted-foreground">The password is saved on this computer only.</p>
          <details className="text-[11px] text-muted-foreground">
            <summary className="cursor-pointer">Or set OBS by hand</summary>
            <p className="mt-1 leading-snug">
              Stop the Virtual Camera. In OBS open Settings → Video and set Base (Canvas) and Output (Scaled) Resolution to
              1080x1920 for portrait (1920x1080 for landscape). Double-click the Elite Swap source and set its Width and
              Height to the same numbers, then right-click it → Transform → Fit to screen. Start the Virtual Camera again.
            </p>
          </details>
        </div>
      )}
    </div>
  );
}
