// Where Labrynth keeps things on Cloudflare: reading probes back through the
// Analytics Engine SQL API, and the handful of small JSON documents that hold
// what has been learned (a Workers KV namespace bound as LABRYNTH_KV).
//
// Each document has exactly one writer, so two updates can never overwrite
// each other's work:
//   rules   the owner's decisions, written only by dashboard actions
//   pacing  the pacing mix, written only by the daily job
//   inbox   suggestions waiting for the owner, written only by the daily job
//   job     where the daily job has got to, written only by the daily job
export const KEYS = { rules: "labrynth/rules", pacing: "labrynth/pacing", inbox: "labrynth/inbox", job: "labrynth/job" };

export const DATASET = "labrynth";
export const MISSES = "labrynth_misses";

export const canQuery = (env) => Boolean(env && env.CF_ACCOUNT_ID && env.LABRYNTH_AE_TOKEN);

// Runs one query and returns its rows. The text is always built here from
// fixed pieces and from values this code made itself (see literal()); nothing a
// scanner sent is ever part of it.
export async function sql(env, text) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.LABRYNTH_AE_TOKEN}`, "content-type": "text/plain" },
    // Said outright, because the documentation disagrees with itself about
    // what comes back when it is left out.
    body: `${text} FORMAT JSON`,
  });
  if (!res.ok) throw new Error(`SQL ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).data || [];
}

// A value for a query, quoted. Only plain host names and hex fingerprints get
// through: anything else throws before a query is ever sent.
export function literal(value) {
  const s = String(value);
  if (!/^[a-z0-9][a-z0-9.-]{0,99}$/.test(s)) throw new Error("not a safe value for a query");
  return `'${s}'`;
}

export async function readDoc(env, key) {
  if (!env.LABRYNTH_KV) return null;
  try {
    return await env.LABRYNTH_KV.get(key, { type: "json" });
  } catch (err) {
    console.log("labrynth", `could not read ${key}:`, String(err && err.message));
    return null;
  }
}

export async function writeDoc(env, key, doc) {
  const body = JSON.stringify(doc);
  try {
    await env.LABRYNTH_KV.put(key, body);
  } catch {
    // KV takes one write a second to the same key; wait that out once.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await env.LABRYNTH_KV.put(key, body);
  }
}
