import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, BatteryLow, RefreshCw, Wallet } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

// Vidu credit balance behind the studio's shared key pool (admins only; RLS hides the
// table from everyone else). The check-vidu-credits edge function refreshes it every
// 5 minutes and pushes an alert to admin devices at 10% left, when an account runs out,
// when a key is rejected, and after a top-up.

export interface ViduCreditRow {
  account_id: string;
  key_labels: string[];
  credit_total: number | null;
  credit_remain: number | null;
  pct: number | null;
  level: "ok" | "low" | "empty" | "error";
  concurrency_limit: number | null;
  current_concurrency: number | null;
  credits_per_hour: number | null;
  error: string | null;
  checked_at: string;
}

const REFRESH_MS = 2 * 60 * 1000;

function useViduCredit() {
  const [rows, setRows] = useState<ViduCreditRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from("vidu_credit_status" as never)
      .select("account_id, key_labels, credit_total, credit_remain, pct, level, concurrency_limit, current_concurrency, credits_per_hour, error, checked_at")
      .order("account_id");
    if (!error) setRows((data ?? []) as unknown as ViduCreditRow[]);
    setLoaded(true);
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(t);
  }, [load]);
  return { rows, loaded, load };
}

const fmt = (n: number | null) => (n === null ? "—" : Math.round(n).toLocaleString());
const pctLabel = (p: number | null) => (p === null ? "—" : p > 0 && p < 1 ? "<1%" : `${Math.floor(p)}%`);
function duration(hours: number) {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} days`;
}
const keysLabel = (r: ViduCreditRow) => `key${r.key_labels.length > 1 ? "s" : ""} ${r.key_labels.join(", ")}`;

function headline(r: ViduCreditRow) {
  if (r.level === "error") return `Vidu rejected studio key ${r.key_labels[0] ?? ""}: connects that land on it fail.`;
  if (r.level === "empty") return `Studio credit is used up (${keysLabel(r)}): ${fmt(r.credit_remain)} credits left.`;
  return `Studio credit low (${keysLabel(r)}): ${pctLabel(r.pct)} left, ${fmt(r.credit_remain)} of ${fmt(r.credit_total)} credits.`;
}

/** Thin warning strip for the admin header; renders nothing while every account is fine. */
export function ViduCreditBanner({ onOpen }: { onOpen?: () => void }) {
  const { rows } = useViduCredit();
  const bad = rows.filter((r) => r.level !== "ok");
  if (!bad.length) return null;
  const severe = bad.some((r) => r.level !== "low");
  return (
    <div className={`px-4 py-2 border-b flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-heading ${severe ? "border-destructive/50 bg-destructive/10 text-destructive" : "border-warning/50 bg-warning/10 text-warning"}`}>
      <AlertTriangle className="w-4 h-4 flex-shrink-0" />
      <div className="flex-1 min-w-0 space-y-0.5">
        {bad.map((r) => <div key={r.account_id}>{headline(r)} Top up at platform.vidu.com.</div>)}
      </div>
      {onOpen && (
        <Button size="sm" variant="outline" className="h-7 text-xs font-heading" onClick={onOpen}>View balance</Button>
      )}
    </div>
  );
}

/** Balance card for the Vidu Pool section, with an on-demand check. */
export function ViduCreditCard() {
  const { rows, loaded, load } = useViduCredit();
  const { toast } = useToast();
  const [checking, setChecking] = useState(false);

  const checkNow = async () => {
    setChecking(true);
    const { data, error } = await supabase.functions.invoke("check-vidu-credits", { body: {} });
    setChecking(false);
    if (error || !(data as { ok?: boolean } | null)?.ok) {
      toast({ title: "Couldn't check the Vidu balance", description: error?.message ?? "Try again in a minute.", variant: "destructive" });
      return;
    }
    const unreachable = ((data as { unreachable?: string[] }).unreachable ?? []).length;
    toast({ title: "Vidu balance updated", description: unreachable ? `${unreachable} key(s) didn't answer; their last reading is kept.` : undefined });
    void load();
  };

  return (
    <div className="glass neon-border rounded-xl p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-heading font-semibold text-foreground text-sm flex items-center gap-2">
            <Wallet className="w-4 h-4 text-primary" /> Vidu credit balance
          </div>
          <p className="text-xs text-muted-foreground">
            Checked every 5 minutes. Admin devices with alerts on get a push at 10% left, when an account runs out,
            when Vidu rejects a key, and after a top-up. 1 credit ≈ 1 second of streaming (the AI background uses a second stream).
          </p>
        </div>
        <Button size="sm" variant="outline" className="h-7 text-xs font-heading" onClick={() => void checkNow()} disabled={checking}>
          <RefreshCw className={`w-3 h-3 mr-1 ${checking ? "animate-spin" : ""}`} /> {checking ? "Checking…" : "Check now"}
        </Button>
      </div>

      {loaded && rows.length === 0 && (
        <p className="text-xs text-muted-foreground">No reading yet. Press Check now, or wait for the next 5-minute check.</p>
      )}

      {rows.map((r) => {
        const tone = r.level === "ok" ? "text-primary" : r.level === "low" ? "text-warning" : "text-destructive";
        const bar = r.level === "ok" ? "bg-primary" : r.level === "low" ? "bg-warning" : "bg-destructive";
        const left = r.credits_per_hour && r.credit_remain !== null ? duration(r.credit_remain / r.credits_per_hour) : null;
        return (
          <div key={r.account_id} className="rounded-lg border border-border/60 bg-muted/10 p-3 space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="text-xs text-muted-foreground font-heading">Vidu account · {keysLabel(r)}</div>
              <div className={`text-xs font-heading font-semibold ${tone}`}>
                {r.level === "error" ? "Key rejected" : r.level === "empty" ? "Out of credit" : r.level === "low" ? (
                  <span className="inline-flex items-center gap-1"><BatteryLow className="w-3.5 h-3.5" /> Low</span>
                ) : "OK"}
              </div>
            </div>
            {r.level === "error" ? (
              <p className="text-xs text-destructive break-words">{r.error}</p>
            ) : (
              <>
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-2xl font-heading font-bold text-foreground">{fmt(r.credit_remain)}</span>
                  <span className="text-xs text-muted-foreground">of {fmt(r.credit_total)} credits · {pctLabel(r.pct)} left</span>
                </div>
                <div className="h-2 rounded-full bg-muted overflow-hidden">
                  <div className={`h-full ${bar}`} style={{ width: `${Math.max(0, Math.min(100, r.pct ?? 0))}%` }} />
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span>≈ {r.credit_remain !== null ? duration(r.credit_remain / 3600) : "—"} of streaming</span>
                  {left && <span>≈ {left} at the last day's pace ({fmt(r.credits_per_hour)} credits/h)</span>}
                  {r.concurrency_limit !== null && <span>Streams now: {r.current_concurrency ?? 0} of {r.concurrency_limit}</span>}
                </div>
              </>
            )}
            <div className="text-[11px] text-muted-foreground">Checked {new Date(r.checked_at).toLocaleString()}</div>
          </div>
        );
      })}
    </div>
  );
}
