import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";

interface Row {
  id: string;
  at: string;
  ended_at: string | null;
  user_id: string | null;
  who: string | null;
  gpu: string;
  gpu_type: string | null;
  hourly_usd: number | null;
  used: boolean;
  managed: boolean;
  running: boolean;
  live_s: number;
  live_usd: number | null;
  total_usd: number | null;
}
interface Costs {
  rentals: { count: number; running: number; total_usd: number };
  rows: Row[];
}

const usd = (n: number | null) => (n === null ? "—" : `$${n.toFixed(2)}`);
const time = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`);
const gpuName = (t: string | null) => (t ? t.replace(/^NVIDIA /, "").replace(/ Blackwell.*$/, "").replace(/ 80GB HBM3$/, "") : "Not recorded");
const TH = "text-left px-3 py-2";

/** What every rented GPU cost and who used it. Admins only; the database refuses everyone else. */
export default function GpuCostsManager() {
  const [days, setDays] = useState(30);
  const [search, setSearch] = useState("");
  const [data, setData] = useState<Costs | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data: res, error: err } = await supabase.rpc("admin_gpu_costs" as never, { p_days: days } as never);
    setError(err?.message ?? null);
    if (!err) setData(res as unknown as Costs);
  }, [days]);
  useEffect(() => {
    void load();
    const iv = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 30000);
    return () => clearInterval(iv);
  }, [load]);

  const q = search.trim().toLowerCase();
  const rows = (data?.rows ?? []).filter((r) => !q || (r.who ?? "").toLowerCase().includes(q) || gpuName(r.gpu_type).toLowerCase().includes(q));

  // Per person, over the rows shown. Rentals nobody used are counted apart.
  const people = new Map<string, { sessions: number; live: number; total: number }>();
  let unused = 0;
  for (const r of rows) {
    if (!r.used) { unused += r.total_usd ?? 0; continue; }
    const key = r.who ?? "Unknown user";
    const p = people.get(key) ?? { sessions: 0, live: 0, total: 0 };
    p.sessions++; p.live += r.live_s; p.total += r.total_usd ?? 0;
    people.set(key, p);
  }
  const unknown = rows.filter((r) => r.total_usd === null).length;
  const live = (data?.rows ?? []).reduce((sum, r) => sum + (r.managed ? r.live_usd ?? 0 : 0), 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 justify-between">
        <div>
          <h2 className="text-lg font-heading font-bold">GPU Costs</h2>
          <p className="text-xs text-muted-foreground">What each rented GPU cost, and who used it. Admins only.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))} className="bg-background border border-border rounded px-2 py-1 text-xs font-heading">
            <option value={1}>Last 24 hours</option>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
            <option value={365}>Last year</option>
          </select>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Filter by user or GPU…" className="bg-background border border-border rounded px-2 py-1 text-xs w-full sm:w-56" />
          <Button size="sm" variant="outline" onClick={() => void load()} className="font-heading text-xs">Refresh</Button>
        </div>
      </div>

      {error && <p className="text-xs text-destructive">GPU costs didn't load: {error}</p>}
      {!data && !error && <p className="text-xs text-muted-foreground">Loading…</p>}
      {data && (
        <>
          <dl className="glass rounded-xl border border-border p-3 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            {[
              ["Total GPU cost", usd(data.rentals.total_usd)],
              ["While users were live", usd(live)],
              ["Starting and waiting", usd(Math.max(0, data.rentals.total_usd - live))],
              ["GPUs rented", `${data.rentals.count}${data.rentals.running ? ` (${data.rentals.running} running now)` : ""}`],
            ].map(([name, value]) => (
              <div key={name}>
                <dt className="text-muted-foreground">{name}</dt>
                <dd className="font-heading text-base">{value}</dd>
              </div>
            ))}
          </dl>

          <div className="glass rounded-xl border border-border overflow-x-auto">
            <table className="w-full text-xs" aria-label="Cost per user">
              <thead className="bg-muted/30 text-muted-foreground font-heading uppercase tracking-wider">
                <tr><th className={TH}>User</th><th className={TH}>Sessions</th><th className={TH}>Live time</th><th className={TH}>Total cost</th></tr>
              </thead>
              <tbody>
                {[...people].sort((a, b) => b[1].total - a[1].total).map(([who, p]) => (
                  <tr key={who} className="border-t border-border/40">
                    <td className="px-3 py-2">{who}</td>
                    <td className="px-3 py-2">{p.sessions}</td>
                    <td className="px-3 py-2">{time(p.live)}</td>
                    <td className="px-3 py-2 font-heading">{usd(p.total)}</td>
                  </tr>
                ))}
                {unused > 0 && (
                  <tr className="border-t border-border/40 text-amber-400">
                    <td className="px-3 py-2" colSpan={3}>GPUs nobody connected to</td>
                    <td className="px-3 py-2 font-heading">{usd(unused)}</td>
                  </tr>
                )}
                {rows.length === 0 && <tr><td colSpan={4} className="text-center px-3 py-6 text-muted-foreground">No GPU use in this period.</td></tr>}
              </tbody>
            </table>
          </div>

          <div className="glass rounded-xl border border-border overflow-x-auto">
            <table className="w-full text-xs" aria-label="Cost per session">
              <thead className="bg-muted/30 text-muted-foreground font-heading uppercase tracking-wider">
                <tr>
                  <th className={TH}>Started</th><th className={TH}>User</th><th className={TH}>GPU</th><th className={TH}>Price an hour</th>
                  <th className={TH}>Live time</th><th className={TH}>Live cost</th>
                  <th className={TH} title="Starting the GPU and waiting before it stops">Start + wait</th><th className={TH}>Total cost</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-t border-border/40">
                    <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">{new Date(r.at).toLocaleString()}</td>
                    <td className="px-3 py-2">
                      {r.used ? r.who ?? "Unknown user" : <span className="text-amber-400">Nobody connected{r.who && ` (asked for by ${r.who})`}</span>}
                    </td>
                    <td className="px-3 py-2" title={r.gpu}>{r.managed ? gpuName(r.gpu_type) : "Test GPU rented by hand"}</td>
                    <td className="px-3 py-2">{usd(r.hourly_usd)}</td>
                    <td className="px-3 py-2">{r.used ? time(r.live_s) : "—"}{r.used && !r.ended_at && <span className="ml-1 text-blue-400">live</span>}</td>
                    <td className="px-3 py-2">{usd(r.live_usd)}</td>
                    <td className="px-3 py-2">{usd(r.total_usd === null ? null : Math.max(0, r.total_usd - (r.live_usd ?? 0)))}</td>
                    <td className="px-3 py-2 font-heading">{usd(r.total_usd)}{r.running && <span className="ml-1 text-muted-foreground">so far</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Rental time at the provider's hourly price; the monthly storage fee is not included. When several people use the same GPU one after another, its cost is shared by their live time.
            {unknown > 0 && ` ${unknown} session${unknown === 1 ? "" : "s"} ran on test GPUs or before prices were recorded, so no cost is shown.`}
          </p>
        </>
      )}
    </div>
  );
}
