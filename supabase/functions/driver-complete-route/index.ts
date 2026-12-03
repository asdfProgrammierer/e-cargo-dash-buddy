import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

// Beendet eine Route manuell, nachdem der Fahrer am Depot angekommen ist.
// Nur der zugeteilte Fahrer darf das, und nur wenn alle Kundenstopps
// erledigt sind. Die Arbeitszeit-Session endet erst jetzt – die Rückfahrt
// zum Depot zählt damit in die Stundenerfassung.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Nicht authentifiziert" }, 401);

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData.user) return json({ error: "Ungültige Sitzung" }, 401);

    const body = await req.json().catch(() => ({}));
    const routeId: string | undefined =
      typeof body?.route_id === "string" ? body.route_id : undefined;
    if (!routeId) return json({ error: "route_id fehlt" }, 400);

    const { data: owns } = await userClient.rpc("is_route_driver", { _route_id: routeId });
    if (!owns) return json({ error: "Kein Zugriff auf diese Route" }, 403);

    const { data: route } = await admin
      .from("routes")
      .select("id, status")
      .eq("id", routeId)
      .maybeSingle();
    if (!route) return json({ error: "Route nicht gefunden" }, 404);
    if (route.status === "abgeschlossen") {
      return json({ error: "Route ist bereits abgeschlossen" }, 409);
    }

    const { count: openCount } = await admin
      .from("route_stops")
      .select("id", { count: "exact", head: true })
      .eq("route_id", routeId)
      .eq("status", "offen");
    if ((openCount ?? 0) > 0) {
      return json(
        { error: "Es sind noch Kundenstopps offen – bitte zuerst alle Stopps abschließen." },
        409,
      );
    }

    const now = new Date().toISOString();
    const { error: updErr } = await admin
      .from("routes")
      .update({ status: "abgeschlossen", updated_at: now })
      .eq("id", routeId);
    if (updErr) return json({ error: updErr.message }, 400);

    // Arbeitszeit-Session beenden; läuft sie schon nicht mehr (z. B. per
    // Auto-End bei Depoterreichung), ist der Aufruf ein No-op.
    try {
      await userClient.rpc("driver_end_work_session", { _reason: "manual" });
    } catch (e) {
      console.error("end work session failed", e);
    }

    return json({ ok: true });
  } catch (e) {
    console.error("driver-complete-route error", e);
    return json({ error: (e as Error).message }, 500);
  }
});
