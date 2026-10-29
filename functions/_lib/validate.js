// Validation for the ROI lead-capture payload (phase 1: Step 1 fields only).

const INDUSTRIES = new Set([
  "", "aerospace", "automotive", "medical", "industrial",
  "electronics", "energy", "robotics", "fmcg", "other",
]);

const ALLOWED_KEYS = new Set([
  "name", "company", "email", "phoneCode", "phone", "industry",
  "consent", "website", "turnstileToken", "pageUrl",
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function str(value) {
  return typeof value === "string" ? value.trim() : null;
}

// Returns { ok: true, lead } or { ok: false, error }.
export function validateLead(body, origin) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid body" };
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(key)) return { ok: false, error: "Unknown field: " + key };
  }

  const name = str(body.name);
  const company = str(body.company);
  const email = str(body.email);
  const phoneCode = str(body.phoneCode);
  const phone = str(body.phone);
  const industry = str(body.industry ?? "");

  if (!name || name.length > 100) return { ok: false, error: "Invalid name" };
  if (!company || company.length > 150) return { ok: false, error: "Invalid company" };
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return { ok: false, error: "Invalid email" };
  if (!phoneCode || !/^\+\d{1,4}$/.test(phoneCode)) return { ok: false, error: "Invalid phone code" };
  if (!phone || !/^\d{7,15}$/.test(phone)) return { ok: false, error: "Invalid phone" };
  if (industry === null || !INDUSTRIES.has(industry)) return { ok: false, error: "Invalid industry" };
  if (body.consent !== true) return { ok: false, error: "Consent required" };

  // pageUrl is informational: keep it only when it belongs to this site.
  let pageUrl = "";
  if (typeof body.pageUrl === "string" && body.pageUrl.length <= 500) {
    try {
      if (new URL(body.pageUrl).origin === origin) pageUrl = body.pageUrl;
    } catch (e) { /* ignore malformed URL */ }
  }

  return {
    ok: true,
    lead: { name, company, email, phoneCode, phone, industry, pageUrl },
  };
}
