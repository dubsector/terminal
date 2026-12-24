// The Labrynth metrics dashboard. This is the Cloudflare-specific glue that
// sits around the portable trap in labrynth.js - it does not belong in that
// file, which stays dependency-free so it can be lifted onto any site.
//
// Two jobs:
//   recordHit(env, hit) - write one trapped request into a Workers Analytics
//     Engine dataset. Called from the worker's onHit. A no-op if no dataset is
//     bound, so local dev and un-configured deploys just skip it.
//   dashboard(request, env) - serve GET /labrynth: a private page that queries
//     the dataset and charts the scanner activity. Returns a Response for the
//     dashboard path, or null so the caller can carry on.
//
// Safety, by construction:
//   - The page is fail-closed. With no Access configured it returns 403 and
//     never touches the data, so it cannot be left accidentally public.
//   - When Access *is* configured, the Cf-Access-Jwt-Assertion token is
//     verified here (signature against the team's JWKS, audience, expiry) -
//     defence in depth, in case someone reaches the Worker's *.workers.dev URL
//     directly, around the Access app on the custom domain.
//   - Every value shown comes from a scanner (the probed path, its user agent):
//     all of it is HTML-escaped before it reaches the page.
//
// Config (all read from env; see README "Labrynth dashboard"):
//   LABRYNTH_AE          Analytics Engine dataset binding (wrangler.toml)
//   ACCESS_TEAM_DOMAIN   e.g. yourteam.cloudflareaccess.com
//   ACCESS_AUD           the Access application's AUD tag
//   CF_ACCOUNT_ID        account id, for the SQL API
//   LABRYNTH_AE_TOKEN    API token (Account Analytics: Read), a Worker secret

const DATASET = "labrynth";
const DASHBOARD_PATH = "/labrynth";

// ---- writing -------------------------------------------------------------

// Map a hit to a data point. blobs are the groupable dimensions, the single
// double is a count of 1, and the index (the sampling key) is the source IP so
// activity can be grouped by attacker. Nothing is awaited; the runtime writes
// in the background.
export function recordHit(env, hit) {
  if (!env || !env.LABRYNTH_AE) return;
  try {
    env.LABRYNTH_AE.writeDataPoint({
      blobs: [
        (hit.path || "").slice(0, 200),
        hit.kind || "",
        hit.tool || "",
        (hit.userAgent || "").slice(0, 400),
      ],
      doubles: [1],
      indexes: [(hit.ip || "unknown").slice(0, 96)],
    });
  } catch {
    // Metrics must never take a response down with them.
  }
}

// ---- Access token verification ------------------------------------------

const b64url = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

let jwks = { domain: null, at: 0, keys: null };
async function teamKeys(domain) {
  if (jwks.keys && jwks.domain === domain && Date.now() - jwks.at < 3600_000) return jwks.keys;
  const res = await fetch(`https://${domain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`certs ${res.status}`);
  const { keys } = await res.json();
  jwks = { domain, at: Date.now(), keys };
  return keys;
}

// Verify the Access application token. Returns the user's email on success,
// or null on any failure - an expired token, a bad signature, the wrong
// audience, or a missing token all land the caller on the 403 page.
async function verifyAccess(request, env) {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = b64urlJson(parts[0]);
    const payload = b64urlJson(parts[1]);
    if (payload.exp && payload.exp * 1000 < Date.now()) return null;
    const auds = [].concat(payload.aud || []);
    if (!auds.includes(env.ACCESS_AUD)) return null;

    const jwk = (await teamKeys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), signed);
    return ok ? payload.email || payload.sub || "authenticated" : null;
  } catch {
    return null;
  }
}

// ---- querying ------------------------------------------------------------

async function query(env, sql) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.LABRYNTH_AE_TOKEN}`, "content-type": "text/plain" },
    body: sql,
  });
  if (!res.ok) throw new Error(`SQL ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).data || [];
}

// ---- rendering -----------------------------------------------------------

const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(title, bodyHtml) {
  return (
    `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex, nofollow"><title>${esc(title)}</title>` +
    `<style>` +
    `:root{color-scheme:dark}body{margin:0;padding:2rem;background:#0b0e14;color:#c9d1d9;` +
    `font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}` +
    `h1{font-size:1.2rem;margin:0 0 .25rem}.sub{color:#768390;margin:0 0 1.5rem}` +
    `.grid{display:grid;gap:1.25rem;grid-template-columns:repeat(auto-fit,minmax(280px,1fr))}` +
    `.card{background:#12161f;border:1px solid #1f2430;border-radius:8px;padding:1rem}` +
    `.card h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.05em;color:#768390;margin:0 0 .75rem}` +
    `.big{font-size:2rem;color:#e6edf3}.row{display:flex;align-items:center;gap:.5rem;margin:.3rem 0}` +
    `.row .lbl{flex:0 0 42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
    `.bar{flex:1;background:#1f2430;border-radius:3px;height:14px;overflow:hidden}` +
    `.bar>span{display:block;height:100%;background:#3b82f6}.row .n{flex:0 0 auto;color:#768390}` +
    `.tag{color:#f0883e}.empty{color:#768390;font-style:italic}</style></head><body>` +
    bodyHtml +
    `</body></html>\n`
  );
}

// A horizontal bar list from rows of { label, n }, scaled to the largest.
function bars(rows, { tag } = {}) {
  if (!rows.length) return `<p class="empty">No activity yet.</p>`;
  const max = Math.max(...rows.map((r) => r.n)) || 1;
  return rows
    .map(
      (r) =>
        `<div class="row"><span class="lbl${tag ? " tag" : ""}">${esc(r.label || "—")}</span>` +
        `<span class="bar"><span style="width:${Math.max(2, Math.round((r.n / max) * 100))}%"></span></span>` +
        `<span class="n">${r.n}</span></div>`
    )
    .join("");
}

export async function dashboard(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== DASHBOARD_PATH && url.pathname !== DASHBOARD_PATH + "/") return null;

  const locked = (msg) =>
    new Response(page("Labrynth", `<h1>Labrynth</h1><p class="sub">${esc(msg)}</p>`), {
      status: 403,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });

  // Fail closed: without Access configured the dashboard never serves data.
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    return locked("Dashboard locked: Cloudflare Access is not configured yet.");
  }
  const who = await verifyAccess(request, env);
  if (!who) return locked("Access denied.");

  if (!env.CF_ACCOUNT_ID || !env.LABRYNTH_AE_TOKEN) {
    return new Response(
      page(
        "Labrynth",
        `<h1>Labrynth</h1><p class="sub">Signed in as ${esc(who)}. Analytics not configured — ` +
          `set CF_ACCOUNT_ID and the LABRYNTH_AE_TOKEN secret.</p>`
      ),
      { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }
    );
  }

  const num = (rows, col) => (rows[0] && Number(rows[0][col])) || 0;
  try {
    const [d1, d7, paths, kinds, tools, ips] = await Promise.all([
      query(env, `SELECT SUM(_sample_interval) AS n FROM ${DATASET} WHERE timestamp > NOW() - INTERVAL '1' DAY`),
      query(env, `SELECT SUM(_sample_interval) AS n FROM ${DATASET} WHERE timestamp > NOW() - INTERVAL '7' DAY`),
      query(env, `SELECT blob1 AS k, SUM(_sample_interval) AS n FROM ${DATASET} WHERE timestamp > NOW() - INTERVAL '7' DAY GROUP BY k ORDER BY n DESC LIMIT 12`),
      query(env, `SELECT blob2 AS k, SUM(_sample_interval) AS n FROM ${DATASET} WHERE timestamp > NOW() - INTERVAL '7' DAY GROUP BY k ORDER BY n DESC`),
      query(env, `SELECT blob3 AS k, SUM(_sample_interval) AS n FROM ${DATASET} WHERE timestamp > NOW() - INTERVAL '7' DAY GROUP BY k ORDER BY n DESC`),
      query(env, `SELECT index1 AS k, SUM(_sample_interval) AS n FROM ${DATASET} WHERE timestamp > NOW() - INTERVAL '7' DAY GROUP BY k ORDER BY n DESC LIMIT 12`),
    ]);
    const toRows = (r) => r.map((x) => ({ label: x.k === "" ? "(none)" : x.k, n: Number(x.n) }));
    const body =
      `<h1>Labrynth</h1><p class="sub">Scanner activity · signed in as ${esc(who)}</p>` +
      `<div class="grid">` +
      `<div class="card"><h2>Probes · last 24h</h2><div class="big">${num(d1, "n")}</div></div>` +
      `<div class="card"><h2>Probes · last 7 days</h2><div class="big">${num(d7, "n")}</div></div>` +
      `<div class="card"><h2>Top paths (7d)</h2>${bars(toRows(paths))}</div>` +
      `<div class="card"><h2>By decoy type (7d)</h2>${bars(toRows(kinds))}</div>` +
      `<div class="card"><h2>By tool (7d)</h2>${bars(toRows(tools), { tag: true })}</div>` +
      `<div class="card"><h2>Top source IPs (7d)</h2>${bars(toRows(ips))}</div>` +
      `</div>`;
    return new Response(page("Labrynth", body), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
    });
  } catch (err) {
    return new Response(
      page("Labrynth", `<h1>Labrynth</h1><p class="sub">Signed in as ${esc(who)}. Query failed: ${esc(err.message)}</p>`),
      { status: 502, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }
    );
  }
}
