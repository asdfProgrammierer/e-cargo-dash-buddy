import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { buildTrackingUrl } from "../_shared/site-url.ts";
import { applyEtaShift, computeEtaShiftMs } from "../_shared/eta-shift.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

const ALLOWED = new Set(["erledigt", "uebersprungen", "offen"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Nicht authentifiziert" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData.user) {
      return new Response(JSON.stringify({ error: "Ungültige Sitzung" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json();
    const stopId: string = body.stop_id;
    const status: string = body.status;
    const reason: string | undefined = body.reason?.trim() || undefined;
    const deliveryMode: string | undefined = body.delivery_mode?.trim() || undefined;
    const deliveryNote: string | undefined = body.delivery_note?.trim() || undefined;
    const deliveryRecipient: string | undefined = body.delivery_recipient?.trim() || undefined;
    const signatureBase64: string | undefined = body.signature_base64;
    const photoBase64: string | undefined = body.photo_base64;
    const completedLat: number | undefined =
      typeof body.completed_lat === "number" ? body.completed_lat : undefined;
    const completedLng: number | undefined =
      typeof body.completed_lng === "number" ? body.completed_lng : undefined;
    const completedAccuracy: number | undefined =
      typeof body.completed_accuracy_m === "number" ? body.completed_accuracy_m : undefined;

    if (!stopId || !ALLOWED.has(status)) {
      return new Response(JSON.stringify({ error: "Ungültige Eingabe" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (status === "uebersprungen" && !reason) {
      return new Response(JSON.stringify({ error: "Grund ist erforderlich" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    // Validate delivery mode against admin-configured table
    if (status === "erledigt") {
      const modeKey = deliveryMode ?? "persoenlich";
      const { data: modeRow } = await admin
        .from("delivery_modes")
        .select("key, active, photo_required, signature_required, recipient_name_required")
        .eq("key", modeKey)
        .maybeSingle();
      if (!modeRow || !modeRow.active) {
        return new Response(JSON.stringify({ error: "Übergabe-Art nicht verfügbar" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (modeRow.photo_required && !photoBase64) {
        return new Response(JSON.stringify({ error: "Foto ist Pflicht für diese Übergabe-Art" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (modeRow.signature_required && !signatureBase64) {
        return new Response(JSON.stringify({ error: "Unterschrift ist Pflicht für diese Übergabe-Art" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (modeRow.recipient_name_required && !deliveryRecipient) {
        return new Response(JSON.stringify({ error: "Empfängername ist Pflicht für diese Übergabe-Art" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Verify driver owns this stop's route
    const { data: stop, error: stopErr } = await admin
      .from("route_stops")
      .select("id, order_id, route_id, status, eta, routes!inner(driver_id, drivers!inner(auth_user_id))")
      .eq("id", stopId)
      .maybeSingle();

    // Use a simpler verification via SQL function instead (must run as the user so auth.uid() is set)
    const { data: ownsStop } = await userClient.rpc("is_stop_route_driver", { _stop_id: stopId });
    if (!ownsStop) {
      return new Response(JSON.stringify({ error: "Kein Zugriff auf diesen Stopp" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (stopErr || !stop) {
      return new Response(JSON.stringify({ error: "Stopp nicht gefunden" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Auftragsspezifische Pflicht: Händler hat "Unterschrift erforderlich" gesetzt
    if (status === "erledigt" && !signatureBase64) {
      const { data: orderReq } = await admin
        .from("orders")
        .select("signature_required")
        .eq("id", stop.order_id)
        .maybeSingle();
      if (orderReq?.signature_required) {
        return new Response(
          JSON.stringify({ error: "Für diesen Auftrag ist eine Unterschrift erforderlich" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }

    const stopUpdate: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
    if (reason) stopUpdate.notiz = reason;
    let completedAt = new Date();
    if (typeof body.completed_at === "string") {
      const c = new Date(body.completed_at);
      const now = Date.now();
      if (!isNaN(c.getTime()) && c.getTime() <= now + 5 * 60_000 && c.getTime() >= now - 48 * 3600_000) {
        completedAt = c;
      }
    }
    if (status === "erledigt") {
      stopUpdate.delivery_mode = deliveryMode ?? "persoenlich";
      stopUpdate.delivery_note = deliveryNote ?? null;
      stopUpdate.delivery_recipient = deliveryRecipient ?? null;
      stopUpdate.delivered_at = completedAt.toISOString();
    }
    if (status === "erledigt" || status === "uebersprungen") {
      if (completedLat !== undefined && completedLng !== undefined) {
        stopUpdate.completed_lat = completedLat;
        stopUpdate.completed_lng = completedLng;
        if (completedAccuracy !== undefined) {
          stopUpdate.completed_accuracy_m = completedAccuracy;
        }
      }
    }

    // Upload signature if provided (only meaningful for erledigt)
    let signatureUrl: string | null = null;
    if (status === "erledigt" && signatureBase64 && stop?.order_id) {
      try {
        const cleaned = signatureBase64.replace(/^data:image\/png;base64,/, "");
        const bytes = Uint8Array.from(atob(cleaned), (c) => c.charCodeAt(0));
        const path = `stops/${stopId}/orders/${stop.order_id}/${Date.now()}.png`;
        const { error: upErr } = await admin.storage
          .from("delivery-signatures")
          .upload(path, bytes, { contentType: "image/png", upsert: true });
        if (!upErr) {
          signatureUrl = path;
          stopUpdate.signature_url = path;
        } else {
          console.error("signature upload failed", upErr);
        }
      } catch (e) {
        console.error("signature decode failed", e);
      }
    }

    // Upload delivery photo (required for briefkasten/nachbar handovers)
    if (status === "erledigt" && photoBase64 && stop?.order_id) {
      try {
        const match = photoBase64.match(/^data:image\/(\w+);base64,(.+)$/);
        const ext = match ? match[1].toLowerCase() : "jpg";
        const raw = match ? match[2] : photoBase64;
        const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
        const path = `stops/${stopId}/orders/${stop.order_id}/${Date.now()}.${ext === "jpeg" ? "jpg" : ext}`;
        const contentType = ext === "png" ? "image/png" : "image/jpeg";
        const { error: upErr } = await admin.storage
          .from("delivery-photos")
          .upload(path, bytes, { contentType, upsert: true });
        if (!upErr) {
          stopUpdate.delivery_photo_url = path;
        } else {
          console.error("photo upload failed", upErr);
        }
      } catch (e) {
        console.error("photo decode failed", e);
      }
    }

    const { error: rsErr } = await admin.from("route_stops").update(stopUpdate).eq("id", stopId);
    if (rsErr) {
      return new Response(JSON.stringify({ error: rsErr.message }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (stop.order_id) {
      const { data: order } = await admin
        .from("orders")
        .select("status, user_id, auftrags_nr, empfaenger_name, empfaenger_email, empfaenger_adresse, empfaenger_plz, empfaenger_stadt, tracking_token, delivery_attempts")
        .eq("id", stop.order_id)
        .maybeSingle();

      let newOrderStatus: string | null = null;
      let attemptNumber = order?.delivery_attempts ?? 0;
      let isUnconfirmed = false;

      if (status === "erledigt") {
        newOrderStatus = "zugestellt";
      } else if (status === "uebersprungen" && order) {
        attemptNumber = (order.delivery_attempts ?? 0) + 1;
        // Always mark as nicht_zugestellt + unconfirmed; admin must decide retry/final.
        newOrderStatus = "nicht_zugestellt";
        isUnconfirmed = true;
      }

      if (newOrderStatus && order) {
        const statusChanged =
          order.status !== newOrderStatus || isUnconfirmed;

        const orderUpdate: Record<string, unknown> = {
          status: newOrderStatus,
          updated_at: new Date().toISOString(),
        };
        if (newOrderStatus === "zugestellt") orderUpdate.delivered_at = new Date().toISOString();
        if (status === "uebersprungen") {
          orderUpdate.delivery_attempts = attemptNumber;
          orderUpdate.delivery_unconfirmed = true;
        }

        if (statusChanged) {
          await admin.from("orders").update(orderUpdate).eq("id", stop.order_id);
        }

        if (statusChanged && status === "uebersprungen") {
          await admin.from("order_status_history").insert({
            order_id: stop.order_id,
            user_id: order.user_id,
            status: "nicht_zugestellt",
            reason: reason
              ? `Zustellversuch ${attemptNumber} nicht erfolgreich: ${reason}`
              : `Zustellversuch ${attemptNumber} leider nicht erfolgreich`,
            changed_by: userData.user.id,
          });
        }

        // Push an Admins: Freigabe erforderlich
        if (statusChanged && status === "uebersprungen") {
          try {
            const pushTitle = `Auftrag ${order.auftrags_nr}: Zustellversuch ${attemptNumber} fehlgeschlagen – Freigabe erforderlich`;
            const pushBody = [order.empfaenger_name, reason].filter(Boolean).join(" · ");
            await admin.functions.invoke("send-push", {
              body: {
                audience: "admins",
                payload: {
                  title: pushTitle,
                  body: pushBody || "Bestätigung erforderlich",
                  url: "/admin/auftraege",
                  tag: `order-${stop.order_id}`,
                },
              },
            });
          } catch (pe) {
            console.error("admin push failed", pe);
          }
        }

        // Send status email to recipient
        try {
          if (!statusChanged) {
            // Already in target status — skip duplicate notification.
          } else {
          const email = (order?.empfaenger_email ?? "").trim();
          if (email) {
            const { data: p } = await admin
              .from("profiles")
              .select("firma_name, ansprechpartner")
              .eq("user_id", order.user_id)
              .maybeSingle();
            const haendlerName = (p?.firma_name?.trim() || p?.ansprechpartner?.trim() || "Ihr Händler");
            const lieferadresse = [
              order.empfaenger_name,
              order.empfaenger_adresse,
              [order.empfaenger_plz, order.empfaenger_stadt].filter(Boolean).join(" "),
            ].filter((x) => x && String(x).trim().length > 0).join(", ");
            const trackingUrl = buildTrackingUrl(order.tracking_token, req);
            const templateData: Record<string, string> = {
              kundenname: order.empfaenger_name,
              haendlerName,
              auftragsNr: order.auftrags_nr,
              lieferadresse,
              trackingUrl,
              reviewUrl: "https://g.page/r/Ce31_KA3ZK4BEAE/review",
            };

            let templateName: string;
            let idempotencyKey: string;
            if (newOrderStatus === "zugestellt") {
              templateName = "order-zugestellt";
              idempotencyKey = `order-status-${stop.order_id}-zugestellt`;
              const modeMap: Record<string, string> = {
                persoenlich: "Persönlich übergeben",
                briefkasten: "In den Briefkasten gelegt",
                nachbar: "Beim Nachbarn abgegeben",
                bemerkung: "Mit Bemerkung zugestellt",
              };
              const modeKey = (deliveryMode ?? "persoenlich") as string;
              templateData.uebergabeArt = modeMap[modeKey] ?? modeKey;
              if (modeKey === "nachbar" && deliveryRecipient) {
                templateData.nachbarName = deliveryRecipient;
              }
              if (deliveryNote) templateData.uebergabeBemerkung = deliveryNote;
            } else {
              // Zustellversuch fehlgeschlagen — Admin entscheidet über weitere Schritte
              templateName = "order-zustellversuch-fehlgeschlagen";
              idempotencyKey = `order-status-${stop.order_id}-attempt-${attemptNumber}`;
              templateData.attemptNumber = String(attemptNumber);
              templateData.nextAttemptNumber = String(attemptNumber + 1);
              if (reason) templateData.reason = reason;
            }

            const { error: mailErr } = await userClient.functions.invoke("send-app-email", {
              body: { templateName, recipientEmail: email, orderId: stop.order_id, idempotencyKey, templateData },
            });
            if (mailErr) console.error("status email failed", stop.order_id, mailErr);
          }
          }
        } catch (mailEx) {
          console.error("status email error", mailEx);
        }
      }
    }

    // Alle Kundenstopps erledigt -> Route bleibt aktiv, damit die Arbeitszeit
    // bis zur Ankunft am Depot weiterläuft. Der Fahrer beendet die Tour erst
    // manuell am Depot (driver-complete-route).
    let allStopsDone = false;
    let etaShiftMinutes: number | null = null;
    let endDepot: {
      id: string;
      name: string;
      strasse: string;
      plz: string;
      stadt: string;
      lat: number | null;
      lng: number | null;
    } | null = null;

    if (stop?.route_id) {
      // Dynamische ETA-Anpassung: nach jedem 3. abgeschlossenen Stopp (erledigt oder übersprungen)
      // werden alle noch offenen Stopps um die Abweichung verschoben, sofern |Abweichung| >= 10 Min.
      const justFinished =
        stop.status === "offen" && (status === "erledigt" || status === "uebersprungen");
      if (justFinished && stop.eta) {
        const { count: finishedCount } = await admin
          .from("route_stops")
          .select("id", { count: "exact", head: true })
          .eq("route_id", stop.route_id)
          .in("status", ["erledigt", "uebersprungen"]);

        const shiftMs = computeEtaShiftMs(finishedCount ?? 0, stop.eta as string, completedAt);
        if (shiftMs !== null) {
          const { data: openStops } = await admin
            .from("route_stops")
            .select("id, eta")
            .eq("route_id", stop.route_id)
            .eq("status", "offen")
            .not("eta", "is", null);

          if (openStops && openStops.length > 0) {
            await Promise.all(
              openStops.map((s: { id: string; eta: string | null }) => {
                const nextEta = applyEtaShift(s.eta, shiftMs);
                return nextEta
                  ? admin.from("route_stops").update({ eta: nextEta }).eq("id", s.id)
                  : Promise.resolve();
              }),
            );
            etaShiftMinutes = Math.round(shiftMs / 60_000);
          }
        }
      }

      const { count: openCount } = await admin
        .from("route_stops")
        .select("id", { count: "exact", head: true })
        .eq("route_id", stop.route_id)
        .eq("status", "offen");

      if ((openCount ?? 0) === 0) {
        allStopsDone = true;

        const { data: routeRow } = await admin
          .from("routes")
          .select("end_depot_id, start_depot_id")
          .eq("id", stop.route_id)
          .maybeSingle();

        let depotId = routeRow?.end_depot_id ?? routeRow?.start_depot_id ?? null;
        if (!depotId) {
          const { data: def } = await admin
            .from("depots")
            .select("id")
            .eq("is_default", true)
            .maybeSingle();
          depotId = def?.id ?? null;
        }
        if (depotId) {
          const { data: depot } = await admin
            .from("depots")
            .select("id, name, strasse, plz, stadt, lat, lng")
            .eq("id", depotId)
            .maybeSingle();
          if (depot) {
            endDepot = {
              id: depot.id,
              name: depot.name,
              strasse: depot.strasse,
              plz: depot.plz,
              stadt: depot.stadt,
              lat: depot.lat != null ? Number(depot.lat) : null,
              lng: depot.lng != null ? Number(depot.lng) : null,
            };
          }
        }
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        all_stops_done: allStopsDone,
        end_depot: endDepot,
        eta_shift_minutes: etaShiftMinutes,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ error: (e as Error).message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});