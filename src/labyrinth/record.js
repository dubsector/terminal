// Writing probes down. Cloudflare-specific: one Workers Analytics Engine data
// point per trapped probe, written when the scanner leaves, and one per request
// that found nothing at all (a "miss"), which is where new bait is discovered.
// Both are no-ops when their dataset is not bound.
//
// Stored rows are read back by position (blob1, double1, ...), so only ever
// add to the END of these lists. Rows from before a field was added lack it.
//
//   Probes (binding LABYRINTH_AE)
//     blob1 path          blob6 AS organization   blob11 pacing given ("door:file")
//     blob2 decoy kind    blob7 country           blob12 client signature
//     blob3 tool          blob8 city              blob13 stack signature
//     blob4 user agent    blob9 site              blob14 header names
//     blob5 AS number     blob10 kind of bot      blob15 HTTP and TLS version
//     double1 1           double3 1 if it stayed to the end
//     double2 ms held     double4 ms planned      double5 doors already passed
//     index1 IP
//
//   Misses (binding LABYRINTH_MISS_AE)
//     blob1 path          blob5 AS number         blob9  client signature
//     blob2 method        blob6 AS organization   blob10 stack signature
//     blob3 kind of bot   blob7 country           blob11 "1" if it says it is a crawler
//     blob4 user agent    blob8 site
//     double1 1           index1 IP
import { signatures, isCrawler } from "./classify.js";

// Headers the network in front of the Worker adds or rewrites. They say nothing
// about the client, so they stay out of its fingerprint.
const ADDED = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|cdn-loop$|host$|connection$|x-request-id$|via$|forwarded$|priority$|accept-encoding$)/;

// What can be told about the client from this one request.
export function clientOf(request) {
  const cf = request.cf || {};
  const names = [];
  for (const name of request.headers.keys()) if (!ADDED.test(name) && !names.includes(name)) names.push(name);
  const headerNames = names.sort().join(",").slice(0, 400);
  const protocol = String(cf.httpProtocol || "");
  const tls = [cf.tlsVersion, cf.tlsClientCiphersSha1, cf.tlsClientExtensionsSha1Le].map((v) => String(v || "")).join("|");
  const userAgent = request.headers.get("user-agent") || "";
  return {
    userAgent,
    headerNames,
    transport: [protocol, cf.tlsVersion].filter(Boolean).join(" ").slice(0, 40),
    ...signatures({ userAgent, headerNames, protocol, tls }),
  };
}

const text = (value, max) => String(value === undefined || value === null ? "" : value).slice(0, max);

export function recordHit(env, hit, request, client) {
  if (!env || !env.LABYRINTH_AE) return;
  const cf = (request && request.cf) || {};
  const c = client || {};
  const pace = hit.pace || {};
  try {
    env.LABYRINTH_AE.writeDataPoint({
      blobs: [
        text(hit.path, 200),
        text(hit.kind, 20),
        text(hit.tool, 40),
        text(hit.userAgent, 400),
        text(cf.asn, 12),
        text(cf.asOrganization, 120),
        text(cf.country, 4),
        text(cf.city, 80),
        text(hit.site, 100).toLowerCase(),
        text(pace.type, 80),
        text(pace.tag, 20),
        text(c.sig, 16),
        text(c.stack, 16),
        text(c.headerNames, 400),
        text(c.transport, 40),
      ],
      doubles: [
        1,
        // At least 1 when measured, so 0 means "not timed".
        hit.heldMs === undefined ? 0 : Math.max(1, Math.round(hit.heldMs)),
        hit.completed ? 1 : 0,
        Math.round(Number(hit.delayMs) || 0),
        Number(hit.steps) || 0,
      ],
      indexes: [text(hit.ip || "unknown", 96)],
    });
  } catch {
    // Metrics must never take a response down with them.
  }
}

export function recordMiss(env, request, client, type) {
  if (!env || !env.LABYRINTH_MISS_AE) return;
  const cf = request.cf || {};
  const url = new URL(request.url);
  try {
    env.LABYRINTH_MISS_AE.writeDataPoint({
      blobs: [
        text(url.pathname, 200),
        text(request.method, 12),
        text(type, 80),
        text(client.userAgent, 400),
        text(cf.asn, 12),
        text(cf.asOrganization, 120),
        text(cf.country, 4),
        text(url.hostname, 100).toLowerCase(),
        text(client.sig, 16),
        text(client.stack, 16),
        isCrawler(client.userAgent) ? "1" : "",
      ],
      doubles: [1],
      indexes: [text(request.headers.get("cf-connecting-ip") || "unknown", 96)],
    });
  } catch {
    // As above.
  }
}
