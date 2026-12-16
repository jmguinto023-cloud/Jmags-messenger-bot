// CAVITE staff booking-form backup. Separate from the Main bot: the Main Render service
// (JMAGS_MAIN_PROTECTED) does not read or store Cavite chats; it only forwards two signals here:
//   {kind:"staff",  psid, ts}  staff sent the booking draft ("eto po ang schedule form niyo ...")
//   {kind:"botcake",psid, ts}  Botcake sent something in that chat
// After a staff signal this waits WAIT_MS. If Botcake did not answer after the staff message,
// it sends Cavite's Botcake booking flow (plain bcc_ link if the flow cannot be sent), retrying once.
// Once per chat per 10 minutes. Auth: Bearer <service role key> (server-to-server only).
import { createClient } from "npm:@supabase/supabase-js@2";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const PAGE = "1237499962773846";
const BOOKING_FLOW = 454645317; // Cavite: the flow its staff keyword runs
const WAIT_MS = 15000, RETRY_MS = 8000, DEDUPE_MS = 10 * 60_000;
const out = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
function same(a: string, b: string) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const safeMsg = (j: any) => [j?.message, j?.error, j?.error?.message].filter((v) => typeof v === "string").join(" ").replace(/[0-9]{6,}/g, "#").slice(0, 160);

async function botcakeAnswered(psid: string, staffTs: string) {
  const { data } = await sb.from("cavite_form_events").select("id").eq("psid", psid).eq("kind", "botcake").gt("ts", staffTs).limit(1);
  return !!(data && data.length);
}
async function post(key: string, path: string, payload: unknown) {
  try {
    const r = await fetch(`https://botcake.io/api/public_api/v1/pages/${PAGE}/${path}`, { method: "POST", headers: { "access-token": key, "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
    const j: any = await r.json().catch(() => null);
    return { ok: r.ok && j?.success === true, msg: r.ok ? safeMsg(j) : "HTTP " + r.status + " " + safeMsg(j) };
  } catch { return { ok: false, msg: "transport" }; }
}
async function sendForm(key: string, psid: string) {
  const f = await post(key, "flows/send_flow", { psid, flow_id: BOOKING_FLOW });
  if (f.ok) return { ok: true, format: "flow", msg: "" };
  const link = "https://jmagscutomerform.netlify.app/?ref=bcc_" + psid;
  const p = await post(key, "flows/send_content", { psid, data: { version: "v2", content: { messages: [{ type: "text", text: "👇 Booking link po ninyo: " + link }] } } });
  return p.ok ? { ok: true, format: "plain", msg: "flow: " + f.msg } : { ok: false, format: "", msg: "flow: " + f.msg + " | plain: " + p.msg };
}
async function backup(psid: string, staffTs: string, rowId: number) {
  const set = (v: Record<string, unknown>) => sb.from("cavite_form_sends").update({ ...v, updated_at: new Date().toISOString() }).eq("id", rowId);
  await sleep(WAIT_MS);
  if (await botcakeAnswered(psid, staffTs)) { await set({ status: "botcake_answered" }); return; }
  const key = Deno.env.get("BOTCAKE_API_KEY_CAVITE") || "";
  if (!key) { await set({ status: "failed", error: "botcake_not_configured" }); return; }
  let r = await sendForm(key, psid);
  if (!r.ok) {
    await sleep(RETRY_MS);
    if (await botcakeAnswered(psid, staffTs)) { await set({ status: "botcake_answered", error: r.msg }); return; }
    r = await sendForm(key, psid);
  }
  console.info("cavite_staff_booking_link " + (r.ok ? "sent " + r.format : "failed"));
  await set(r.ok ? { status: "sent", format: r.format, error: r.msg || null } : { status: "failed", error: r.msg.slice(0, 300) });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return out(405, { ok: false });
  const serverKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!serverKey || !same(req.headers.get("Authorization") || "", "Bearer " + serverKey)) return out(401, { ok: false });
  let b: any = {}; try { b = await req.json(); } catch { return out(400, { ok: false }); }
  const psid = typeof b.psid === "string" ? b.psid : "";
  const kind = b.kind === "staff" ? "staff" : b.kind === "botcake" ? "botcake" : "";
  const tsNum = Number(b.ts) || Date.now();
  if (!/^\d{5,30}$/.test(psid) || !kind || b.page_id !== PAGE) return out(400, { ok: false, error: "invalid_request" });
  const ts = new Date(tsNum).toISOString();
  await sb.from("cavite_form_events").insert({ psid, kind, ts });
  // keep the event table small
  if (Math.random() < 0.05) await sb.from("cavite_form_events").delete().lt("created_at", new Date(Date.now() - 3 * 86400_000).toISOString());
  if (kind === "botcake") return out(200, { ok: true });

  const { data: recent } = await sb.from("cavite_form_sends").select("id").eq("psid", psid).in("status", ["waiting", "sent"]).gt("created_at", new Date(Date.now() - DEDUPE_MS).toISOString()).limit(1);
  if (recent && recent.length) return out(200, { ok: true, skipped: "recent" });
  const { data: row, error } = await sb.from("cavite_form_sends").insert({ psid, staff_ts: ts }).select("id").single();
  if (error || !row) return out(200, { ok: true, skipped: "duplicate" });
  // @ts-ignore EdgeRuntime is provided by Supabase
  EdgeRuntime.waitUntil(backup(psid, ts, row.id).catch(async () => { await sb.from("cavite_form_sends").update({ status: "failed", error: "exception" }).eq("id", row.id); }));
  return out(202, { ok: true, waiting: true });
});
