import { useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Loader2, X, Zap } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { ENGINE_NEEDED } from "@/lib/eliteEngine";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface EngineState {
  /** Asking this user makes sense: see elite_engine_state() in the database. */
  offered: boolean;
  state: "off" | "starting" | "ready";
  minutes: number;
}

const POLL_MS = 15000;

/**
 * Asks once per browser session, after sign-in, whether the user is going live soon, and starts a
 * GPU for them if so. Nothing runs while nobody is live, and a GPU takes minutes to start. Saying
 * no (or connecting early) never blocks anyone: the session simply runs without it.
 */
export default function GoingLiveSoon() {
  const { user } = useAuth();
  const { toast } = useToast();
  const { pathname } = useLocation();
  const [engine, setEngine] = useState<EngineState | null>(null);
  const [ask, setAsk] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const askedKey = user ? `going-live-asked-${user.id}` : null;

  const call = useCallback(async (name: "elite_engine_state" | "elite_engine_request") => {
    const { data, error } = await supabase.rpc(name as any);
    if (error || !data) return null; // never in the user's way
    setEngine(data as unknown as EngineState);
    return data as unknown as EngineState;
  }, []);

  useEffect(() => {
    if (!askedKey) return;
    let cancelled = false;
    void call("elite_engine_state").then((s) => {
      if (cancelled || !s?.offered) return;
      if (s.state === "starting") setWaiting(true); // asked before a reload, or on another page
      else if (s.state === "off" && !sessionStorage.getItem(askedKey)) setAsk(true);
    });
    return () => { cancelled = true; };
  }, [askedKey, call]);

  // Connect was pressed with no GPU free: start one instead of only turning the user away.
  useEffect(() => {
    if (!askedKey) return;
    const onNeeded = async () => {
      sessionStorage.setItem(askedKey, "1");
      setAsk(false);
      const s = await call("elite_engine_request");
      if (s && s.state !== "off") setWaiting(true);
      else toast({ title: "No live engine is free right now", description: "Please try again in about 5 minutes. No studio time was used.", variant: "destructive" });
    };
    window.addEventListener(ENGINE_NEEDED, onNeeded);
    return () => window.removeEventListener(ENGINE_NEEDED, onNeeded);
  }, [askedKey, call, toast]);

  const preparing = waiting && engine?.state !== "ready";
  useEffect(() => {
    if (!preparing) return;
    const iv = setInterval(() => {
      void call("elite_engine_state").then((s) => { if (s?.state === "off") setWaiting(false); });
    }, POLL_MS);
    return () => clearInterval(iv);
  }, [preparing, call]);

  const answer = async (yes: boolean) => {
    if (askedKey) sessionStorage.setItem(askedKey, "1");
    if (yes) {
      setBusy(true);
      const s = await call("elite_engine_request");
      setBusy(false);
      setWaiting(!!s && s.state !== "off");
    }
    setAsk(false);
  };

  return (
    <>
      <Dialog open={ask} onOpenChange={(open) => { if (!open) void answer(false); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="font-heading">Going live soon?</DialogTitle>
            <DialogDescription>
              We can get your live studio engine ready now. It takes about {engine?.minutes} minutes, and we'll tell you when it's ready.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => void answer(false)} disabled={busy} className="font-heading">Not now</Button>
            <Button onClick={() => void answer(true)} disabled={busy} className="font-heading">{busy ? "Starting…" : "Yes, get it ready"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {waiting && engine && (
        <div role="status" className="fixed bottom-4 left-4 z-40 max-w-[calc(100vw-2rem)] glass border border-border rounded-xl px-4 py-3 flex items-center gap-3 text-sm">
          {preparing ? <Loader2 className="w-4 h-4 shrink-0 animate-spin text-primary" /> : <Zap className="w-4 h-4 shrink-0 text-primary" />}
          <span>
            {preparing
              ? `Getting your live engine ready: about ${engine.minutes} min left.`
              : pathname.startsWith("/studio") ? "Your live engine is ready. Press Connect." : <>Your live engine is ready. <Link to="/studio" className="text-primary underline">Open the studio</Link></>}
          </span>
          <button type="button" aria-label="Close" onClick={() => setWaiting(false)} className="text-muted-foreground hover:text-foreground"><X className="w-4 h-4" /></button>
        </div>
      )}
    </>
  );
}
