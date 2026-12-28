// Deploy with verify_jwt = false: this API checks its own keys.
import { createClient } from "npm:@supabase/supabase-js@2";
import { handle } from "../_platform/handler.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const config = {
  turnUrls: (Deno.env.get("PLATFORM_TURN_URLS") ?? "").split(",").map((v) => v.trim()).filter(Boolean),
  turnSecret: Deno.env.get("PLATFORM_TURN_SECRET") ?? "",
};

Deno.serve((req) => handle(req, async (name, args) => {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}, config));
