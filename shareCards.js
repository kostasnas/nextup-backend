// shareCards.js
// The "live" profile card: a link (scenera.online/c/<token>, rewritten by Vercel to here) that opens the same card as
// the picture, where parts can be tapped — the song plays a 30 second preview, a poster or "Watching now" opens that
// show, the name and the footer lead to Scenera. Messaging apps show the card picture as the link's preview (og:image).
// The app sends the card picture and where its parts are (hotspots, in card pixels); one card per person, replaced
// each time they share again, same token.
const crypto = require("crypto");
const { getPool } = require("./db");

const SITE = "https://scenera.online";
const PLAY = "https://play.google.com/store/apps/details?id=com.scenera.app&referrer=utm_source%3Dlive_card";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clean = (s, n) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");
const num = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);

function cleanHotspots(list) {
  const out = [];
  for (const h of Array.isArray(list) ? list.slice(0, 30) : []) {
    const type = ["profile", "song", "show", "movie", "install"].includes(h?.type) ? h.type : null;
    const x = num(h?.x), y = num(h?.y), w = num(h?.w), hh = num(h?.h);
    if (!type || [x, y, w, hh].some((v) => v == null || v < 0 || v > 4000)) continue;
    const id = type === "show" || type === "movie" ? num(h.id) : null;
    if ((type === "show" || type === "movie") && !id) continue;
    out.push({ type, x, y, w, h: hh, ...(id ? { id } : {}) });
  }
  return out;
}

async function deezerPreview(title, artist) {
  const q = artist ? `track:"${title}" artist:"${artist}"` : title;
  const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(`https://api.deezer.com/search/track?q=${encodeURIComponent(q)}&limit=5`, { signal: ctrl.signal });
    const d = await r.json();
    const t = (d.data || []).find((x) => typeof x.preview === "string" && x.preview.startsWith("https://"));
    return t ? { preview: t.preview, title: t.title_short || t.title, artist: t.artist?.name || "" } : null;
  } catch { return null; } finally { clearTimeout(tm); }
}

function page(token, meta) {
  const W = meta.w || 1080, H = meta.h || 1920;
  const pct = (v, of) => `${((v / of) * 100).toFixed(3)}%`;
  const spots = (meta.hotspots || []).map((h, i) => {
    const style = `left:${pct(h.x, W)};top:${pct(h.y, H)};width:${pct(h.w, W)};height:${pct(h.h, H)}`;
    let href = SITE, extra = "";
    if (h.type === "show") href = `${SITE}/t/show/${h.id}`;
    else if (h.type === "movie") href = `${SITE}/t/movie/${h.id}`;
    else if (h.type === "install") href = PLAY;
    else if (h.type === "song") { href = "#"; extra = ' data-song="1"'; }
    return `<a class="hs" style="${style}" href="${esc(href)}"${extra} aria-label="${esc(h.type)}" data-i="${i}"></a>`;
  }).join("");
  const title = esc(meta.title || "My Scenera card");
  const desc = esc(meta.description || "Track your shows and movies on Scenera");
  const img = `${SITE}/c/${token}/card.jpg?v=${meta.v || 1}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title}</title>
<meta property="og:type" content="website"><meta property="og:site_name" content="Scenera">
<meta property="og:title" content="${title}"><meta property="og:description" content="${desc}">
<meta property="og:image" content="${img}"><meta property="og:image:width" content="${W}"><meta property="og:image:height" content="${H}">
<meta property="og:url" content="${SITE}/c/${token}"><meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${img}"><meta name="robots" content="noindex">
<style>
html,body{margin:0;background:#07060b;color:#f3efe8;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.wrap{max-width:480px;margin:0 auto;padding:12px 12px calc(90px + env(safe-area-inset-bottom))}
.card{position:relative;width:100%;aspect-ratio:${W}/${H};border-radius:18px;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,.5)}
.card img{width:100%;height:100%;display:block}
.hs{position:absolute;border-radius:12px;-webkit-tap-highlight-color:transparent}
.hs:active,.hs.on{background:rgba(255,255,255,.12);box-shadow:0 0 0 2px rgba(255,255,255,.5)}
.hint .hs{animation:hint 1.8s ease-in-out 2}
@keyframes hint{50%{box-shadow:0 0 0 2px rgba(255,255,255,.55);background:rgba(255,255,255,.08)}}
.bar{position:fixed;left:0;right:0;bottom:0;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:linear-gradient(transparent,#07060b 35%);display:flex;gap:10px;justify-content:center}
.btn{flex:1;max-width:220px;text-align:center;padding:13px 10px;border-radius:14px;font-weight:700;font-size:15px;text-decoration:none}
.p{background:#f3efe8;color:#07060b}.s{background:rgba(255,255,255,.12);color:#f3efe8}
.toast{position:fixed;left:50%;top:16px;transform:translateX(-50%);background:#1d1d24;border-radius:12px;padding:9px 14px;font-size:13px;opacity:0;transition:opacity .2s;max-width:90%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style></head><body>
<div class="wrap"><div class="card hint"><img src="${img}" alt="${title}">${spots}</div></div>
<div class="toast" id="t"></div>
<div class="bar"><a class="btn p" href="${PLAY}">Get Scenera</a><a class="btn s" href="${SITE}">Open on the web</a></div>
<audio id="a" preload="none"></audio>
<script>
(function(){var a=document.getElementById("a"),t=document.getElementById("t"),tm,loaded=false;
function toast(m){t.textContent=m;t.style.opacity=1;clearTimeout(tm);tm=setTimeout(function(){t.style.opacity=0},2600)}
document.querySelectorAll("[data-song]").forEach(function(el){el.addEventListener("click",function(e){e.preventDefault();
 if(loaded&&!a.paused){a.pause();el.classList.remove("on");return}
 if(loaded){a.play();el.classList.add("on");return}
 toast("…");fetch("/c/${token}/preview").then(function(r){return r.json()}).then(function(d){
  if(!d||!d.preview){toast("No preview for this song");return}
  a.src=d.preview;loaded=true;a.play().then(function(){el.classList.add("on");toast("♫ "+d.title+(d.artist?" · "+d.artist:""))}).catch(function(){toast("Tap again to play")});
 }).catch(function(){toast("No preview for this song")})})});
a.addEventListener("ended",function(){document.querySelectorAll("[data-song]").forEach(function(el){el.classList.remove("on")})});
})();
</script></body></html>`;
}

function mountShareCards(app, { requireAuth, asyncHandler, express }) {
  // Create or replace my live card. Body: { image: base64 JPEG, w, h, hotspots, song: {title, artist}, title, description }
  app.post("/share-card", express.json({ limit: "6mb" }), requireAuth, asyncHandler(async (req, res) => {
    const b = req.body || {};
    const b64 = typeof b.image === "string" ? b.image.replace(/^data:image\/\w+;base64,/, "") : "";
    const image = Buffer.from(b64, "base64");
    if (image.length < 1000 || image.length > 4 * 1024 * 1024) return res.status(400).json({ error: "Bad image" });
    const meta = {
      w: num(b.w) || 1080, h: num(b.h) || 1920, hotspots: cleanHotspots(b.hotspots),
      song: b.song?.title ? { title: clean(b.song.title, 150), artist: clean(b.song.artist, 150) } : null,
      title: clean(b.title, 90), description: clean(b.description, 160), v: Date.now(),
    };
    const pool = getPool();
    const { rows } = await pool.query("select token from share_cards where user_id = $1", [req.userId]);
    const token = rows[0]?.token || crypto.randomBytes(6).toString("base64url");
    await pool.query(
      `insert into share_cards (token, user_id, image, meta, updated_at) values ($1, $2, $3, $4, now())
       on conflict (user_id) do update set image = excluded.image, meta = excluded.meta, updated_at = now()`,
      [token, req.userId, image, meta]
    );
    res.json({ url: `${SITE}/c/${token}` });
  }));

  app.get("/c/:token", asyncHandler(async (req, res) => {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(req.params.token)) return res.status(404).send("Not found");
    const { rows } = await getPool().query("select meta from share_cards where token = $1", [req.params.token]);
    if (!rows[0]) return res.status(404).send("This card isn't available.");
    res.set("Cache-Control", "public, max-age=300");
    // helmet's default policy blocks inline script and outside media; this page needs its small script (the song)
    // and plays Deezer's preview.
    res.set("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; media-src https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.type("html").send(page(req.params.token, rows[0].meta));
  }));

  app.get("/c/:token/card.jpg", asyncHandler(async (req, res) => {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(req.params.token)) return res.status(404).end();
    const { rows } = await getPool().query("select image from share_cards where token = $1", [req.params.token]);
    if (!rows[0]) return res.status(404).end();
    res.set("Cache-Control", "public, max-age=86400");
    res.type("image/jpeg").send(rows[0].image);
  }));

  app.get("/c/:token/preview", asyncHandler(async (req, res) => {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(req.params.token)) return res.status(404).json({});
    const { rows } = await getPool().query("select meta from share_cards where token = $1", [req.params.token]);
    const song = rows[0]?.meta?.song;
    res.set("Cache-Control", "no-store");
    if (!song) return res.json({});
    res.json((await deezerPreview(song.title, song.artist)) || (await deezerPreview(song.title, "")) || {});
  }));
}

module.exports = { mountShareCards, _page: page };
