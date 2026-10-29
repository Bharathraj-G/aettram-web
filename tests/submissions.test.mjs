import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { validateLead } from "../functions/_lib/validate.js";
import { resetTokenCache, leadToRow } from "../functions/_lib/sheets.js";
import { onRequestPost } from "../functions/api/submissions.js";

const ORIGIN = "https://aettram.ind.in";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });

const env = {
  TURNSTILE_SECRET: "secret",
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "svc@example.iam.gserviceaccount.com",
  GOOGLE_PRIVATE_KEY: pem.replace(/\n/g, "\\n"), // as pasted into a secret
  GOOGLE_SHEET_ID: "sheet123",
  GOOGLE_SHEET_TAB_NAME: "Leads",
};

const good = () => ({
  name: "Ravi", company: "XYZ Ltd", email: "ravi@xyz.com", phoneCode: "+91",
  phone: "9876543210", industry: "automotive", consent: true, website: "",
  turnstileToken: "tok", pageUrl: ORIGIN + "/resources/roi-calculator.html",
});

function req(body, { origin = ORIGIN, type = "application/json", raw } = {}) {
  const headers = { "Content-Type": type };
  if (origin) headers.Origin = origin;
  return new Request(ORIGIN + "/api/submissions", {
    method: "POST", headers, body: raw ?? JSON.stringify(body),
  });
}

// Mocks Turnstile + Google. `sheetStatuses` is consumed one per append call.
function mockFetch({ turnstile = true, sheetStatuses = [200] } = {}) {
  const calls = { append: [], token: 0, turnstile: 0 };
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.includes("turnstile")) { calls.turnstile++; return Response.json({ success: turnstile }); }
    if (url.includes("oauth2")) { calls.token++; return Response.json({ access_token: "at", expires_in: 3600 }); }
    if (url.includes("sheets.googleapis.com")) {
      calls.append.push({ url, init });
      const s = sheetStatuses.length > 1 ? sheetStatuses.shift() : sheetStatuses[0];
      return new Response("{}", { status: s });
    }
    throw new Error("unexpected fetch " + url);
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

test("validateLead accepts a good payload and drops nothing needed", () => {
  const r = validateLead(good(), ORIGIN);
  assert.equal(r.ok, true);
  assert.equal(r.lead.industry, "automotive");
  assert.equal(r.lead.pageUrl, ORIGIN + "/resources/roi-calculator.html");
});

test("validateLead rejects bad input", () => {
  const bad = [
    { name: "" }, { company: "" }, { email: "nope" }, { phoneCode: "91" },
    { phone: "12" }, { industry: "mining" }, { consent: false }, { extra: 1 },
  ];
  for (const patch of bad) {
    assert.equal(validateLead({ ...good(), ...patch }, ORIGIN).ok, false, JSON.stringify(patch));
  }
});

test("validateLead blanks a foreign pageUrl and allows empty industry", () => {
  const r = validateLead({ ...good(), industry: "", pageUrl: "https://evil.example/x" }, ORIGIN);
  assert.equal(r.ok, true);
  assert.equal(r.lead.pageUrl, "");
});

test("happy path appends one row in sheet column order", async () => {
  resetTokenCache();
  const m = mockFetch();
  try {
    const res = await onRequestPost({ request: req(good()), env });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.status, "lead_created");
    assert.equal(m.calls.append.length, 1);
    const sent = JSON.parse(m.calls.append[0].init.body).values[0];
    assert.equal(sent.length, 12);
    assert.equal(sent[0], out.submissionId);
    assert.deepEqual([sent[2], sent[3], sent[4], sent[5], sent[6], sent[7], sent[8], sent[11]],
      ["Ravi", "XYZ Ltd", "ravi@xyz.com", "+91", "9876543210", "automotive", "yes", "lead_created"]);
    assert.match(m.calls.append[0].url, /valueInputOption=RAW/);
    assert.match(m.calls.append[0].url, /Leads!A%3AL/);
  } finally { m.restore(); }
});

test("rejects wrong origin, wrong content type, bad JSON, oversize", async () => {
  const m = mockFetch();
  try {
    assert.equal((await onRequestPost({ request: req(good(), { origin: "https://evil.example" }), env })).status, 403);
    assert.equal((await onRequestPost({ request: req(good(), { origin: null }), env })).status, 403);
    assert.equal((await onRequestPost({ request: req(good(), { type: "text/plain" }), env })).status, 415);
    assert.equal((await onRequestPost({ request: req(null, { raw: "{oops" }), env })).status, 400);
    assert.equal((await onRequestPost({ request: req(null, { raw: "x".repeat(9000) }), env })).status, 413);
    assert.equal(m.calls.append.length, 0);
  } finally { m.restore(); }
});

test("validation failure never reaches Turnstile or Google", async () => {
  const m = mockFetch();
  try {
    const res = await onRequestPost({ request: req({ ...good(), email: "bad" }), env });
    assert.equal(res.status, 400);
    assert.equal(m.calls.turnstile + m.calls.append.length + m.calls.token, 0);
  } finally { m.restore(); }
});

test("honeypot returns success but stores nothing", async () => {
  const m = mockFetch();
  try {
    const res = await onRequestPost({ request: req({ ...good(), website: "http://spam" }), env });
    assert.equal(res.status, 200);
    assert.equal(m.calls.turnstile + m.calls.append.length, 0);
  } finally { m.restore(); }
});

test("failed Turnstile is rejected and stores nothing", async () => {
  const m = mockFetch({ turnstile: false });
  try {
    const res = await onRequestPost({ request: req(good()), env });
    assert.equal(res.status, 403);
    assert.equal(m.calls.append.length, 0);
  } finally { m.restore(); }
});

test("missing Turnstile token is rejected without calling Cloudflare", async () => {
  const m = mockFetch();
  try {
    const res = await onRequestPost({ request: req({ ...good(), turnstileToken: "" }), env });
    assert.equal(res.status, 403);
    assert.equal(m.calls.turnstile, 0);
  } finally { m.restore(); }
});

test("Google 429 is retried then succeeds", async () => {
  resetTokenCache();
  const m = mockFetch({ sheetStatuses: [429, 200] });
  try {
    const res = await onRequestPost({ request: req(good()), env });
    assert.equal(res.status, 200);
    assert.equal(m.calls.append.length, 2);
  } finally { m.restore(); }
});

test("Google 403 is not retried and returns 502", async () => {
  resetTokenCache();
  const m = mockFetch({ sheetStatuses: [403] });
  try {
    const res = await onRequestPost({ request: req(good()), env });
    assert.equal(res.status, 502);
    assert.equal(m.calls.append.length, 1);
  } finally { m.restore(); }
});

test("timestamps are written as Sheets date serials in IST", () => {
  const now = new Date("2026-10-29T13:53:55Z"); // 19:23:55 IST
  const expected = (Date.UTC(2026, 9, 29, 19, 23, 55) - Date.UTC(1899, 11, 30)) / 86_400_000;
  const lead = validateLead(good(), ORIGIN).lead;
  const row = leadToRow(lead, "id-1", now);
  assert.equal(typeof row[1], "number");
  assert.ok(Math.abs(row[1] - expected) < 1e-9);
  assert.equal(row[1], row[9]); // created_at and consent_at share the same instant
});
