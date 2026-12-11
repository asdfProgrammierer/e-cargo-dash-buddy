import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { DriverLayout } from "@/components/driver/DriverLayout";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { Loader2, Navigation, Phone, CheckCircle2, XCircle, Package, MapPin, ArrowRight, PenLine, Play, Home, MessageSquare, Camera, Radio } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { SignaturePad, type SignaturePadHandle } from "@/components/driver/SignaturePad";
import { buildOrderPdfBlob, type BuildOrderPdfOverrides } from "@/lib/orderPdf";
import { useDeliveryModes } from "@/hooks/useDeliveryModes";
import type { Order } from "@/types/order";
import { getCurrentGps } from "@/lib/gps";
import { startBackgroundGpsWatcher } from "@/lib/backgroundGps";
import { Capacitor } from "@capacitor/core";
import { driverBtn } from "@/lib/driverButtonConfig";
import { sameAddressStops, totalParcels } from "@/lib/driverSameAddress";
import { needsNotificationCard } from "@/lib/driverNotificationCard";
import {
  enqueueDelivery,
  onDeliverySynced,
  onDeliveryFailed,
  listQueued,
  cacheRoute,
  readCachedRoute,
} from "@/lib/offlineDeliveryQueue";

interface Stop {
  id: string;
  position: number;
  status: string;
  eta: string | null;
  notiz: string | null;
  order: {
    id: string;
    auftrags_nr: string;
    absender_name: string;
    empfaenger_name: string;
    empfaenger_adresse: string;
    empfaenger_plz: string;
    empfaenger_stadt: string;
    empfaenger_telefon: string | null;
    empfaenger_email?: string | null;
    pakete: number;
    notizen: string | null;
    lat: number | null;
    lng: number | null;
    signature_required?: boolean | null;
  } | null;
}

interface Depot {
  id: string;
  name: string;
  strasse: string;
  plz: string;
  stadt: string;
  lat: number | null;
  lng: number | null;
}

const REASONS = [
  "Empfänger nicht angetroffen",
  "Adresse nicht auffindbar",
  "Annahme verweigert",
  "Beschädigt",
  "Sonstiges",
];

type DeliveryModeKey = string;

// Trennt den vom Kunden gepflegten Lieferanweisungs-Block von sonstigen Notizen.
const INSTRUCTION_START = "--- Lieferanweisung des Kunden ---";
const INSTRUCTION_END = "--- Ende Lieferanweisung ---";

function splitNotes(raw: string | null | undefined): {
  customerInstructions: string | null;
  internalNotes: string | null;
} {
  if (!raw) return { customerInstructions: null, internalNotes: null };
  const startIdx = raw.indexOf(INSTRUCTION_START);
  if (startIdx === -1) return { customerInstructions: null, internalNotes: raw.trim() || null };
  const endIdx = raw.indexOf(INSTRUCTION_END, startIdx);
  if (endIdx === -1) {
    const block = raw.slice(startIdx + INSTRUCTION_START.length).trim();
    const before = raw.slice(0, startIdx).trim();
    return { customerInstructions: block || null, internalNotes: before || null };
  }
  const block = raw.slice(startIdx + INSTRUCTION_START.length, endIdx).trim();
  const before = raw.slice(0, startIdx).trim();
  const after = raw.slice(endIdx + INSTRUCTION_END.length).trim();
  const internal = [before, after].filter(Boolean).join("\n\n").trim();
  return { customerInstructions: block || null, internalNotes: internal || null };
}

const DriverRouteDetailPage = () => {
  const { id } = useParams<{ id: string }>();
  const { modes: deliveryModes } = useDeliveryModes({ onlyActive: true });
  const [routeName, setRouteName] = useState("Route");
  const [routeStatus, setRouteStatus] = useState<string>("geplant");
  const [endDepot, setEndDepot] = useState<Depot | null>(null);
  const [startingRoute, setStartingRoute] = useState(false);
  const [finishingRoute, setFinishingRoute] = useState(false);
  const [stops, setStops] = useState<Stop[]>([]);
  const stopsRef = useRef<Stop[]>([]);
  useEffect(() => { stopsRef.current = stops; }, [stops]);
  const [loading, setLoading] = useState(true);
  const [activeStop, setActiveStop] = useState<Stop | null>(null);
  const [reason, setReason] = useState(REASONS[0]);
  const [extraNote, setExtraNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittedIdsRef = useRef<Set<string>>(new Set());

  // Delivery confirmation sheet state
  const [deliverStop, setDeliverStop] = useState<Stop | null>(null);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryModeKey>("persoenlich");
  const [deliveryNote, setDeliveryNote] = useState("");
  const [deliveryRecipient, setDeliveryRecipient] = useState("");
  const sigPadRef = useRef<SignaturePadHandle>(null);
  const [signatureOpen, setSignatureOpen] = useState(false);
  const [hasSignature, setHasSignature] = useState(false);
  // Captured signature data URL — kept in state so it survives the
  // Signature-Sheet unmount (Radix unmounts SheetContent on close, which
  // otherwise resets the canvas and we'd send a null signature).
  const [signatureDataUrl, setSignatureDataUrl] = useState<string | null>(null);
  const [photoDataUrl, setPhotoDataUrl] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const activeMode = deliveryModes.find((m) => m.key === deliveryMode) ?? null;
  // Unterschrift ist Pflicht, wenn die Übergabe-Art es verlangt ODER der
  // Händler beim Auftrag "Unterschrift erforderlich" gesetzt hat.
  const orderRequiresSignature = deliverStop?.order?.signature_required === true;
  const signatureMandatory = !!activeMode?.signature_required || orderRequiresSignature;

  const load = async () => {
    if (!id) return;
    const { data: route } = await supabase
      .from("routes")
      .select("name, status, end_depot_id, start_depot_id")
      .eq("id", id)
      .maybeSingle();
    if (route) {
      setRouteName(route.name);
      setRouteStatus(route.status);
      const depotId = route.end_depot_id ?? route.start_depot_id ?? null;
      if (depotId) {
        const { data: depot } = await supabase
          .from("depots")
          .select("id, name, strasse, plz, stadt, lat, lng")
          .eq("id", depotId)
          .maybeSingle();
        if (depot) {
          setEndDepot({
            id: depot.id,
            name: depot.name,
            strasse: depot.strasse,
            plz: depot.plz,
            stadt: depot.stadt,
            lat: depot.lat != null ? Number(depot.lat) : null,
            lng: depot.lng != null ? Number(depot.lng) : null,
          });
        }
      }
    }

    const { data, error } = await supabase
      .from("route_stops")
      .select(
        "id, position, status, eta, notiz, order_id, orders(id, auftrags_nr, absender_name, empfaenger_name, empfaenger_adresse, empfaenger_plz, empfaenger_stadt, empfaenger_telefon, empfaenger_email, pakete, notizen, lat, lng, signature_required)",
      )
      .eq("route_id", id)
      .order("position", { ascending: true });

    let mapped: Stop[];
    if (error || !data) {
      // Offline: letzte bekannte Stoppliste anzeigen statt leerer Liste.
      const cached = readCachedRoute<{ stops: Stop[] }>(id);
      if (!cached && stopsRef.current.length === 0) { setLoading(false); return; }
      mapped = cached?.stops ?? stopsRef.current;
    } else {
      mapped = data.map((s: any) => ({
        id: s.id,
        position: s.position,
        status: s.status,
        eta: s.eta,
        notiz: s.notiz,
        order: s.orders,
      }));
      cacheRoute(id, { stops: mapped });
    }
    // Noch nicht übertragene Bestätigungen behalten ihren lokalen Status.
    const queued = await listQueued().catch((): Awaited<ReturnType<typeof listQueued>> => []);
    const queuedStatus = new Map<string, string>(queued.map((q) => [q.id, q.body.status] as [string, string]));
    setStops(mapped.map((s) => (queuedStatus.has(s.id) ? { ...s, status: queuedStatus.get(s.id)! } : s)));
    setLoading(false);
  };

  useEffect(() => {
    load();
    // GPS-Berechtigung früh anfragen, damit der System-Dialog nicht erst
    // beim ersten Zustellabschluss erscheint (und dort den Submit blockiert).
    void (async () => {
      try {
        if (Capacitor.isNativePlatform()) {
          const { Geolocation } = await import("@capacitor/geolocation");
          const perm = await Geolocation.checkPermissions();
          if (perm.location !== "granted") {
            await Geolocation.requestPermissions();
          }
        } else if (typeof navigator !== "undefined" && "geolocation" in navigator) {
          // Browser/PWA: ein "warmer" Aufruf triggert die Permission-Bar.
          navigator.geolocation.getCurrentPosition(() => {}, () => {}, { timeout: 1 });
        }
      } catch {
        /* ignore */
      }
    })();
  }, [id]);

  // Live-Standort: alle 60s den GPS-Fix an die Datenbank senden, solange
  // die Route aktiv ist. Akkuschonend durch maximalAge + 60s-Intervall.
  const [gpsPermission, setGpsPermission] = useState<"granted" | "prompt" | "denied" | "unknown">("unknown");
  const [requestingGps, setRequestingGps] = useState(false);

  const checkGpsPermission = async () => {
    try {
      if (Capacitor.isNativePlatform()) {
        const { Geolocation } = await import("@capacitor/geolocation");
        const perm = await Geolocation.checkPermissions();
        setGpsPermission(perm.location === "granted" ? "granted" : perm.location === "denied" ? "denied" : "prompt");
        return;
      }
      if (typeof navigator !== "undefined" && "permissions" in navigator) {
        const p = await (navigator as any).permissions.query({ name: "geolocation" });
        setGpsPermission(p.state as any);
        p.onchange = () => setGpsPermission(p.state as any);
      } else {
        setGpsPermission("prompt");
      }
    } catch {
      setGpsPermission("prompt");
    }
  };

  useEffect(() => { void checkGpsPermission(); }, []);

  // Realtime: Aktualisiere Stopps + zugehörige Aufträge (z.B. Lieferanweisungen)
  // automatisch, ohne dass der Fahrer die Route neu öffnen muss.
  useEffect(() => {
    if (!id) return;
    const channel = supabase
      .channel(`driver-route-${id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "route_stops", filter: `route_id=eq.${id}` },
        () => { void load(); },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "routes", filter: `id=eq.${id}` },
        () => { void load(); },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "orders" },
        (payload) => {
          const newId = (payload.new as { id?: string } | null)?.id;
          if (!newId) return;
          // Nur reload, wenn der geänderte Auftrag Teil dieser Route ist.
          if (stopsRef.current.some((s) => s.order?.id === newId)) {
            void load();
          }
        },
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [id]);

  const requestGpsPermission = async () => {
    setRequestingGps(true);
    try {
      if (Capacitor.isNativePlatform()) {
        const { Geolocation } = await import("@capacitor/geolocation");
        const req = await Geolocation.requestPermissions();
        setGpsPermission(req.location === "granted" ? "granted" : req.location === "denied" ? "denied" : "prompt");
      } else {
        // Echter Aufruf → Browser zeigt den Permission-Dialog
        await new Promise<void>((resolve) => {
          navigator.geolocation.getCurrentPosition(
            () => { setGpsPermission("granted"); resolve(); },
            (err) => { setGpsPermission(err.code === err.PERMISSION_DENIED ? "denied" : "prompt"); resolve(); },
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
          );
        });
      }
      const fix = await getCurrentGps(15000);
      if (fix) {
        await supabase.rpc("driver_update_location", { _lat: fix.lat, _lng: fix.lng, _accuracy: fix.acc ?? null });
        toast.success("Live-Standort aktiviert");
      }
    } catch (e) {
      console.warn("[gps] request failed", e);
    } finally {
      setRequestingGps(false);
    }
  };

  useEffect(() => {
    if (routeStatus !== "aktiv") return;
    if (gpsPermission !== "granted") return;
    // Sicherstellen, dass eine Arbeitszeit-Session läuft (idempotent serverseitig).
    if (id) {
      void supabase.rpc("driver_start_work_session", { _route_id: id }).then(({ error }) => {
        if (error) console.warn("[work-session] ensure failed", error);
      });
    }
    let cancelled = false;
    const sendFix = async (fix: { lat: number; lng: number; acc: number } | null) => {
      if (cancelled || !fix) return;
      try {
        await supabase.rpc("driver_update_location", {
          _lat: fix.lat,
          _lng: fix.lng,
          _accuracy: fix.acc ?? null,
        });
      } catch (e) {
        console.warn("[driver-location] update failed", e);
      }
    };
    const ping = async () => {
      const fix = await getCurrentGps(15000);
      await sendFix(fix);
    };
    void ping();
    // Foreground-Fallback (Browser/PWA + Sicherheitsnetz auf nativ, falls
    // der Hintergrund-Watcher noch keine Bewegung gesehen hat).
    const iv = setInterval(() => { void ping(); }, 60_000);

    // Nativer Hintergrund-Watcher: läuft via Foreground-Service weiter,
    // wenn der Fahrer Maps oder WhatsApp öffnet. Liefert mind. alle 60s
    // einen Fix (gedrosselt), sobald sich das Gerät bewegt.
    let stopBg: (() => Promise<void>) | null = null;
    void (async () => {
      stopBg = await startBackgroundGpsWatcher((fix) => { void sendFix(fix); }, {
        minIntervalMs: 60_000,
        distanceFilterM: 25,
        notificationTitle: "e-cargo · Route aktiv",
        notificationText: "Standort wird für die laufende Route übertragen.",
      });
    })();

    return () => {
      cancelled = true;
      clearInterval(iv);
      void stopBg?.();
    };
  }, [routeStatus, gpsPermission]);

  const updateStatus = (
    stopId: string,
    status: "erledigt" | "uebersprungen",
    payload: {
      reason?: string;
      delivery_mode?: DeliveryModeKey;
      delivery_note?: string;
      delivery_recipient?: string;
      signature_base64?: string | null;
      photo_base64?: string | null;
      gps?: { lat: number; lng: number; acc?: number | null } | null;
      gpsPromise?: Promise<{ lat: number; lng: number; acc: number } | null>;
    } = {},
  ) => {
    // Sofort optimistisch aktualisieren und Sheet schließen → Fahrer kann weiterarbeiten.
    setStops((prev) => prev.map((s) => (s.id === stopId ? { ...s, status } : s)));
    setActiveStop(null);
    setDeliverStop(null);
    setExtraNote("");
    setDeliveryNote("");
    setDeliveryRecipient("");
    setDeliveryMode("persoenlich");
    const createdAt = new Date().toISOString();
    toast.success(
      status === "erledigt" ? "Zugestellt · lokal gesichert" : "Nicht zugestellt · lokal gesichert",
    );

    // Lokal sichern (inkl. Foto/Unterschrift) und dann automatisch senden.
    // Bei fehlendem Netz bleibt alles gespeichert und wird später nachgesendet.
    void (async () => {
      const gps =
        payload.gps ??
        (payload.gpsPromise ? await payload.gpsPromise : await getCurrentGps());
      try {
        await enqueueDelivery({
          id: stopId,
          routeId: id ?? "",
          createdAt,
          body: {
            stop_id: stopId,
            status,
            reason: payload.reason,
            delivery_mode: payload.delivery_mode,
            delivery_note: payload.delivery_note,
            delivery_recipient: payload.delivery_recipient,
            signature_base64: payload.signature_base64,
            photo_base64: payload.photo_base64,
            ...(gps ? { completed_lat: gps.lat, completed_lng: gps.lng, completed_accuracy_m: gps.acc } : {}),
          },
        });
      } catch (e) {
        console.error("enqueue failed", e);
        toast.error("Konnte nicht lokal gespeichert werden – bitte erneut bestätigen");
        await load();
      }
    })();
  };

  // Nach erfolgreichem Nachsenden: Lieferschein archivieren, Routenabschluss.
  useEffect(() => {
    const offSynced = onDeliverySynced(async ({ item, data }) => {
      if (item.routeId !== id) return;
      const b = item.body;
      const orderId = stopsRef.current.find((s) => s.id === b.stop_id)?.order?.id;
      if (b.status === "erledigt" && orderId) {
        const archived = await archiveDeliveryNote(b.stop_id, orderId, {
          signatureDataUrl: b.signature_base64 ?? null,
          photoDataUrl: b.photo_base64 ?? null,
          gps: b.completed_lat != null && b.completed_lng != null
            ? { lat: b.completed_lat, lng: b.completed_lng, acc: b.completed_accuracy_m ?? 0 }
            : null,
          deliveryMode: b.delivery_mode ?? null,
          deliveryNote: b.delivery_note ?? null,
          deliveryRecipient: b.delivery_recipient ?? null,
        });
        if (archived) toast.success("Lieferschein archiviert");
      }
      const result = data as { all_stops_done?: boolean; end_depot?: Depot | null } | null;
      if (result?.all_stops_done) {
        if (result.end_depot) setEndDepot(result.end_depot);
        toast.success("Alle Kundenstopps erledigt – bitte Tour am Depot beenden");
      }
      void load();
    });
    const offFailed = onDeliveryFailed((item, msg) => {
      if (item.routeId !== id) return;
      toast.error(`Übermittlung abgelehnt: ${msg}`);
      void load();
    });
    return () => { offSynced(); offFailed(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, endDepot]);

  const startRoute = async () => {
    if (!id) return;
    setStartingRoute(true);
    const { data, error } = await supabase.functions.invoke("driver-start-route", {
      body: { route_id: id },
    });
    setStartingRoute(false);
    if (error || (data as any)?.error) {
      toast.error((data as any)?.error ?? "Route konnte nicht gestartet werden");
      return;
    }
    toast.success("Route gestartet · Pakete sind unterwegs");
    setRouteStatus("aktiv");
    // Arbeitszeit-Erfassung starten (Stopp erfolgt automatisch beim letzten Stopp).
    void supabase.rpc("driver_start_work_session", { _route_id: id }).then(({ error }) => {
      if (error) console.warn("[work-session] start failed", error);
    });
    load();
  };

  const archiveDeliveryNote = async (
    stopId: string,
    orderId: string,
    overrides: BuildOrderPdfOverrides = {},
  ): Promise<boolean> => {
    try {
      // Load full order data needed for the PDF
      const { data: o, error: oErr } = await supabase
        .from("orders")
        .select(
          "id, auftrags_nr, absender_name, absender_adresse, empfaenger_name, empfaenger_adresse, empfaenger_plz, empfaenger_stadt, empfaenger_email, empfaenger_telefon, pakete, gewicht, package_length_cm, package_width_cm, package_height_cm, status, notizen, created_at",
        )
        .eq("id", orderId)
        .maybeSingle();
      if (oErr || !o) return false;

      const order: Order = {
        id: o.id,
        auftragsNr: o.auftrags_nr,
        absenderName: o.absender_name,
        absenderAdresse: o.absender_adresse ?? "",
        empfaengerName: o.empfaenger_name,
        empfaengerAdresse: o.empfaenger_adresse ?? "",
        empfaengerPlz: o.empfaenger_plz ?? "",
        empfaengerStadt: o.empfaenger_stadt,
        empfaengerEmail: o.empfaenger_email ?? undefined,
        empfaengerTelefon: o.empfaenger_telefon ?? undefined,
        pakete: o.pakete,
        gewicht: Number(o.gewicht),
        packageLengthCm: o.package_length_cm ? Number(o.package_length_cm) : undefined,
        packageWidthCm: o.package_width_cm ? Number(o.package_width_cm) : undefined,
        packageHeightCm: o.package_height_cm ? Number(o.package_height_cm) : undefined,
        status: o.status as Order["status"],
        erstelltAm: new Date(o.created_at).toLocaleDateString("de-DE"),
        notizen: o.notizen ?? undefined,
      };

      const blob = await buildOrderPdfBlob(order, overrides);
      const path = `orders/${orderId}/${stopId}-${Date.now()}.pdf`;
      const { error: upErr } = await supabase.storage
        .from("delivery-notes")
        .upload(path, blob, { contentType: "application/pdf", upsert: true });
      if (upErr) {
        console.error("delivery-note upload failed", upErr);
        return false;
      }
      const { error: updErr } = await supabase
        .from("route_stops")
        .update({ delivery_note_pdf_url: path })
        .eq("id", stopId);
      if (updErr) {
        console.error("delivery-note url save failed", updErr);
        return false;
      }
      return true;
    } catch (e) {
      console.error("archiveDeliveryNote error", e);
      return false;
    }
  };

  const openDeliverSheet = (s: Stop) => {
    setDeliverStop(s);
    const firstMode = deliveryModes[0]?.key ?? "persoenlich";
    setDeliveryMode(firstMode);
    setDeliveryNote("");
    setDeliveryRecipient("");
    setHasSignature(false);
    setSignatureOpen(false);
    setSignatureDataUrl(null);
    setPhotoDataUrl(null);
  };

  const submitDelivery = () => {
    if (!deliverStop) return;
    // Doppel-Tipp-Schutz: denselben Stopp nicht zweimal absenden.
    if (submittedIdsRef.current.has(deliverStop.id)) return;
    if (!activeMode) {
      toast.error("Übergabe-Art wählen");
      return;
    }
    if (activeMode.photo_required && !photoDataUrl) {
      toast.error("Foto ist für diese Übergabe-Art Pflicht");
      return;
    }
    if (activeMode.recipient_name_required && !deliveryRecipient.trim()) {
      toast.error("Empfängername ist Pflicht");
      return;
    }
    const sig = signatureDataUrl ?? sigPadRef.current?.toDataURL() ?? null;
    if (signatureMandatory && !sig) {
      toast.error("Unterschrift ist Pflicht");
      return;
    }
    // GPS schon jetzt anfordern – läuft parallel im Hintergrund, blockt den
    // Fahrer nicht. Wird im Edge-Call und im archivierten PDF verwendet.
    const gpsPromise = getCurrentGps();
    submittedIdsRef.current.add(deliverStop.id);
    setTimeout(() => submittedIdsRef.current.delete(deliverStop.id), 5000);
    updateStatus(deliverStop.id, "erledigt", {
      delivery_mode: deliveryMode,
      delivery_note: deliveryNote.trim() || undefined,
      delivery_recipient: deliveryRecipient.trim() || undefined,
      signature_base64: sig,
      photo_base64: photoDataUrl ?? undefined,
      gpsPromise,
    });
  };

  const handlePhotoSelected = async (file: File | null) => {
    if (!file) return;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result as string);
        r.onerror = () => reject(new Error("read failed"));
        r.readAsDataURL(file);
      });
      // Compress: max 1280px, JPEG q=0.7
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error("img failed"));
        i.src = dataUrl;
      });
      const maxSide = 1280;
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        setPhotoDataUrl(dataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      setPhotoDataUrl(canvas.toDataURL("image/jpeg", 0.7));
    } catch (e) {
      console.error(e);
      toast.error("Foto konnte nicht verarbeitet werden");
    }
  };

  const navigate = (s: Stop) => {
    const o = s.order;
    if (!o) return;

    const addrText = `${o.empfaenger_adresse}, ${o.empfaenger_plz} ${o.empfaenger_stadt}`;
    openMapsNavigation(addrText, o.lat, o.lng);
  };

  const navigateToDepot = (depot: Depot) => {
    const addrText = `${depot.strasse}, ${depot.plz} ${depot.stadt}`;
    openMapsNavigation(addrText, depot.lat, depot.lng);
  };

  // Tour manuell beenden, nachdem der Fahrer am Depot angekommen ist.
  // Endet die Arbeitszeit-Session und schließt die Route ab.
  const completeRoute = async () => {
    if (!id || finishingRoute) return;
    setFinishingRoute(true);
    const { data, error } = await supabase.functions.invoke("driver-complete-route", {
      body: { route_id: id },
    });
    setFinishingRoute(false);
    if (error || (data as any)?.error) {
      toast.error((data as any)?.error ?? "Tour konnte nicht beendet werden");
      return;
    }
    setRouteStatus("abgeschlossen");
    toast.success("Tour abgeschlossen – Arbeitszeit bis zur Depoterreichung erfasst");
    void load();
  };

  const openMapsNavigation = (addrText: string, lat: number | null, lng: number | null) => {
    const addr = encodeURIComponent(addrText);
    const hasCoords = lat != null && lng != null;
    const coords = hasCoords ? `${lat},${lng}` : null;

    const ua = navigator.userAgent || "";
    const isIOS = /iPad|iPhone|iPod/.test(ua) && !(window as any).MSStream;
    const isAndroid = /Android/i.test(ua);

    let url: string;
    if (isIOS) {
      url = coords
        ? `maps://?daddr=${coords}&dirflg=d`
        : `maps://?daddr=${addr}&dirflg=d`;
    } else if (isAndroid) {
      url = coords
        ? `google.navigation:q=${coords}&mode=d`
        : `google.navigation:q=${addr}&mode=d`;
    } else {
      url = coords
        ? `https://www.google.com/maps/dir/?api=1&destination=${coords}&travelmode=driving`
        : `https://www.google.com/maps/dir/?api=1&destination=${addr}&travelmode=driving`;
    }

    const fallback = coords
      ? `https://www.google.com/maps/dir/?api=1&destination=${coords}&travelmode=driving`
      : `https://www.google.com/maps/dir/?api=1&destination=${addr}&travelmode=driving`;

    const start = Date.now();
    window.location.href = url;
    if (isIOS || isAndroid) {
      setTimeout(() => {
        if (Date.now() - start < 2000 && document.visibilityState === "visible") {
          window.location.href = fallback;
        }
      }, 1200);
    }
  };

  const done = stops.filter((s) => s.status === "erledigt" || s.status === "uebersprungen").length;
  const total = stops.length;
  const pct = total > 0 ? (done / total) * 100 : 0;
  const nextStop = stops.find(
    (s) => s.status !== "erledigt" && s.status !== "uebersprungen" && s.order,
  ) ?? null;
  const isPlanned = routeStatus === "geplant";
  const isCompleted = routeStatus === "abgeschlossen";

  return (
    <DriverLayout title={routeName} showBack>
      <div className="sticky top-14 bg-card border-b px-4 py-2 z-[5]">
        <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
          <span>
            {isPlanned ? "Geplant" : isCompleted ? "Abgeschlossen" : "Aktiv"}
          </span>
          <span>{done} / {total}</span>
        </div>
        <Progress value={pct} className="h-2" />
      </div>

      {isPlanned && (
        <div className="px-4 pt-3">
          <button
            type="button"
            onClick={startRoute}
            disabled={startingRoute}
            className="w-full text-left bg-primary text-primary-foreground rounded-xl p-4 shadow-md active:scale-[0.99] transition-transform disabled:opacity-60"
          >
            <div className="flex items-center gap-3">
              <div className="flex-shrink-0 w-11 h-11 rounded-full bg-primary-foreground/15 flex items-center justify-center">
                {startingRoute ? <Loader2 className="h-5 w-5 animate-spin" /> : <Play className="h-5 w-5" />}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[11px] uppercase tracking-wide opacity-80">Bereit zur Auslieferung</div>
                <div className="font-semibold">Route starten</div>
                <div className="text-xs opacity-90">
                  Setzt alle {total} Pakete auf „unterwegs"
                </div>
              </div>
            </div>
          </button>
        </div>
      )}

      {isCompleted && (
        <div className="px-4 pt-3">
          <div className="bg-primary text-primary-foreground rounded-xl p-4 shadow-md">
            <div className="flex items-center gap-3 mb-3">
              <div className="flex-shrink-0 w-11 h-11 rounded-full bg-primary-foreground/15 flex items-center justify-center">
                <CheckCircle2 className="h-5 w-5" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[11px] uppercase tracking-wide opacity-80">Route abgeschlossen</div>
                <div className="font-semibold">Alle Stopps erledigt</div>
                {endDepot && (
                  <div className="text-xs opacity-90 truncate">
                    Zurück zu {endDepot.name}
                  </div>
                )}
              </div>
            </div>
            {endDepot && (
              <Button
                type="button"
                variant="secondary"
                className={driverBtn.form}
                onClick={() => navigateToDepot(endDepot)}
              >
                <Home className="h-4 w-4 mr-2" />
                Navigation zum Depot
              </Button>
            )}
          </div>
        </div>
      )}

      {!isPlanned && !isCompleted && !nextStop && (
        <div className="sticky top-[5.75rem] z-[4] px-4 pt-3">
          <div className="bg-primary text-primary-foreground rounded-xl p-4 shadow-md">
            <div className="flex items-center gap-3 mb-3">
              <div className="flex-shrink-0 w-11 h-11 rounded-full bg-primary-foreground/15 flex items-center justify-center">
                <Home className="h-5 w-5" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[11px] uppercase tracking-wide opacity-80">
                  {endDepot ? `Rückfahrt zum Depot · ${endDepot.name}` : "Rückfahrt zum Depot"}
                </div>
                <div className="font-semibold">Alle Kundenstopps erledigt</div>
                <div className="text-xs opacity-90">
                  Bitte beende die Tour erst nach Ankunft am Depot.
                </div>
              </div>
            </div>
            {endDepot && (
              <Button
                type="button"
                variant="secondary"
                className={driverBtn.form + " mb-2"}
                onClick={() => navigateToDepot(endDepot)}
              >
                <Navigation className="h-4 w-4 mr-2" />
                Navigation zum Depot
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              className={driverBtn.form}
              onClick={completeRoute}
              disabled={finishingRoute}
            >
              {finishingRoute ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <CheckCircle2 className="h-4 w-4 mr-2" />
              )}
              Am Depot angekommen · Tour abschließen
            </Button>
          </div>
        </div>
      )}

      {!isPlanned && !isCompleted && nextStop?.order && (
        <div className="sticky top-[5.75rem] z-[4] px-4 pt-3">
          <button
            type="button"
            onClick={() => navigate(nextStop)}
            className="w-full text-left bg-primary text-primary-foreground rounded-xl p-4 shadow-md active:scale-[0.99] transition-transform"
          >
            <div className="flex items-center gap-3">
              <div className="flex-shrink-0 w-11 h-11 rounded-full bg-primary-foreground/15 flex items-center justify-center">
                <Navigation className="h-5 w-5" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[11px] uppercase tracking-wide opacity-80">
                  Nächster Stopp · #{nextStop.position + 1}
                </div>
                <div className="font-semibold truncate">{nextStop.order.empfaenger_name}</div>
                <div className="text-xs opacity-90 truncate">
                  {nextStop.order.empfaenger_adresse}, {nextStop.order.empfaenger_plz} {nextStop.order.empfaenger_stadt}
                </div>
                {(() => {
                  const same = sameAddressStops(stops, nextStop);
                  if (same.length === 0) return null;
                  return (
                    <div className="mt-2 rounded-md bg-amber-400 text-amber-950 px-2 py-1.5 text-xs font-semibold">
                      📦 {same.length + 1} Sendungen für diese Adresse – bitte {totalParcels(nextStop, same)} Pakete mitnehmen
                    </div>
                  );
                })()}
              </div>
              <ArrowRight className="h-5 w-5 flex-shrink-0 opacity-90" />
            </div>
          </button>
        </div>
      )}

      {!isPlanned && !isCompleted && gpsPermission !== "granted" && (
        <div className="px-4 pt-3">
          <div className={`rounded-xl p-3 border ${gpsPermission === "denied" ? "border-destructive/40 bg-destructive/10" : "border-amber-500/40 bg-amber-500/10"}`}>
            <div className="flex items-start gap-3">
              <Radio className="h-5 w-5 mt-0.5 flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="font-semibold text-sm">Live-Standort nicht aktiv</div>
                <div className="text-xs text-muted-foreground mt-0.5">
                  {gpsPermission === "denied"
                    ? "Standort wurde blockiert. Bitte in den Browser-/App-Einstellungen freigeben."
                    : "Erlaube den Standort, damit du auf der Karte sichtbar bist."}
                </div>
                {gpsPermission !== "denied" && (
                  <Button
                    type="button"
                    size="sm"
                    className={driverBtn.sm + " mt-2"}
                    onClick={requestGpsPermission}
                    disabled={requestingGps}
                  >
                    {requestingGps ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <MapPin className="h-4 w-4 mr-2" />}
                    Live-Standort aktivieren
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="p-4 space-y-3">
        {loading ? (
          <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
        ) : stops.length === 0 ? (
          <div className="text-center py-16 text-muted-foreground">Keine Stopps</div>
        ) : (
          stops.map((s) => {
            const o = s.order;
            if (!o) return null;
            const isDone = s.status === "erledigt";
            const isSkipped = s.status === "uebersprungen";
            return (
              <div
                key={s.id}
                className={`bg-card border rounded-xl p-4 shadow-sm ${isDone ? "opacity-60" : ""}`}
              >
                <div className="flex items-start gap-3">
                  <div className={`flex-shrink-0 w-10 h-10 rounded-full flex items-center justify-center font-semibold text-sm ${isDone ? "bg-primary text-primary-foreground" : isSkipped ? "bg-destructive/20 text-destructive" : "bg-muted"}`}>
                    {isDone ? <CheckCircle2 className="h-5 w-5" /> : isSkipped ? <XCircle className="h-5 w-5" /> : s.position + 1}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <h3 className="font-semibold truncate">{o.empfaenger_name}</h3>
                      {s.eta && (
                        <span className="text-xs text-muted-foreground flex-shrink-0">
                          {new Date(s.eta).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-muted-foreground flex items-start gap-1">
                      <MapPin className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
                      <span>{o.empfaenger_adresse}, {o.empfaenger_plz} {o.empfaenger_stadt}</span>
                    </p>
                    <div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground">
                      <span className="flex items-center gap-1"><Package className="h-3 w-3" />{o.pakete}</span>
                      <span className="font-medium text-foreground truncate">Abs.: {o.absender_name}</span>
                    </div>
                    {(() => {
                      const same = sameAddressStops(stops, s);
                      if (same.length === 0) return null;
                      return (
                        <div className="mt-2 p-2 rounded border-2 border-amber-500 bg-amber-100 text-amber-950 dark:bg-amber-500/20 dark:text-amber-100">
                          <div className="text-sm font-bold">📦 Achtung: {same.length + 1} Sendungen für diese Adresse!</div>
                          <div className="text-xs mt-0.5">
                            Bitte direkt {totalParcels(s, same)} Pakete mitnehmen · auch Stopp {same.map((x) => `#${x.position + 1} (${x.order?.auftrags_nr})`).join(", ")}
                          </div>
                        </div>
                      );
                    })()}
                    {(() => {
                      const { customerInstructions, internalNotes } = splitNotes(o.notizen);
                      return (
                        <>
                          {customerInstructions && (
                            <div className="mt-2 p-2 rounded border-2 border-primary/40 bg-primary/10">
                              <div className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-primary mb-1">
                                <MessageSquare className="h-3 w-3" />
                                Lieferanweisung des Kunden
                              </div>
                              <p className="text-xs whitespace-pre-line text-foreground">
                                {customerInstructions}
                              </p>
                            </div>
                          )}
                          {internalNotes && (
                            <p className="text-xs mt-2 p-2 bg-muted rounded whitespace-pre-line">
                              {internalNotes}
                            </p>
                          )}
                        </>
                      );
                    })()}
                    {isSkipped && s.notiz && <p className="text-xs mt-2 p-2 bg-destructive/10 text-destructive rounded">Grund: {s.notiz}</p>}
                  </div>
                </div>

                {!isDone && !isSkipped && (
                  <div className="mt-4 space-y-2.5">
                    <Button
                      className={driverBtn.ctaFull}
                      onClick={() => {
                        if (isPlanned) {
                          toast.info("Bitte zuerst Route starten");
                          return;
                        }
                        openDeliverSheet(s);
                      }}
                      disabled={submitting || isPlanned}
                    >
                      <CheckCircle2 className="h-5 w-5 mr-2 shrink-0" />
                      Zugestellt
                    </Button>
                    <div className="grid grid-cols-2 gap-2.5">
                      <Button
                        variant="outline"
                        className={driverBtn.grid}
                        onClick={() => navigate(s)}
                      >
                        <Navigation className="h-4 w-4 mr-1.5 shrink-0" />
                        Navi
                      </Button>
                      {o.empfaenger_telefon ? (
                        <Button
                          variant="outline"
                          className={driverBtn.grid}
                          asChild
                        >
                          <a href={`tel:${o.empfaenger_telefon}`}>
                            <Phone className="h-4 w-4 mr-1.5 shrink-0" />
                            Anrufen
                          </a>
                        </Button>
                      ) : (
                        <Button variant="outline" className={driverBtn.grid} disabled>
                          <Phone className="h-4 w-4 mr-1.5 opacity-30 shrink-0" />
                          Anrufen
                        </Button>
                      )}
                    </div>
                    <Button
                      variant="outline"
                      className={driverBtn.dangerFull}
                      disabled={isPlanned}
                      onClick={() => {
                        if (isPlanned) {
                          toast.info("Bitte zuerst Route starten");
                          return;
                        }
                        setActiveStop(s); setReason(REASONS[0]); setExtraNote("");
                      }}
                    >
                      <XCircle className="h-4 w-4 mr-1.5 shrink-0" />
                      Nicht zugestellt
                    </Button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <Sheet open={!!activeStop} onOpenChange={(o) => !o && setActiveStop(null)}>
        <SheetContent
          side="bottom"
          className="rounded-t-2xl max-h-[95dvh] overflow-y-auto pb-[max(env(safe-area-inset-bottom),1rem)]"
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <SheetHeader>
            <SheetTitle>Grund auswählen</SheetTitle>
          </SheetHeader>
          <div className="py-4 space-y-4">
            {activeStop?.order && needsNotificationCard(activeStop.order.empfaenger_email) && (
              <div role="note" className="rounded-lg border-2 border-destructive bg-destructive/10 p-4 text-destructive">
                <p className="font-semibold">Bitte Benachrichtigungskarte einwerfen</p>
                <p className="mt-2 text-sm">Sendungsnummer:</p>
                <p className="mt-1 break-all font-mono text-2xl font-bold leading-tight">
                  {activeStop.order.auftrags_nr}
                </p>
              </div>
            )}
            <RadioGroup value={reason} onValueChange={setReason} className="space-y-2">
              {REASONS.map((r) => (
                <label
                  key={r}
                  htmlFor={`reason-${r}`}
                  className={`flex items-center gap-3 p-4 rounded-lg border-2 cursor-pointer transition-colors min-h-[56px] ${
                    reason === r
                      ? "border-primary bg-primary/5"
                      : "border-border bg-card hover:border-primary/40"
                  }`}
                >
                  <RadioGroupItem value={r} id={`reason-${r}`} />
                  <span className="font-medium text-sm flex-1">{r}</span>
                </label>
              ))}
            </RadioGroup>
            <Textarea
              placeholder="Notiz (optional, tippen zum Schreiben)"
              value={extraNote}
              onChange={(e) => setExtraNote(e.target.value)}
              rows={2}
              className="text-base"
            />
            <Button
              className={driverBtn.ctaFull}
              variant="destructive"
              disabled={submitting}
              onClick={() => {
                if (!activeStop) return;
                const fullReason = extraNote ? `${reason} – ${extraNote}` : reason;
                updateStatus(activeStop.id, "uebersprungen", { reason: fullReason });
              }}
            >
              {submitting ? <Loader2 className="h-5 w-5 animate-spin" /> : "Bestätigen"}
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      <Sheet open={!!deliverStop} onOpenChange={(o) => !o && setDeliverStop(null)}>
        <SheetContent
          side="bottom"
          className="rounded-t-2xl max-h-[95vh] overflow-y-auto pb-[max(env(safe-area-inset-bottom),0.75rem)]"
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <SheetHeader className="pb-1 text-left">
            <SheetTitle>Zustellung bestätigen</SheetTitle>
          </SheetHeader>
          {deliverStop?.order && (
            <div className="rounded-lg border-2 border-primary/40 bg-primary/5 p-3">
              <div className="text-xs uppercase tracking-wide text-muted-foreground">
                Stopp #{deliverStop.position + 1}
              </div>
              <div className="text-lg font-bold leading-tight">{deliverStop.order.empfaenger_name}</div>
              <div className="text-sm text-muted-foreground">
                {deliverStop.order.empfaenger_adresse}, {deliverStop.order.empfaenger_plz} {deliverStop.order.empfaenger_stadt}
                {" · "}{deliverStop.order.pakete} {deliverStop.order.pakete === 1 ? "Paket" : "Pakete"}
              </div>
            </div>
          )}
          {deliverStop && nextStop?.order && nextStop.id !== deliverStop.id && (
            <div className="mt-2 rounded-lg border-2 border-warning bg-warning/10 p-3 text-sm">
              <div className="font-semibold">⚠️ Abweichende Reihenfolge</div>
              <div>
                Planmäßig wäre als Nächstes <strong>Stopp #{nextStop.position + 1} ({nextStop.order.empfaenger_name})</strong> dran.
                Du bestätigst gerade <strong>Stopp #{deliverStop.position + 1}</strong>.
              </div>
            </div>
          )}
          <div className="pt-2 pb-2 space-y-3">
            <div>
              <Label className="text-xs uppercase tracking-wide text-muted-foreground mb-1.5 block">
                Übergabe-Art
              </Label>
              <RadioGroup
                value={deliveryMode}
                onValueChange={(v) => setDeliveryMode(v)}
                className="grid grid-cols-2 gap-1.5"
              >
                {deliveryModes.map((m) => (
                  <label
                    key={m.key}
                    htmlFor={`mode-${m.key}`}
                    className={`flex items-center gap-2 p-2.5 rounded-lg border-2 cursor-pointer transition-colors min-h-[44px] ${
                      deliveryMode === m.key
                        ? "border-primary bg-primary/5"
                        : "border-border bg-card hover:border-primary/40"
                    }`}
                  >
                    <RadioGroupItem value={m.key} id={`mode-${m.key}`} />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-sm truncate">{m.label}</div>
                    </div>
                  </label>
                ))}
              </RadioGroup>
            </div>

            {activeMode?.recipient_name_required && (
              <div>
                <Label htmlFor="recipient" className="text-sm font-medium mb-1 block">
                  Empfängername <span className="text-destructive">*</span>
                </Label>
                <input
                  id="recipient"
                  className="w-full h-11 px-3 rounded-md border bg-background text-base"
                  value={deliveryRecipient}
                  onChange={(e) => setDeliveryRecipient(e.target.value)}
                  placeholder="z. B. Familie Müller"
                  autoComplete="off"
                />
              </div>
            )}

            <div>
              <Label htmlFor="delivery-note" className="text-sm font-medium mb-1 block">
                Bemerkung (optional)
              </Label>
              <Textarea
                id="delivery-note"
                placeholder="Tippen um zu schreiben…"
                value={deliveryNote}
                onChange={(e) => setDeliveryNote(e.target.value)}
                rows={1}
                className="text-base"
              />
            </div>

            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                handlePhotoSelected(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
            />
            <div className="grid grid-cols-2 gap-2">
              {(signatureMandatory || activeMode?.key === "persoenlich") && (
                <Button
                  type="button"
                  variant={hasSignature ? "default" : "outline"}
                  className={driverBtn.grid}
                  onClick={() => setSignatureOpen(true)}
                >
                  <PenLine className="h-4 w-4 mr-1.5 shrink-0" />
                  {hasSignature ? "Unterschrift ✓" : "Unterschrift"}
                  {signatureMandatory && !hasSignature && (
                    <span className="text-destructive ml-1">*</span>
                  )}
                </Button>
              )}
              <Button
                type="button"
                variant={photoDataUrl ? "default" : "outline"}
                className={driverBtn.grid}
                onClick={() => photoInputRef.current?.click()}
              >
                <Camera className="h-4 w-4 mr-1.5 shrink-0" />
                {photoDataUrl ? "Foto ✓" : "Foto"}
                {activeMode?.photo_required && !photoDataUrl && (
                  <span className="text-destructive ml-1">*</span>
                )}
              </Button>
            </div>
            {photoDataUrl && (
              <div className="flex items-center gap-2">
                <img
                  src={photoDataUrl}
                  alt="Zustellfoto"
                  className="h-16 w-16 object-cover rounded-md border bg-muted"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={driverBtn.ghost + " text-destructive hover:text-destructive"}
                  onClick={() => setPhotoDataUrl(null)}
                >
                  Foto entfernen
                </Button>
              </div>
            )}

            <Button
              className={driverBtn.ctaFull}
              disabled={submitting}
              onClick={submitDelivery}
            >
              {submitting ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <>
                  <CheckCircle2 className="h-5 w-5 mr-2 shrink-0" />
                  Zustellung bestätigen
                </>
              )}
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      <Sheet open={signatureOpen} onOpenChange={(o) => !o && setSignatureOpen(false)}>
        <SheetContent
          side="bottom"
          className="h-[100dvh] max-h-[100dvh] p-0 rounded-none flex flex-col"
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <div className="flex items-center justify-between px-4 py-3 border-b pt-[max(env(safe-area-inset-top),0.75rem)]">
            <div>
              <div className="font-semibold text-base">Unterschrift</div>
              <div className="text-xs text-muted-foreground">Mit dem Finger zeichnen</div>
            </div>
            <Button
              variant="outline"
              className={driverBtn.outlineSm}
              onClick={() => sigPadRef.current?.clear()}
            >
              Löschen
            </Button>
          </div>
          <div className="flex-1 p-4 min-h-0">
            <SignaturePad
              ref={sigPadRef}
              className="w-full h-full bg-white border-2 border-dashed rounded-md touch-none select-none"
            />
          </div>
          <div className="grid grid-cols-2 gap-2.5 p-4 border-t pb-[max(env(safe-area-inset-bottom),1rem)]">
            <Button
              variant="outline"
              className={driverBtn.ctaHalf}
              onClick={() => {
                sigPadRef.current?.clear();
                setHasSignature(false);
                setSignatureDataUrl(null);
                setSignatureOpen(false);
              }}
            >
              Abbrechen
            </Button>
            <Button
              className={driverBtn.ctaHalf}
              onClick={() => {
                const empty = sigPadRef.current?.isEmpty() ?? true;
                const url = empty ? null : sigPadRef.current?.toDataURL() ?? null;
                setSignatureDataUrl(url);
                setHasSignature(!empty && !!url);
                setSignatureOpen(false);
              }}
            >
              <CheckCircle2 className="h-5 w-5 mr-2" />
              Übernehmen
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </DriverLayout>
  );
};

export default DriverRouteDetailPage;