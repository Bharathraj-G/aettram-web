// Google Sheets access from a Cloudflare Worker: service-account JWT -> access token -> values.append.

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

let cachedToken = null; // { token, expiresAt } (ms), lives for the isolate's lifetime

function base64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem) {
  // The key is stored as a secret, where newlines often arrive as the two characters "\n".
  const body = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return der.buffer;
}

async function signJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({
    iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  }));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(env.GOOGLE_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(header + "." + claims));
  return header + "." + claims + "." + base64url(sig);
}

export async function getAccessToken(env, { force = false } = {}) {
  if (!force && cachedToken && cachedToken.expiresAt - Date.now() > 60_000) return cachedToken.token;
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: await signJwt(env),
    }),
  });
  if (!res.ok) throw new GoogleError("token", res.status);
  const data = await res.json();
  cachedToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedToken.token;
}

export class GoogleError extends Error {
  constructor(stage, status, detail = "") {
    super("Google " + stage + " failed: " + status);
    this.stage = stage;
    this.status = status;
    this.detail = detail; // Google's error message (contains no lead data)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+5:30
const SHEETS_EPOCH_OFFSET_DAYS = 25569; // days from 1899-12-30 (Sheets day 0) to 1970-01-01

// Sheets date serial in IST wall-clock time. A serial has no time zone, so the offset is applied here.
// Written with RAW as a number; format the column as Date time in the sheet.
export function toSheetSerial(date) {
  return (date.getTime() + IST_OFFSET_MS) / 86_400_000 + SHEETS_EPOCH_OFFSET_DAYS;
}

// Column order must match the sheet header (A..L).
export function leadToRow(lead, submissionId, now = new Date()) {
  const ts = toSheetSerial(now);
  return [
    submissionId, ts, lead.name, lead.company, lead.email,
    lead.phoneCode, lead.phone, lead.industry, "yes", ts,
    lead.pageUrl, "lead_created",
  ];
}

// Appends one row. Retries 429/5xx/network errors with backoff (1s, 2s, 4s); one forced token refresh on 401.
export async function appendRow(env, row, { delays = [1000, 2000, 4000] } = {}) {
  const range = encodeURIComponent(env.GOOGLE_SHEET_TAB_NAME + "!A:L");
  const url = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(env.GOOGLE_SHEET_ID) +
    "/values/" + range + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS";

  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let detail = "";
    try {
      const token = await getAccessToken(env);
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ values: [row] }),
      });
      if (res.ok) return;
      status = res.status;
      detail = await res.json().then((j) => String(j?.error?.message || "").slice(0, 200), () => "");
      if (status === 401 && !refreshed) {
        refreshed = true;
        cachedToken = null;
        continue;
      }
      if (status !== 429 && status < 500) throw new GoogleError("append", status, detail);
    } catch (err) {
      if (err instanceof GoogleError && err.status !== 429 && err.status < 500 && err.status !== 0) throw err;
    }
    if (attempt >= delays.length) throw new GoogleError("append", status, detail);
    await sleep(delays[attempt] + Math.floor(Math.random() * 250));
  }
}

export function resetTokenCache() {
  cachedToken = null;
}
