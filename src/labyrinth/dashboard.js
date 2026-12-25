// The private Labyrinth dashboard: the login, and the routes behind it.
//
// dashboard(request, env) answers the /lab pages and returns null for any
// other path so the caller can carry on.
//
// The login is a standard OpenID Connect authorization-code flow with PKCE,
// done here in the Worker against a Pocket ID instance (no Cloudflare Access
// or other gateway in front):
//   GET  /lab            no session -> redirect to Pocket ID to sign in;
//                        signed in -> the activity page (report.js)
//   GET  /lab/callback   exchange the code, verify the id_token, set a signed
//                        session cookie, bounce back to /lab
//   GET  /lab/logout     clear the session cookie
//   GET  /lab/learn      what Labyrinth has learned and what it suggests (learn.js)
//   POST /lab/learn      the owner approves, renames, dismisses or switches
// The session is a short HMAC-signed cookie; nothing is stored server-side.
//
// Safety, by construction:
//   - Fail-closed: with login not configured it returns 403 and never touches
//     the data, so it cannot be left accidentally public.
//   - The id_token's signature (against Pocket ID's JWKS), issuer, audience,
//     expiry and nonce are all checked before a session is issued.
//   - LABYRINTH_ALLOWED_EMAILS, if set, restricts who may sign in.
//   - A POST needs the session cookie (SameSite=Lax, so another site cannot
//     send it), a token tied to that session, and an Origin that is this site.
//   - Everything shown comes from scanners (probed paths, user agents); all of
//     it is HTML-escaped, and a Content-Security-Policy backs that up.
//
// Config (see the README):
//   OIDC_ISSUER             e.g. https://auth.example.com
//   OIDC_CLIENT_ID          the client registered in Pocket ID
//   OIDC_CLIENT_SECRET      that client's secret             (Worker secret)
//   LABYRINTH_COOKIE_SECRET  random string, signs the session cookie (secret)
//   LABYRINTH_ALLOWED_EMAILS optional comma-separated allow-list
//   CF_ACCOUNT_ID           account id, for the SQL API
//   LABYRINTH_AE_TOKEN       API token (Account Analytics: Read)  (Worker secret)

import { page, plain, htmlResponse, secure, heading } from "./shell.js";
import { sql, canQuery, readDoc, withoutIgnored, DATASET, KEYS } from "./store.js";
import { normalizeRules } from "./rules.js";


const BASE = "/lab";
const SESSION_TTL = 8 * 3600; // seconds
const LOGIN_TTL = 600; // seconds the login round-trip cookie lives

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

// ---- the handler ---------------------------------------------------------

const locked = (message) => htmlResponse(plain(message), 403);

// The token a form must carry: only this session can have made it.
export const formToken = (secret, session) => hmac(secret, `form.${session.email}.${session.exp}`);

export async function dashboard(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";
  const LEARN = `${BASE}/learn`;
  if (path !== BASE && path !== `${BASE}/callback` && path !== `${BASE}/logout` && path !== LEARN) return null;
  const posting = request.method === "POST";
  if (request.method !== "GET" && request.method !== "HEAD" && !(posting && path === LEARN)) {
    return new Response("Method not allowed", { status: 405, headers: { allow: path === LEARN ? "GET, POST" : "GET" } });
  }

  const cfg = {
    issuer: env.OIDC_ISSUER,
    clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET,
    cookieSecret: env.LABYRINTH_COOKIE_SECRET,
  };
  // Fail closed: no login configured, no data served.
  if (!cfg.issuer || !cfg.clientId || !cfg.clientSecret || !cfg.cookieSecret) {
    return locked("Dashboard locked: Pocket ID login is not configured yet.");
  }
  const redirectUri = `${url.origin}${BASE}/callback`;

  if (path === `${BASE}/logout`) {
    return htmlResponse(plain("Signed out. ", `<a href="${BASE}">Sign in again</a>.`), 200, [
      ["set-cookie", setCookie("labyrinth_session", "", 0)],
    ]);
  }

  if (path === `${BASE}/callback`) {
    const stash = await unseal(cfg.cookieSecret, readCookie(request, "labyrinth_oidc"));
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!stash || !code || !state || state !== stash.state) {
      return htmlResponse(plain("Login expired or mismatched. ", `<a href="${BASE}">Try again</a>.`), 400);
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
      const allow = (env.LABYRINTH_ALLOWED_EMAILS || "")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (allow.length && !allow.includes(email)) {
        return htmlResponse(
          plain(`Signed in as ${email}, but that account is not allowed here.`),
          403,
          [["set-cookie", setCookie("labyrinth_oidc", "", 0)]]
        );
      }
      const session = await seal(cfg.cookieSecret, { email, exp: Math.floor(Date.now() / 1000) + SESSION_TTL });
      return htmlResponse(
        `<!DOCTYPE html><meta http-equiv="refresh" content="0;url=${stash.next === LEARN ? LEARN : BASE}">`,
        302,
        [
          ["location", stash.next === LEARN ? LEARN : BASE],
          ["set-cookie", setCookie("labyrinth_session", session, SESSION_TTL)],
          ["set-cookie", setCookie("labyrinth_oidc", "", 0)],
        ]
      );
    } catch (err) {
      return htmlResponse(plain(`Sign-in failed: ${err.message}. `, `<a href="${BASE}">Try again</a>.`), 502);
    }
  }

  // Everything from here on needs a valid session.
  // A session started before the name was corrected is still good.
  const session = await unseal(cfg.cookieSecret, readCookie(request, "labyrinth_session") || readCookie(request, "labrynth_session"));
  if (!session || !session.exp || session.exp * 1000 < Date.now()) {
    // A form sent without a session is refused, not sent off to sign in.
    if (posting) return htmlResponse(plain("Your session has ended. ", `<a href="${LEARN}">Sign in again</a>.`), 403);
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
          ["set-cookie", setCookie("labyrinth_oidc", await seal(cfg.cookieSecret, { state, nonce, verifier, next: path === LEARN ? LEARN : BASE }), LOGIN_TTL)],
          ["cache-control", "no-store"],
        ]),
      });
    } catch (err) {
      return locked(`Login unavailable: ${err.message}`);
    }
  }

  const token = await formToken(cfg.cookieSecret, session);
  const context = { url, session, token, base: BASE };

  if (path === LEARN) {
    let form = null;
    if (posting) {
      // Three checks before anything is changed: the request comes from this
      // site, it is an ordinary form of sane size, and it carries this
      // session's token.
      const site = request.headers.get("sec-fetch-site");
      if (request.headers.get("origin") !== url.origin || (site && site !== "same-origin")) return htmlResponse(plain("That request did not come from this page."), 403);
      if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return htmlResponse(plain("Unsupported form."), 415);
      // Refuse a large body by its declared size, before reading any of it.
      if (!(Number(request.headers.get("content-length")) <= 8192)) return htmlResponse(plain("That form is too large."), 413);
      const body = await request.text();
      if (body.length > 8192) return htmlResponse(plain("That form is too large."), 413);
      form = new URLSearchParams(body);
      if (!timingSafeEqual(String(form.get("token") || ""), token)) return htmlResponse(plain("That form has expired. ", `<a href="${LEARN}">Reload the page</a> and try again.`), 403);
    }
    const { learn } = await import("./learn.js");
    return learn(request, env, { ...context, form });
  }

  const [{ report, REPORT_CSS, REPORT_JS }, { waiting }, rulesDoc, inbox, networks] = await Promise.all([
    import("./report.js"),
    import("./suggest.js"),
    readDoc(env, KEYS.rules),
    readDoc(env, KEYS.inbox),
    readDoc(env, KEYS.networks),
  ]);
  const rules = normalizeRules(rulesDoc);
  const tabs = [
    { href: BASE, label: "Activity" },
    { href: LEARN, label: "Learning", count: waiting(inbox, rules).total },
  ];
  const head = heading(session, BASE, tabs, BASE);
  if (!canQuery(env)) {
    return htmlResponse(page("Labyrinth", head + `<p class="sub">Analytics is not configured: set CF_ACCOUNT_ID and the LABYRINTH_AE_TOKEN secret.</p>`), 200, [secure()]);
  }

  const body = head + (await report((text) => sql(env, text), { dataset: DATASET, base: BASE, range: url.searchParams.get("range"), site: url.searchParams.get("site"), rules, except: withoutIgnored(env), networks }));
  const nonce = randB64url(16);
  return htmlResponse(page("Labyrinth", body, { css: REPORT_CSS, script: REPORT_JS, nonce }), 200, [secure(nonce)]);
}
