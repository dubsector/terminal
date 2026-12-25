// The Labrynth metrics dashboard. Cloudflare-specific glue around the portable
// trap in labrynth.js (which stays dependency-free so it can be lifted onto
// any site).
//
// Two jobs:
//   recordHit(env, hit, cf) - write one trapped request into a Workers
//     Analytics Engine dataset. Called from the worker's onHit, once
//     the scanner has left. cf is
//     Cloudflare's request.cf, which names the network and country the request
//     came from. A no-op if no dataset is bound, so local dev and un-configured
//     deploys just skip it.
//   dashboard(request, env) - serve the private /lab pages: an OpenID
//     Connect login against a Pocket ID instance (right in the Worker, no
//     Cloudflare Access in front), then the report from labrynth-report.js.
//     Returns a Response for a /lab* path, or
//     null so the caller can carry on.
//
// The login is a standard OIDC authorization-code flow with PKCE:
//   GET /labrynth            no session -> redirect to Pocket ID to sign in
//   GET /labrynth/callback   exchange the code, verify the id_token, set a
//                            signed session cookie, bounce back to /labrynth
//   GET /labrynth/logout     clear the session cookie
// The session is a short HMAC-signed cookie; nothing is stored server-side.
//
// Safety, by construction:
//   - Fail-closed: with login not configured it returns 403 and never touches
//     the data, so it cannot be left accidentally public.
//   - The id_token's signature (against Pocket ID's JWKS), issuer, audience,
//     expiry and nonce are all checked before a session is issued.
//   - LABRYNTH_ALLOWED_EMAILS, if set, restricts who may sign in.
//   - Everything shown comes from scanners (probed paths, user agents); all of
//     it is HTML-escaped.
//
// Config (see README "Labrynth dashboard"):
//   LABRYNTH_AE            Analytics Engine dataset binding (wrangler.toml)
//   OIDC_ISSUER           e.g. https://auth.dubsector.dev
//   OIDC_CLIENT_ID        the client registered in Pocket ID
//   OIDC_CLIENT_SECRET    that client's secret            (Worker secret)
//   LABRYNTH_COOKIE_SECRET  random string, signs the session cookie (secret)
//   LABRYNTH_ALLOWED_EMAILS optional comma-separated allow-list
//   CF_ACCOUNT_ID         account id, for the SQL API
//   LABRYNTH_AE_TOKEN     API token (Account Analytics: Read)  (Worker secret)

import { esc, report, REPORT_CSS, REPORT_JS } from "./labrynth-report.js";

const DATASET = "labrynth";
const BASE = "/lab";
const SESSION_TTL = 8 * 3600; // seconds
const LOGIN_TTL = 600; // seconds the login round-trip cookie lives

// ---- writing -------------------------------------------------------------

// Stored rows are read back by position (blob1, double1, ...), so only ever
// add to the end of these lists. Rows from before a field was added lack it.
export function recordHit(env, hit, cf) {
  if (!env || !env.LABRYNTH_AE) return;
  try {
    env.LABRYNTH_AE.writeDataPoint({
      blobs: [
        (hit.path || "").slice(0, 200),
        hit.kind || "",
        hit.tool || "",
        (hit.userAgent || "").slice(0, 400),
        String((cf && cf.asn) || ""),
        ((cf && cf.asOrganization) || "").slice(0, 120),
        (cf && cf.country) || "",
        ((cf && cf.city) || "").slice(0, 80),
      ],
      // heldMs is at least 1 when measured, so 0 means "not timed".
      doubles: [1, hit.heldMs === undefined ? 0 : Math.max(1, Math.round(hit.heldMs)), hit.completed ? 1 : 0],
      indexes: [(hit.ip || "unknown").slice(0, 96)],
    });
  } catch {
    // Metrics must never take a response down with them.
  }
}

// ---- encoding / crypto helpers ------------------------------------------

const te = new TextEncoder();
const td = new TextDecoder();

function bytesToB64url(bytes) {
  let s = "";
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64urlJson = (s) => JSON.parse(td.decode(b64urlToBytes(s)));
const jsonToB64url = (obj) => bytesToB64url(te.encode(JSON.stringify(obj)));
const randB64url = (n = 32) => bytesToB64url(crypto.getRandomValues(new Uint8Array(n)));
const sha256B64url = async (str) => bytesToB64url(await crypto.subtle.digest("SHA-256", te.encode(str)));

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToB64url(await crypto.subtle.sign("HMAC", key, te.encode(data)));
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// A value signed with the cookie secret: "<payload>.<sig>".
async function seal(secret, obj) {
  const p = jsonToB64url(obj);
  return `${p}.${await hmac(secret, p)}`;
}
async function unseal(secret, value) {
  if (!value || !value.includes(".")) return null;
  const i = value.lastIndexOf(".");
  const p = value.slice(0, i);
  const sig = value.slice(i + 1);
  if (!timingSafeEqual(sig, await hmac(secret, p))) return null;
  try {
    return b64urlJson(p);
  } catch {
    return null;
  }
}

function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}
function setCookie(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=${BASE}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

// ---- OIDC discovery + id_token verification ------------------------------

let disco = { issuer: null, at: 0, doc: null };
async function discover(issuer) {
  if (disco.doc && disco.issuer === issuer && Date.now() - disco.at < 3600_000) return disco.doc;
  const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error(`discovery ${res.status}`);
  const doc = await res.json();
  disco = { issuer, at: Date.now(), doc };
  return doc;
}

let jwksCache = { uri: null, at: 0, keys: null };
async function jwks(uri) {
  if (jwksCache.keys && jwksCache.uri === uri && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
  const res = await fetch(uri);
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  const { keys } = await res.json();
  jwksCache = { uri, at: Date.now(), keys };
  return keys;
}

async function verifyIdToken(idToken, doc, clientId, nonce) {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  const header = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);
  if (payload.iss !== doc.issuer) return null;
  if (![].concat(payload.aud || []).includes(clientId)) return null;
  if (payload.exp && payload.exp * 1000 < Date.now()) return null;
  if (nonce && payload.nonce !== nonce) return null;
  const keys = await jwks(doc.jwks_uri);
  const jwk = keys.find((k) => k.kid === header.kid) || keys[0];
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), te.encode(`${parts[0]}.${parts[1]}`));
  return ok ? payload : null;
}

// ---- querying ------------------------------------------------------------

async function query(env, sql) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.LABRYNTH_AE_TOKEN}`, "content-type": "text/plain" },
    // Said outright: the documentation disagrees with itself about what comes
    // back when the format is left out.
    body: `${sql} FORMAT JSON`,
  });
  if (!res.ok) throw new Error(`SQL ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).data || [];
}

// ---- rendering -----------------------------------------------------------

// The Labrynth mark: a pixel minotaur on a 16x16 grid, as filled column ranges
// per row (row 0 at the top). Rendered to 32-unit cells on a 512 viewBox.
const MINOTAUR = [
  [[0, 0], [15, 15]], [[0, 1], [14, 15]], [[0, 1], [14, 15]], [[0, 2], [13, 15]],
  [[1, 14]], [[2, 13]], [[0, 1], [3, 12], [14, 15]], [[1, 3], [6, 9], [12, 14]],
  [[3, 4], [7, 8], [11, 12]], [[3, 12]], [[4, 11]], [[4, 11]],
  [[4, 4], [7, 8], [11, 11]], [[4, 11]], [[5, 5], [10, 10]], [[6, 9]],
];
const MINOTAUR_RECTS = MINOTAUR.map((ranges, r) =>
  ranges.map(([a, b]) => `<rect x="${a * 32}" y="${r * 32}" width="${(b - a + 1) * 32}" height="32"/>`).join("")
).join("");
const LOGO = `<svg class="logo" viewBox="0 0 512 512" fill="#33f533" shape-rendering="crispEdges" aria-hidden="true">${MINOTAUR_RECTS}</svg>`;
const FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#001000"/>` +
      `<g transform="translate(64 64) scale(.75)" fill="#33f533" shape-rendering="crispEdges">${MINOTAUR_RECTS}</g></svg>`
  );

function page(title, bodyHtml, scriptNonce) {
  return (
    `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex, nofollow"><link rel="icon" href="${FAVICON}"><title>${esc(title)}</title>` +
    `<style>` +
    `:root{color-scheme:dark}body{margin:0;padding:2rem;background:#0b0e14;color:#c9d1d9;` +
    `font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}` +
    `h1{font-size:1.2rem;margin:0 0 .25rem}.logo{width:1.35em;height:1.35em;vertical-align:-.28em;margin-right:.45em}` +
    `.sub{color:#8b949e;margin:0 0 1.5rem}a{color:#58a6ff}` +
    `.card{background:#12161f;border:1px solid #1f2430;border-radius:8px;padding:1rem}` +
    `.card h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.05em;color:#8b949e;margin:0 0 .75rem}` +
    `.big{font-size:2rem;color:#e6edf3}.row{display:flex;align-items:center;gap:.5rem;margin:.3rem 0}` +
    `.row .lbl{flex:0 0 42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
    `.bar{flex:1;height:14px}.bar>span{display:block;height:100%;background:#3987e5;border-radius:0 4px 4px 0}` +
    `.row .n{flex:0 0 auto;color:#8b949e}.empty{color:#8b949e;font-style:italic}${REPORT_CSS}</style></head><body>` +
    bodyHtml +
    (scriptNonce ? `<script nonce="${scriptNonce}">${REPORT_JS}</script>` : "") +
    `</body></html>\n`
  );
}
function htmlResponse(html, status = 200, extraHeaders) {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" });
  if (extraHeaders) for (const [k, v] of extraHeaders) headers.append(k, v);
  return new Response(html, { status, headers });
}
const locked = (msg) => htmlResponse(page("Labrynth", `<h1>${LOGO}Labrynth</h1><p class="sub">${esc(msg)}</p>`), 403);

// ---- the handler ---------------------------------------------------------

export async function dashboard(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";
  if (path !== BASE && path !== `${BASE}/callback` && path !== `${BASE}/logout`) return null;

  const cfg = {
    issuer: env.OIDC_ISSUER,
    clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET,
    cookieSecret: env.LABRYNTH_COOKIE_SECRET,
  };
  // Fail closed: no login configured, no data served.
  if (!cfg.issuer || !cfg.clientId || !cfg.clientSecret || !cfg.cookieSecret) {
    return locked("Dashboard locked: Pocket ID login is not configured yet.");
  }
  const redirectUri = `${url.origin}${BASE}/callback`;

  if (path === `${BASE}/logout`) {
    return htmlResponse(page("Labrynth", `<h1>${LOGO}Labrynth</h1><p class="sub">Signed out. <a href="${BASE}">Sign in again</a>.</p>`), 200, [
      ["set-cookie", setCookie("labrynth_session", "", 0)],
    ]);
  }

  if (path === `${BASE}/callback`) {
    const stash = await unseal(cfg.cookieSecret, readCookie(request, "labrynth_oidc"));
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!stash || !code || !state || state !== stash.state) {
      return htmlResponse(page("Labrynth", `<h1>${LOGO}Labrynth</h1><p class="sub">Login expired or mismatched. <a href="${BASE}">Try again</a>.</p>`), 400);
    }
    try {
      const doc = await discover(cfg.issuer);
      const tok = await fetch(doc.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code_verifier: stash.verifier,
        }),
      });
      if (!tok.ok) throw new Error(`token ${tok.status}`);
      const claims = await verifyIdToken((await tok.json()).id_token, doc, cfg.clientId, stash.nonce);
      if (!claims) throw new Error("id_token did not verify");
      const email = String(claims.email || claims.preferred_username || claims.sub || "").toLowerCase();
      const allow = (env.LABRYNTH_ALLOWED_EMAILS || "")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (allow.length && !allow.includes(email)) {
        return htmlResponse(
          page("Labrynth", `<h1>${LOGO}Labrynth</h1><p class="sub">Signed in as ${esc(email)}, but that account is not allowed here.</p>`),
          403,
          [["set-cookie", setCookie("labrynth_oidc", "", 0)]]
        );
      }
      const session = await seal(cfg.cookieSecret, { email, exp: Math.floor(Date.now() / 1000) + SESSION_TTL });
      return htmlResponse(
        `<!DOCTYPE html><meta http-equiv="refresh" content="0;url=${BASE}">`,
        302,
        [
          ["location", BASE],
          ["set-cookie", setCookie("labrynth_session", session, SESSION_TTL)],
          ["set-cookie", setCookie("labrynth_oidc", "", 0)],
        ]
      );
    } catch (err) {
      return htmlResponse(page("Labrynth", `<h1>${LOGO}Labrynth</h1><p class="sub">Sign-in failed: ${esc(err.message)}. <a href="${BASE}">Try again</a>.</p>`), 502);
    }
  }

  // path === BASE : require a valid session, else start the login.
  const session = await unseal(cfg.cookieSecret, readCookie(request, "labrynth_session"));
  if (!session || !session.exp || session.exp * 1000 < Date.now()) {
    try {
      const doc = await discover(cfg.issuer);
      const state = randB64url(16);
      const nonce = randB64url(16);
      const verifier = randB64url(32);
      const auth = new URL(doc.authorization_endpoint);
      auth.search = new URLSearchParams({
        response_type: "code",
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        scope: "openid email profile",
        state,
        nonce,
        code_challenge: await sha256B64url(verifier),
        code_challenge_method: "S256",
      }).toString();
      return new Response(null, {
        status: 302,
        headers: new Headers([
          ["location", auth.toString()],
          ["set-cookie", setCookie("labrynth_oidc", await seal(cfg.cookieSecret, { state, nonce, verifier }), LOGIN_TTL)],
          ["cache-control", "no-store"],
        ]),
      });
    } catch (err) {
      return locked(`Login unavailable: ${err.message}`);
    }
  }

  if (!env.CF_ACCOUNT_ID || !env.LABRYNTH_AE_TOKEN) {
    return htmlResponse(
      page(
        "Labrynth",
        `<h1>${LOGO}Labrynth</h1><p class="sub">Signed in as ${esc(session.email)}. Analytics not configured — set CF_ACCOUNT_ID and the LABRYNTH_AE_TOKEN secret.</p>`
      )
    );
  }

  const body =
    `<h1>${LOGO}Labrynth</h1><p class="sub">Scanner activity · signed in as ${esc(session.email)} · <a href="${BASE}/logout">sign out</a></p>` +
    (await report((sql) => query(env, sql), { dataset: DATASET, base: BASE, range: url.searchParams.get("range") }));
  // The page is full of text scanners chose. It is all escaped; this header is
  // the second lock, so that only our own script could run even if it weren't.
  const nonce = randB64url(16);
  return htmlResponse(page("Labrynth", body, nonce), 200, [
    [
      "content-security-policy",
      `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    ],
  ]);
}
