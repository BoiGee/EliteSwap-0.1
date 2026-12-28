import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, ArrowLeftRight, KeyRound, Lock, ShieldAlert, Sparkles, Unlock } from "lucide-react";
import { ViduCreditCard } from "@/components/admin/ViduCreditPanel";
import { EliteEngineCard } from "@/components/admin/EliteEngineCard";

interface LockState {
  studio_locked: boolean;
  lock_reason: string | null;
  locked_at: string | null;
}

type Provider = "decart" | "vidu" | "elite";
const PROVIDERS: Provider[] = ["decart", "vidu", "elite"];
const PROVIDER_NAMES: Record<Provider, string> = { decart: "Decart", vidu: "Vidu S2", elite: "Elite Engine" };
const PROVIDER_SWITCH_NOTES: Record<Provider, string> = {
  decart: "Every new studio connect will route to Decart. Sessions already running are not interrupted.",
  vidu: "Every new studio connect will route to Vidu S2. Make sure at least one active Vidu key is in the pool below before switching, or every connect attempt will fail.",
  elite: "Every new studio connect will route to your own GPUs. Each GPU serves one user at a time; when all are in use, new connects are asked to wait. Set how many GPUs may start on their own in the Elite Engine card first.",
};

interface PoolRow {
  id: string;
  decart_key: string;
  is_active: boolean;
  note: string | null;
  created_at: string;
  updated_at: string;
}

interface ViduPoolRow {
  id: string;
  vidu_api_key: string;
  is_active: boolean;
  note: string | null;
  created_at: string;
  updated_at: string;
}

interface BypassSignal {
  user_id: string;
  user_email: string | null;
  display_name: string | null;
  incident_count: number;
  total_unmonitored_ms: number;
  last_incident_at: string;
  key_labels: string | null;
}

function formatUnmonitored(ms: number) {
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export default function DecartPoolManager() {
  const { toast } = useToast();
  const [pool, setPool] = useState<PoolRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newNote, setNewNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [confirmRemove, setConfirmRemove] = useState<PoolRow | null>(null);
  const [confirmDeactivate, setConfirmDeactivate] = useState<PoolRow | null>(null);
  const [bypassSignals, setBypassSignals] = useState<BypassSignal[]>([]);
  const [bypassLoading, setBypassLoading] = useState(true);
  const [lockState, setLockState] = useState<LockState | null>(null);
  const [lockReasonDraft, setLockReasonDraft] = useState("");
  const [lockSaving, setLockSaving] = useState(false);
  const [confirmLock, setConfirmLock] = useState(false);
  const [activeProvider, setActiveProviderState] = useState<Provider | null>(null);
  const [providerSaving, setProviderSaving] = useState(false);
  const [confirmProvider, setConfirmProvider] = useState<Provider | null>(null);
  const [viduPool, setViduPool] = useState<ViduPoolRow[]>([]);
  const [viduLoading, setViduLoading] = useState(true);
  const [showAddVidu, setShowAddVidu] = useState(false);
  const [newViduKey, setNewViduKey] = useState("");
  const [newViduNote, setNewViduNote] = useState("");
  const [viduSaving, setViduSaving] = useState(false);
  const [revealedViduKeys, setRevealedViduKeys] = useState<Record<string, boolean>>({});
  const [confirmRemoveVidu, setConfirmRemoveVidu] = useState<ViduPoolRow | null>(null);
  const [confirmDeactivateVidu, setConfirmDeactivateVidu] = useState<ViduPoolRow | null>(null);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from("decart_shared_pool" as any)
      .select("*")
      .order("created_at", { ascending: false });
    setLoading(false);
    if (error) {
      toast({ title: "Couldn't load Decart pool", description: error.message, variant: "destructive" });
      return;
    }
    setPool((data ?? []) as unknown as PoolRow[]);
  }, [toast]);

  const fetchBypassSignals = useCallback(async () => {
    setBypassLoading(true);
    const { data, error } = await supabase.rpc("admin_list_heartbeat_bypass_signals" as any, { p_days: 7, p_limit: 50 });
    setBypassLoading(false);
    if (!error) setBypassSignals((data ?? []) as unknown as BypassSignal[]);
  }, []);

  const fetchLockState = useCallback(async () => {
    const { data, error } = await supabase
      .from("studio_pricing_config" as any)
      .select("studio_locked, lock_reason, locked_at, active_provider")
      .eq("id", true)
      .maybeSingle();
    if (!error && data) {
      setLockState(data as unknown as LockState);
      setLockReasonDraft((data as any).lock_reason || "");
      setActiveProviderState(((data as any).active_provider as Provider) || "decart");
    }
  }, []);

  const fetchViduPool = useCallback(async () => {
    setViduLoading(true);
    const { data, error } = await supabase
      .from("vidu_shared_pool" as any)
      .select("*")
      .order("created_at", { ascending: false });
    setViduLoading(false);
    if (error) {
      toast({ title: "Couldn't load Vidu pool", description: error.message, variant: "destructive" });
      return;
    }
    setViduPool((data ?? []) as unknown as ViduPoolRow[]);
  }, [toast]);

  useEffect(() => { fetchAll(); }, [fetchAll]);
  useEffect(() => { fetchBypassSignals(); }, [fetchBypassSignals]);
  useEffect(() => { fetchLockState(); }, [fetchLockState]);
  useEffect(() => { fetchViduPool(); }, [fetchViduPool]);

  const activeViduCount = viduPool.filter((r) => r.is_active).length;

  const setActiveProvider = async (provider: Provider) => {
    setProviderSaving(true);
    const { data, error } = await supabase.rpc("admin_set_active_provider" as any, { p_provider: provider });
    setProviderSaving(false);
    setConfirmProvider(null);
    if (error) {
      toast({ title: "Couldn't switch provider", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: `Active provider switched to ${PROVIDER_NAMES[provider]}` });
    setActiveProviderState(((data as any)?.active_provider as Provider) ?? provider);
  };

  const addViduKey = async () => {
    const key = newViduKey.trim();
    if (!key) {
      toast({ title: "Paste a Vidu API key", variant: "destructive" });
      return;
    }
    setViduSaving(true);
    const { error } = await supabase.from("vidu_shared_pool" as any).insert({
      vidu_api_key: key,
      note: newViduNote.trim() || null,
    });
    setViduSaving(false);
    if (error) {
      toast({ title: "Couldn't add key", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Vidu key added to the shared pool 🔑" });
    setNewViduKey(""); setNewViduNote(""); setShowAddVidu(false);
    fetchViduPool();
  };

  const setViduActive = async (row: ViduPoolRow, is_active: boolean) => {
    if (!is_active && activeViduCount <= 1 && row.is_active) {
      toast({
        title: "This is the last active key",
        description: "Deactivating it will break studio connections for every user while Vidu is the active provider.",
        variant: "destructive",
      });
      setConfirmDeactivateVidu(null);
      return;
    }
    const { error: auditErr } = await supabase.rpc("log_vidu_shared_pool_status_change" as any, {
      p_pool_id: row.id,
      p_is_active: is_active,
    });
    if (auditErr) {
      toast({ title: "Blocked", description: auditErr.message, variant: "destructive" });
      setConfirmDeactivateVidu(null);
      return;
    }
    const { error } = await supabase.from("vidu_shared_pool" as any).update({ is_active, updated_at: new Date().toISOString() }).eq("id", row.id);
    setConfirmDeactivateVidu(null);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: is_active ? "Key activated" : "Key deactivated" });
      fetchViduPool();
    }
  };

  const removeViduKey = async (row: ViduPoolRow) => {
    if (row.is_active && activeViduCount <= 1) {
      toast({
        title: "This is the last active key",
        description: "Add or activate another key before removing this one.",
        variant: "destructive",
      });
      setConfirmRemoveVidu(null);
      return;
    }
    const { error } = await supabase.from("vidu_shared_pool" as any).delete().eq("id", row.id);
    setConfirmRemoveVidu(null);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: "Key removed from pool" });
      fetchViduPool();
    }
  };

  const revealViduKey = async (row: ViduPoolRow) => {
    const { error: auditErr } = await supabase.rpc("log_vidu_shared_pool_reveal" as any, { p_pool_id: row.id });
    if (auditErr) {
      toast({ title: "Reveal blocked", description: auditErr.message, variant: "destructive" });
      return;
    }
    setRevealedViduKeys((s) => ({ ...s, [row.id]: true }));
    try {
      await navigator.clipboard.writeText(row.vidu_api_key);
      toast({ title: "Key revealed & copied to clipboard", description: "This action was logged in the admin audit trail." });
    } catch {
      toast({ title: "Key revealed", description: "This action was logged in the admin audit trail." });
    }
  };

  const setStudioLock = async (locked: boolean) => {
    setLockSaving(true);
    const { data, error } = await supabase.rpc("admin_set_studio_lock" as any, {
      p_locked: locked,
      p_reason: locked ? lockReasonDraft.trim() || null : null,
    });
    setLockSaving(false);
    setConfirmLock(false);
    if (error) {
      toast({ title: "Couldn't update studio lock", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: locked ? "Studio locked 🔒" : "Studio reopened 🔓" });
    const result = data as any;
    setLockState({ studio_locked: result?.studio_locked ?? locked, lock_reason: result?.lock_reason ?? null, locked_at: locked ? new Date().toISOString() : null });
  };

  const activeCount = pool.filter((r) => r.is_active).length;

  const addKey = async () => {
    const key = newKey.trim();
    if (!key) {
      toast({ title: "Paste a Decart API key", variant: "destructive" });
      return;
    }
    setSaving(true);
    const { error } = await supabase.from("decart_shared_pool" as any).insert({
      decart_key: key,
      note: newNote.trim() || null,
    });
    setSaving(false);
    if (error) {
      toast({ title: "Couldn't add key", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Decart key added to the shared pool 🔑" });
    setNewKey(""); setNewNote(""); setShowAdd(false);
    fetchAll();
  };

  const setActive = async (row: PoolRow, is_active: boolean) => {
    // Only a hard block while Decart is actually the active provider --
    // emptying the pool only breaks live connections if Decart is the one
    // serving them. While Vidu is active, Decart isn't routing anyone, so
    // deactivating the last key is safe; just a reminder, not a block.
    if (!is_active && activeCount <= 1 && row.is_active) {
      if (activeProvider === "decart") {
        toast({
          title: "This is the last active key",
          description: "Deactivating it will break studio connections for every user until another key is active.",
          variant: "destructive",
        });
        setConfirmDeactivate(null);
        return;
      }
      toast({
        title: "Decart isn't the active provider right now",
        description: "Safe to deactivate -- just remember to reactivate a key here before switching back to Decart.",
      });
    }
    // Audit every status change: deactivating immediately affects every
    // paid user's studio connection routing, the same reason revealKey is
    // audited. Logged before the mutation so the attempt is on record even
    // if the update itself then fails.
    const { error: auditErr } = await supabase.rpc("log_decart_shared_pool_status_change" as any, {
      p_pool_id: row.id,
      p_is_active: is_active,
    });
    if (auditErr) {
      toast({ title: "Blocked", description: auditErr.message, variant: "destructive" });
      setConfirmDeactivate(null);
      return;
    }
    const { error } = await supabase.from("decart_shared_pool" as any).update({ is_active, updated_at: new Date().toISOString() }).eq("id", row.id);
    setConfirmDeactivate(null);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: is_active ? "Key activated" : "Key deactivated" });
      fetchAll();
    }
  };

  const removeKey = async (row: PoolRow) => {
    if (row.is_active && activeCount <= 1) {
      toast({
        title: "This is the last active key",
        description: "Add or activate another key before removing this one.",
        variant: "destructive",
      });
      setConfirmRemove(null);
      return;
    }
    const { error } = await supabase.from("decart_shared_pool" as any).delete().eq("id", row.id);
    setConfirmRemove(null);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: "Key removed from pool" });
      fetchAll();
    }
  };

  const mask = (k: string) => k.length <= 10 ? k : `${k.slice(0, 6)}…${k.slice(-4)}`;

  const revealKey = async (row: PoolRow) => {
    // Audit every reveal so any future key leak has a paper trail.
    const { error: auditErr } = await supabase.rpc("log_decart_shared_pool_reveal" as any, { p_pool_id: row.id });
    if (auditErr) {
      toast({ title: "Reveal blocked", description: auditErr.message, variant: "destructive" });
      return;
    }
    setRevealedKeys((s) => ({ ...s, [row.id]: true }));
    try {
      await navigator.clipboard.writeText(row.decart_key);
      toast({ title: "Key revealed & copied to clipboard", description: "This action was logged in the admin audit trail." });
    } catch {
      toast({ title: "Key revealed", description: "This action was logged in the admin audit trail." });
    }
  };

  return (
    <div className="space-y-5">
      <div className="glass neon-border rounded-xl p-4">
        <h3 className="text-sm font-heading font-semibold text-foreground flex items-center gap-2">
          <ArrowLeftRight className="w-4 h-4 text-primary" /> Active Realtime Provider
        </h3>
        <p className="text-xs text-muted-foreground mt-1">
          Platform-wide switch: every new studio connect (trial and paid alike) is routed to whichever provider is
          active here. Sessions already connected keep running on the provider they started with; this only affects
          new connects going forward.
        </p>
        <div className="mt-3 flex items-center gap-3">
          {PROVIDERS.map((p) => (
            <span key={p} className={`text-xs font-heading px-3 py-1.5 rounded-full ${activeProvider === p ? "bg-primary/20 text-primary" : "bg-muted text-muted-foreground"}`}>
              {PROVIDER_NAMES[p]} {activeProvider === p && "(active)"}
            </span>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {activeProvider && PROVIDERS.filter((p) => p !== activeProvider).map((p) => (
            <Button key={p} size="sm" variant="outline" className="font-heading text-xs" onClick={() => setConfirmProvider(p)} disabled={providerSaving}>
              Switch to {PROVIDER_NAMES[p]}
            </Button>
          ))}
        </div>
      </div>

      <EliteEngineCard />

      <div className={`glass rounded-xl p-4 border ${lockState?.studio_locked ? "border-destructive/50" : "border-border"}`}>
        <h3 className="text-sm font-heading font-semibold text-foreground flex items-center gap-2">
          {lockState?.studio_locked ? <Lock className="w-4 h-4 text-destructive" /> : <Unlock className="w-4 h-4 text-primary" />}
          Studio Access
        </h3>
        <p className="text-xs text-muted-foreground mt-1">
          Platform-wide switch: when locked, every studio connect attempt (trial and paid keys alike) is rejected with
          the reason below, before any key is even looked up. In-progress sessions already connected keep running
          until they naturally end; this only blocks new connects.
        </p>

        {lockState?.studio_locked ? (
          <div className="mt-3 space-y-3">
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs space-y-1">
              <div className="font-heading font-semibold text-destructive">🔒 Studio is locked for all users</div>
              <div className="text-foreground">{lockState.lock_reason || "(no reason set — users see a generic message)"}</div>
              {lockState.locked_at && (
                <div className="text-muted-foreground">Since {new Date(lockState.locked_at).toLocaleString()}</div>
              )}
            </div>
            <Button size="sm" onClick={() => setStudioLock(false)} disabled={lockSaving} className="font-heading text-xs">
              {lockSaving ? "Reopening…" : "Unlock studio"}
            </Button>
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            <Label className="font-heading text-xs">Reason shown to users when locked (optional)</Label>
            <Textarea
              value={lockReasonDraft}
              onChange={(e) => setLockReasonDraft(e.target.value)}
              placeholder="e.g. We're resolving an issue with our video provider. Please check back shortly."
              className="text-sm"
              rows={2}
            />
            <Button
              size="sm"
              variant="destructive"
              onClick={() => setConfirmLock(true)}
              disabled={lockSaving}
              className="font-heading text-xs"
            >
              Lock studio for all users
            </Button>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-heading font-bold text-foreground flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-primary" /> Decart Pool
          </h2>
          <p className="text-xs text-muted-foreground mt-1">
            The real Decart API key(s) backing every user's studio session. Users never see these; each paid user's
            personal access key is checked and billed independently; the actual connection is assigned randomly from
            whichever keys here are active.
          </p>
        </div>
        <Button onClick={() => setShowAdd(true)} className="font-heading text-xs">+ Add key</Button>
      </div>

      {!loading && activeCount === 0 && (
        <div className="glass border border-destructive/50 rounded-xl p-4 flex items-center gap-2 text-destructive font-heading text-sm">
          <AlertTriangle className="w-4 h-4" />
          No active Decart keys: every studio connection attempt will fail right now.
        </div>
      )}

      <div className="glass neon-border rounded-xl p-4 text-center max-w-[180px] space-y-1">
        <div className="text-2xl font-heading font-bold text-foreground">{activeCount}</div>
        <div className="text-xs text-muted-foreground font-heading">Active key{activeCount === 1 ? "" : "s"}</div>
      </div>

      <div className="glass rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="font-heading text-xs">Key</TableHead>
              <TableHead className="font-heading text-xs">Status</TableHead>
              <TableHead className="font-heading text-xs">Note</TableHead>
              <TableHead className="font-heading text-xs">Added</TableHead>
              <TableHead className="font-heading text-xs text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pool.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="font-mono text-xs">
                  {revealedKeys[r.id] ? (
                    <span className="break-all">{r.decart_key}</span>
                  ) : (
                    <button
                      type="button"
                      className="text-left hover:text-primary underline decoration-dotted"
                      onClick={() => revealKey(r)}
                      title="Click to reveal & copy (audited)"
                    >
                      {mask(r.decart_key)}
                    </button>
                  )}
                </TableCell>
                <TableCell>
                  <span className={`text-xs font-heading px-2 py-0.5 rounded-full ${
                    r.is_active ? "bg-primary/20 text-primary" : "bg-destructive/20 text-destructive"
                  }`}>{r.is_active ? "active" : "inactive"}</span>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{r.note || "—"}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{new Date(r.created_at).toLocaleDateString()}</TableCell>
                <TableCell className="text-right">
                  <div className="flex gap-1 justify-end">
                    {r.is_active ? (
                      <Button size="sm" variant="outline" className="font-heading text-xs" onClick={() => setConfirmDeactivate(r)}>Deactivate</Button>
                    ) : (
                      <Button size="sm" variant="outline" className="font-heading text-xs" onClick={() => setActive(r, true)}>Activate</Button>
                    )}
                    <Button size="sm" variant="outline" className="font-heading text-xs border-destructive/30 text-destructive hover:bg-destructive/10" onClick={() => setConfirmRemove(r)}>Remove</Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
            {!loading && pool.length === 0 && (
              <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground text-sm py-8">No Decart keys in the pool yet.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
        </div>
      </div>

      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-heading font-bold text-foreground flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-primary" /> Vidu Pool
          </h2>
          <p className="text-xs text-muted-foreground mt-1">
            The real Vidu API key(s) used to mint short-lived join credentials when Vidu is the active provider.
            Unlike Decart's pooled key, these never reach the browser directly -- mint-vidu-rtc-session resolves one
            server-side and exchanges it for a session token.
          </p>
        </div>
        <Button onClick={() => setShowAddVidu(true)} className="font-heading text-xs">+ Add key</Button>
      </div>

      {!viduLoading && activeViduCount === 0 && activeProvider === "vidu" && (
        <div className="glass border border-destructive/50 rounded-xl p-4 flex items-center gap-2 text-destructive font-heading text-sm">
          <AlertTriangle className="w-4 h-4" />
          No active Vidu keys, and Vidu is the active provider: every studio connection attempt will fail right now.
        </div>
      )}

      <ViduCreditCard />

      <div className="glass neon-border rounded-xl p-4 text-center max-w-[180px] space-y-1">
        <div className="text-2xl font-heading font-bold text-foreground">{activeViduCount}</div>
        <div className="text-xs text-muted-foreground font-heading">Active key{activeViduCount === 1 ? "" : "s"}</div>
      </div>

      <div className="glass rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="font-heading text-xs">Key</TableHead>
              <TableHead className="font-heading text-xs">Status</TableHead>
              <TableHead className="font-heading text-xs">Note</TableHead>
              <TableHead className="font-heading text-xs">Added</TableHead>
              <TableHead className="font-heading text-xs text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {viduPool.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="font-mono text-xs">
                  {revealedViduKeys[r.id] ? (
                    <span className="break-all">{r.vidu_api_key}</span>
                  ) : (
                    <button
                      type="button"
                      className="text-left hover:text-primary underline decoration-dotted"
                      onClick={() => revealViduKey(r)}
                      title="Click to reveal & copy (audited)"
                    >
                      {mask(r.vidu_api_key)}
                    </button>
                  )}
                </TableCell>
                <TableCell>
                  <span className={`text-xs font-heading px-2 py-0.5 rounded-full ${
                    r.is_active ? "bg-primary/20 text-primary" : "bg-destructive/20 text-destructive"
                  }`}>{r.is_active ? "active" : "inactive"}</span>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{r.note || "—"}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{new Date(r.created_at).toLocaleDateString()}</TableCell>
                <TableCell className="text-right">
                  <div className="flex gap-1 justify-end">
                    {r.is_active ? (
                      <Button size="sm" variant="outline" className="font-heading text-xs" onClick={() => setConfirmDeactivateVidu(r)}>Deactivate</Button>
                    ) : (
                      <Button size="sm" variant="outline" className="font-heading text-xs" onClick={() => setViduActive(r, true)}>Activate</Button>
                    )}
                    <Button size="sm" variant="outline" className="font-heading text-xs border-destructive/30 text-destructive hover:bg-destructive/10" onClick={() => setConfirmRemoveVidu(r)}>Remove</Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
            {!viduLoading && viduPool.length === 0 && (
              <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground text-sm py-8">No Vidu keys in the pool yet.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
        </div>
      </div>

      <div className="glass rounded-xl overflow-hidden">
        <div className="p-4 border-b border-border">
          <h3 className="text-sm font-heading font-semibold text-foreground flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-500" /> Unmonitored session gaps (last 7 days)
          </h3>
          <p className="text-xs text-muted-foreground mt-1">
            Sessions that started normally, then went silent long enough that we had to force-close them without a
            heartbeat, the same signature you'd see from someone bypassing our own billing while keeping the raw
            connection alive, since nothing here can actually terminate the Decart side of a live connection.{" "}
            <strong>This is not proof of abuse</strong>: a single occurrence is completely normal (closed laptop,
            dead wifi, crashed tab). Only users with a repeated pattern are listed. Use judgment; rotate the pool key
            above if you confirm deliberate abuse.
          </p>
        </div>
        <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="font-heading text-xs">User</TableHead>
              <TableHead className="font-heading text-xs">Incidents (7d)</TableHead>
              <TableHead className="font-heading text-xs">Unmonitored time</TableHead>
              <TableHead className="font-heading text-xs">Key(s)</TableHead>
              <TableHead className="font-heading text-xs">Last incident</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {bypassSignals.map((s) => (
              <TableRow key={s.user_id}>
                <TableCell className="text-xs">{s.display_name || s.user_email || s.user_id.slice(0, 8)}</TableCell>
                <TableCell className="text-xs">
                  <span className="font-heading font-semibold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-500">
                    {s.incident_count}
                  </span>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{formatUnmonitored(s.total_unmonitored_ms)} (minimum, actual could be more)</TableCell>
                <TableCell className="text-xs text-muted-foreground">{s.key_labels || "—"}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{new Date(s.last_incident_at).toLocaleString()}</TableCell>
              </TableRow>
            ))}
            {!bypassLoading && bypassSignals.length === 0 && (
              <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground text-sm py-8">No repeated unmonitored-gap patterns in the last 7 days.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
        </div>
      </div>

      <Dialog open={showAdd} onOpenChange={setShowAdd}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">Add a Decart key to the shared pool</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label className="font-heading text-xs">Decart API key</Label>
              <Input value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="dct_..." className="font-mono text-xs" />
            </div>
            <div className="space-y-1.5">
              <Label className="font-heading text-xs">Note (optional)</Label>
              <Input value={newNote} onChange={(e) => setNewNote(e.target.value)} placeholder="e.g. secondary account, added Aug 2026" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowAdd(false)} className="font-heading text-xs">Cancel</Button>
            <Button onClick={addKey} disabled={saving} className="font-heading text-xs">{saving ? "Adding…" : "Add to pool"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirmRemove} onOpenChange={(o) => !o && setConfirmRemove(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">Remove this Decart key?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            This permanently deletes the key from the pool. Any session currently using it keeps working until it ends,
            but no new session will ever be assigned it again.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmRemove(null)} className="font-heading text-xs">Cancel</Button>
            <Button variant="destructive" onClick={() => confirmRemove && removeKey(confirmRemove)} className="font-heading text-xs">Remove</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirmDeactivate} onOpenChange={(o) => !o && setConfirmDeactivate(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">Deactivate this Decart key?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Every paid user's studio session draws its real Decart credential at random from the active pool. Deactivating
            this key stops new sessions from being assigned it immediately; sessions already using it keep working until
            they end. This action is logged in the admin audit trail.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeactivate(null)} className="font-heading text-xs">Cancel</Button>
            <Button variant="destructive" onClick={() => confirmDeactivate && setActive(confirmDeactivate, false)} className="font-heading text-xs">Deactivate</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showAddVidu} onOpenChange={setShowAddVidu}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">Add a Vidu key to the shared pool</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label className="font-heading text-xs">Vidu API key</Label>
              <Input value={newViduKey} onChange={(e) => setNewViduKey(e.target.value)} placeholder="vda_..." className="font-mono text-xs" />
            </div>
            <div className="space-y-1.5">
              <Label className="font-heading text-xs">Note (optional)</Label>
              <Input value={newViduNote} onChange={(e) => setNewViduNote(e.target.value)} placeholder="e.g. Global account, added Oct 2026" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowAddVidu(false)} className="font-heading text-xs">Cancel</Button>
            <Button onClick={addViduKey} disabled={viduSaving} className="font-heading text-xs">{viduSaving ? "Adding…" : "Add to pool"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirmRemoveVidu} onOpenChange={(o) => !o && setConfirmRemoveVidu(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">Remove this Vidu key?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            This permanently deletes the key from the pool. Any session currently using it keeps working until it ends,
            but no new session will ever be assigned it again.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmRemoveVidu(null)} className="font-heading text-xs">Cancel</Button>
            <Button variant="destructive" onClick={() => confirmRemoveVidu && removeViduKey(confirmRemoveVidu)} className="font-heading text-xs">Remove</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirmDeactivateVidu} onOpenChange={(o) => !o && setConfirmDeactivateVidu(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">Deactivate this Vidu key?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            While Vidu is the active provider, every new session draws its real Vidu credential at random from the
            active pool. Deactivating this key stops new sessions from being assigned it immediately; sessions
            already using it keep working until they end. This action is logged in the admin audit trail.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeactivateVidu(null)} className="font-heading text-xs">Cancel</Button>
            <Button variant="destructive" onClick={() => confirmDeactivateVidu && setViduActive(confirmDeactivateVidu, false)} className="font-heading text-xs">Deactivate</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirmProvider} onOpenChange={(o) => !o && setConfirmProvider(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">
              Switch the active provider to {confirmProvider && PROVIDER_NAMES[confirmProvider]}?
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {confirmProvider && PROVIDER_SWITCH_NOTES[confirmProvider]}
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmProvider(null)} className="font-heading text-xs">Cancel</Button>
            <Button onClick={() => confirmProvider && setActiveProvider(confirmProvider)} disabled={providerSaving} className="font-heading text-xs">
              {providerSaving ? "Switching…" : "Switch"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmLock} onOpenChange={(o) => !o && setConfirmLock(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">Lock the studio for every user?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            No user, trial or paid, will be able to start a new studio session until you unlock it again. They'll see
            the reason you entered. Sessions already connected right now are not interrupted.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmLock(false)} className="font-heading text-xs">Cancel</Button>
            <Button variant="destructive" onClick={() => setStudioLock(true)} disabled={lockSaving} className="font-heading text-xs">
              {lockSaving ? "Locking…" : "Lock studio"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
