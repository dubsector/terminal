// The page around every Labyrinth dashboard view: the mark, the frame, the
// styles shared by the pages, and the headers every response carries.

// Most values need no escaping, and this runs for every cell on a page, so
// look before replacing.
const UNSAFE = /[&<>"']/;
export function esc(value) {
  const s = String(value === undefined || value === null ? "" : value);
  if (!UNSAFE.test(s)) return s;
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// The Labyrinth mark: a pixel minotaur on a 16x16 grid, as filled column ranges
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

export { LOGO };

const BASE_CSS =
  `:root{color-scheme:dark}body{margin:0;padding:2rem;background:#0b0e14;color:#c9d1d9;` +
  `font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}` +
  `h1{font-size:1.2rem;margin:0 0 .25rem}.logo{width:1.35em;height:1.35em;vertical-align:-.28em;margin-right:.45em}` +
  `.sub{color:#8b949e;margin:0 0 1rem}a{color:#58a6ff}` +
  `.tabs{display:flex;flex-wrap:wrap;gap:1.25rem;margin:0 0 1.25rem;border-bottom:1px solid #1f2430;padding-bottom:.6rem}` +
  `.tabs b{color:#e6edf3}.tabs .count{color:#0b0e14;background:#d29922;border-radius:999px;padding:0 .45em;margin-left:.35em;font-weight:700}` +
  `.card{background:#12161f;border:1px solid #1f2430;border-radius:8px;padding:1rem;min-width:0}` +
  `.card h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.05em;color:#8b949e;margin:0 0 .75rem}` +
  `.big{font-size:2rem;color:#e6edf3}.row{display:flex;align-items:center;gap:.5rem;margin:.3rem 0}` +
  `.row .lbl{flex:0 0 42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
  `.bar{flex:1;height:14px}.bar>span{display:block;height:100%;background:#3987e5;border-radius:0 4px 4px 0}` +
  `.row .n{flex:0 0 auto;color:#8b949e}.empty{color:#8b949e;font-style:italic}.note{color:#8b949e;margin:.75rem 0 0}` +
  `.grid{display:grid;gap:1.25rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr))}.full{grid-column:1/-1}`;

// options: { css, script, nonce } - script only runs with a nonce, which the
// response's Content-Security-Policy must carry too (see secure()).
export function page(title, bodyHtml, options = {}) {
  return (
    `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex, nofollow"><link rel="icon" href="${FAVICON}"><title>${esc(title)}</title>` +
    `<style>${BASE_CSS}${options.css || ""}</style></head><body>` +
    bodyHtml +
    (options.script && options.nonce ? `<script nonce="${options.nonce}">${options.script}</script>` : "") +
    `</body></html>\n`
  );
}

export function htmlResponse(html, status = 200, extraHeaders) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
  });
  if (extraHeaders) for (const [k, v] of extraHeaders) headers.append(k, v);
  return new Response(html, { status, headers });
}

// The pages are full of text scanners chose. It is all escaped; this header is
// the second lock: only our own script may run, forms may only post back here,
// and nothing may frame the page.
export const secure = (nonce) => [
  "content-security-policy",
  `default-src 'none'; img-src data:; style-src 'unsafe-inline'; ${nonce ? `script-src 'nonce-${nonce}'; ` : ""}base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
];

// The heading every signed-in page starts with. tabs: [{ href, label, count }].
export function heading(session, base, tabs, current) {
  return (
    `<h1>${LOGO}Labyrinth</h1><p class="sub">Signed in as ${esc(session.email)} · <a href="${base}/logout">sign out</a></p>` +
    `<nav class="tabs" aria-label="Pages">` +
    tabs
      .map((t) => {
        const count = t.count ? `<span class="count">${Number(t.count)}</span>` : "";
        return t.href === current ? `<b aria-current="page">${esc(t.label)}${count}</b>` : `<a href="${t.href}">${esc(t.label)}${count}</a>`;
      })
      .join("") +
    `</nav>`
  );
}

export const plain = (message, extra = "") => page("Labyrinth", `<h1>${LOGO}Labyrinth</h1><p class="sub">${esc(message)}${extra}</p>`);
