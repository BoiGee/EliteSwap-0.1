import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { Server } from "lucide-react";

interface Scaling {
  enabled: boolean;
  min_spare: number;
  max_workers: number;
  idle_minutes: number;
  fallback: boolean;
  gpu_hour_usd?: number | null;
  backup_gpu_hour_usd?: number | null;
  last_run_at?: string | null;
  last_error?: string | null;
}
interface EliteStatus {
  test_admins: boolean;
  scaling: Scaling | null;
  workers: { id: string; state: "ready" | "busy" | "starting" | "stopping" | "offline" | "disabled"; last_seen_at: string | null }[];
}

const FIELDS = [
  ["min_spare", "Always ready", 0, 10],
  ["max_workers", "Most at once", 0, 50],
  ["idle_minutes", "Stop after idle (min)", 2, 240],
] as const;

/** Our own GPUs: which are online, and the switch that lets admins try them before users do. */
export function EliteEngineCard() {
  const { toast } = useToast();
  const [status, setStatus] = useState<EliteStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<Scaling | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("admin_elite_status" as any);
    setFailed(!!error);
    if (error) return;
    const next = data as unknown as EliteStatus;
    setStatus(next);
    setDraft((d) => d ?? next.scaling);
  }, []);
  useEffect(() => {
    void load();
    const iv = setInterval(() => void load(), 15000);
    return () => clearInterval(iv);
  }, [load]);

  const setTest = async (on: boolean) => {
    setSaving(true);
    const { error } = await supabase.rpc("admin_set_elite_test" as any, { p_on: on });
    setSaving(false);
    if (error) {
      toast({ title: "Couldn't change the test switch", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: on ? "Admin accounts now connect to the Elite engine" : "Admin accounts are back on the active provider" });
    void load();
  };

  const saveScaling = async () => {
    if (!draft) return;
    setSaving(true);
    const { data, error } = await supabase.rpc("admin_set_elite_scaling" as any, {
      p_enabled: draft.enabled, p_min_spare: draft.min_spare, p_max_workers: draft.max_workers, p_idle_minutes: draft.idle_minutes, p_fallback: draft.fallback,
    });
    setSaving(false);
    if (error) {
      toast({ title: "Couldn't save the GPU settings", description: error.message, variant: "destructive" });
      return;
    }
    setDraft(data as unknown as Scaling);
    toast({ title: draft.enabled ? "GPUs now start and stop with demand" : "Automatic GPUs are off. Running ones stop when their session ends." });
    void load();
  };
  // Kept up to date by the renting job; the backup type is used when the main one is sold out.
  const main = status?.scaling?.gpu_hour_usd ?? 2.69;
  const highest = Math.max(main, status?.scaling?.backup_gpu_hour_usd ?? 4.39);
  const usd = (gpus: number, price = main) => `$${(gpus * price).toFixed(2)}`;

  return (
    <div className="glass border border-border rounded-xl p-4 space-y-3">
      <h3 className="text-sm font-heading font-semibold text-foreground flex items-center gap-2">
        <Server className="w-4 h-4 text-primary" /> Elite Engine (own GPUs)
      </h3>
      {failed && !status ? (
        <p className="text-xs text-destructive">Couldn't load the engine status. Its database update may not be applied yet.</p>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <Switch id="elite-test" checked={!!status?.test_admins} onCheckedChange={setTest} disabled={!status || saving} />
            <Label htmlFor="elite-test" className="text-xs">Test with admin accounts only</Label>
          </div>
          <p className="text-xs text-muted-foreground">
            While on, studio connects from admin accounts use the Elite engine. Everyone else stays on the active provider.
          </p>
          {status && (status.workers.length === 0
            ? <p className="text-xs text-muted-foreground">No GPU has been set up yet.</p>
            : <ul className="text-xs space-y-1">
                {status.workers.map((w) => (
                  <li key={w.id}>
                    <span className="font-mono">{w.id}</span>: {w.state}
                    {w.state === "offline" && w.last_seen_at && `, last seen ${new Date(w.last_seen_at).toLocaleString()}`}
                  </li>
                ))}
              </ul>)}
          {draft && (
            <div className="border-t border-border pt-3 space-y-3">
              <div className="flex items-center gap-3">
                <Switch id="elite-scaling" checked={draft.enabled} onCheckedChange={(enabled) => setDraft({ ...draft, enabled })} disabled={saving} />
                <Label htmlFor="elite-scaling" className="text-xs">Start and stop GPUs automatically</Label>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {FIELDS.map(([name, label, min, max]) => (
                  <div key={name} className="space-y-1">
                    <Label htmlFor={`elite-${name}`} className="text-[11px]">{label}</Label>
                    <Input
                      id={`elite-${name}`} type="number" min={min} max={max} value={draft[name]} className="text-xs"
                      onChange={(e) => setDraft({ ...draft, [name]: Math.min(max, Math.max(min, Math.round(Number(e.target.value) || 0))) })}
                    />
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-3">
                <Switch id="elite-fallback" checked={draft.fallback} onCheckedChange={(fallback) => setDraft({ ...draft, fallback })} disabled={saving} />
                <Label htmlFor="elite-fallback" className="text-xs">Use Vidu for anyone who connects before a GPU is ready</Label>
              </div>
              <p className="text-xs text-muted-foreground">
                One GPU serves one user and costs {usd(1)} an hour, or {usd(1, highest)} when only the backup type is free. This costs {usd(Math.min(draft.min_spare, draft.max_workers))} an hour
                with nobody connected, usually up to {usd(draft.max_workers)} an hour with every GPU in use, and never more than {usd(draft.max_workers, highest)} an hour. A new GPU takes several minutes to start, so paying users are asked after sign-in if they're going live soon.
              </p>
              {status?.scaling?.last_error && <p className="text-xs text-destructive">Last problem: {status.scaling.last_error}</p>}
              <Button size="sm" onClick={saveScaling} disabled={saving} className="font-heading text-xs">{saving ? "Saving…" : "Save GPU settings"}</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
