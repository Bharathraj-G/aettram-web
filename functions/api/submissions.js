// POST /api/submissions: stores a Step 1 ROI lead in Google Sheets.
import { validateLead } from "../_lib/validate.js";
import { appendRow, leadToRow } from "../_lib/sheets.js";

const MAX_BODY_BYTES = 8 * 1024;
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields })); // never log names, emails or phones
}

// Returns { ok, codes }; codes are Cloudflare's error-codes (no personal data), useful for debugging.
async function verifyTurnstile(token, ip, env) {
  if (!token || typeof token !== "string" || token.length > 2048) return { ok: false, codes: ["missing-token"] };
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET || "", response: token });
  if (ip) form.set("remoteip", ip);
  try {
    const res = await fetch(TURNSTILE_URL, { method: "POST", body: form });
    const data = await res.json();
    return { ok: data.success === true, codes: Array.isArray(data["error-codes"]) ? data["error-codes"].slice(0, 5) : [] };
  } catch (e) {
    return { ok: false, codes: ["siteverify-unreachable"] };
  }
}

export async function onRequestPost({ request, env }) {
  const started = Date.now();
  const origin = new URL(request.url).origin;

  // Same-origin only: the form lives on the same site as this function.
  if (request.headers.get("Origin") !== origin) {
    log("submission_rejected", { reason: "origin" });
    return json({ error: "Forbidden" }, 403);
  }
  if (!(request.headers.get("Content-Type") || "").includes("application/json")) {
    return json({ error: "Unsupported media type" }, 415);
  }

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: "Payload too large" }, 413);

  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    return json({ error: "Invalid JSON" }, 400);
  }

  // Honeypot: bots fill the hidden field. Pretend it worked, store nothing.
  if (body && typeof body.website === "string" && body.website.trim() !== "") {
    log("submission_rejected", { reason: "honeypot" });
    return json({ submissionId: crypto.randomUUID(), status: "lead_created" });
  }

  const result = validateLead(body, origin);
  if (!result.ok) {
    log("submission_rejected", { reason: "validation" });
    return json({ error: result.error }, 400);
  }

  const ip = request.headers.get("CF-Connecting-IP");
  const turnstile = await verifyTurnstile(body.turnstileToken, ip, env);
  if (!turnstile.ok) {
    log("submission_rejected", { reason: "turnstile", codes: turnstile.codes });
    return json({ error: "Verification failed" }, 403);
  }

  const submissionId = crypto.randomUUID();
  try {
    await appendRow(env, leadToRow(result.lead, submissionId));
  } catch (err) {
    log("submission_failed", {
      submissionId,
      stage: err.stage || "unknown",
      status: err.status || 0,
      detail: err.detail || "",
      durationMs: Date.now() - started,
    });
    return json({ error: "Could not save" }, 502);
  }

  log("submission_created", { submissionId, outcome: "success", durationMs: Date.now() - started });
  return json({ submissionId, status: "lead_created" });
}

export async function onRequest() {
  return json({ error: "Method not allowed" }, 405);
}
