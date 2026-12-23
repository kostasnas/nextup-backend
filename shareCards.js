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

// Words on the page, by the visitor's phone language (Accept-Language).
const L = {
  en: { web: "Open on the web", tip: "🎵 Tap the song to listen · Tap a poster to see the show", profile: "My profile", song: "🎵 Listen", show: "See the show", movie: "See the movie", install: "Get Scenera" },
  es: { web: "Abrir en la web", tip: "🎵 Toca la canción para escucharla · Toca un póster para ver la serie", profile: "Mi perfil", song: "🎵 Escuchar", show: "Ver la serie", movie: "Ver la película", install: "Descargar Scenera" },
  pt: { web: "Abrir na web", tip: "🎵 Toque na música para ouvir · Toque num pôster para ver a série", profile: "Meu perfil", song: "🎵 Ouvir", show: "Ver a série", movie: "Ver o filme", install: "Baixar o Scenera" },
  it: { web: "Apri sul web", tip: "🎵 Tocca la canzone per ascoltarla · Tocca un poster per vedere la serie", profile: "Il mio profilo", song: "🎵 Ascolta", show: "Vedi la serie", movie: "Vedi il film", install: "Scarica Scenera" },
  fr: { web: "Ouvrir sur le web", tip: "🎵 Touchez la chanson pour l’écouter · Touchez une affiche pour voir la série", profile: "Mon profil", song: "🎵 Écouter", show: "Voir la série", movie: "Voir le film", install: "Télécharger Scenera" },
  de: { web: "Im Web öffnen", tip: "🎵 Tippe auf den Song zum Anhören · Tippe auf ein Poster für die Serie", profile: "Mein Profil", song: "🎵 Anhören", show: "Serie ansehen", movie: "Film ansehen", install: "Scenera holen" },
  tr: { web: "Web’de aç", tip: "🎵 Dinlemek için şarkıya dokun · Diziyi görmek için bir postere dokun", profile: "Profilim", song: "🎵 Dinle", show: "Diziyi gör", movie: "Filmi gör", install: "Scenera’yı indir" },
  el: { web: "Άνοιξε στο web", tip: "🎵 Πάτα το τραγούδι για να το ακούσεις · Πάτα μια αφίσα για να δεις τη σειρά", profile: "Το προφίλ μου", song: "🎵 Άκου το τραγούδι", show: "Δες τη σειρά", movie: "Δες την ταινία", install: "Κατέβασε το Scenera" },
};
const langOf = (req) => { const c = String(req.headers["accept-language"] || "en").slice(0, 2).toLowerCase(); return L[c] ? c : "en"; };

function page(token, meta, lang = "en") {
  const T = L[lang] || L.en;
  const W = meta.w || 1080, H = meta.h || 1920;
  const pct = (v, of) => `${((v / of) * 100).toFixed(3)}%`;
  const spots = (meta.hotspots || []).map((h, i) => {
    const style = `left:${pct(h.x, W)};top:${pct(h.y, H)};width:${pct(h.w, W)};height:${pct(h.h, H)}`;
    let href = SITE, extra = "";
    if (h.type === "show") href = `${SITE}/t/show/${h.id}`;
    else if (h.type === "movie") href = `${SITE}/t/movie/${h.id}`;
    else if (h.type === "install") href = PLAY;
    else if (h.type === "song") { href = "#"; extra = ' data-song="1"'; }
    // Drawn icons (not ▶ / ↗ characters, which sit off-centre in some fonts). Centred on the right edge of thin rows,
    // top-right on tall boxes (posters).
    const PLAY_SVG = '<svg viewBox="0 0 12 12"><path d="M3.5 2.2v7.6L9.8 6z" fill="#fff"/></svg>';
    const OPEN_SVG = '<svg viewBox="0 0 12 12"><path d="M4 2.5h5.5V8M9.3 2.7 2.7 9.3" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const badge = h.type === "song" ? PLAY_SVG : h.type === "show" || h.type === "movie" ? OPEN_SVG : "";
    const tall = h.h > h.w * 0.6;
    return `<a class="hs${tall ? " tall" : ""}" style="${style};--d:${(i * 0.4).toFixed(1)}s" href="${esc(href)}"${extra} aria-label="${esc(T[h.type] || h.type)}" data-i="${i}"><span class="lab">${esc(T[h.type] || "")}</span>${badge ? `<span class="badge">${badge}</span>` : ""}</a>`;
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
.card{overflow:visible}.card img{border-radius:18px}
.hs{position:absolute;border-radius:12px;-webkit-tap-highlight-color:transparent;outline:1.5px dashed rgba(255,255,255,.35);outline-offset:-1px}
.hs:active,.hs.on{background:rgba(255,255,255,.12);box-shadow:0 0 0 2px rgba(255,255,255,.6)}
.hs.lit{animation:lit 1.1s ease-in-out}@keyframes lit{30%,70%{background:rgba(255,255,255,.16);box-shadow:0 0 0 3px #fff}}
.badge{position:absolute;right:6px;top:50%;margin-top:-11px;width:22px;height:22px;border-radius:50%;background:rgba(0,0,0,.7);color:#fff;display:flex;align-items:center;justify-content:center;pointer-events:none}
.badge svg{display:block;width:12px;height:12px}
.tall .badge{top:6px;margin-top:0}
.pulse .badge{animation:bp 2.4s ease-in-out infinite;animation-delay:var(--d,0s)}
@keyframes bp{0%,100%{transform:scale(1);box-shadow:0 0 0 0 rgba(255,255,255,.55)}50%{transform:scale(1.15);box-shadow:0 0 0 6px rgba(255,255,255,0)}}
.pulse .hs{animation:op 2.4s ease-in-out infinite;animation-delay:var(--d,0s)}
@keyframes op{0%,100%{outline-color:rgba(255,255,255,.3)}50%{outline-color:rgba(255,255,255,.7)}}
.lab{position:absolute;left:50%;bottom:calc(100% + 6px);transform:translateX(-50%);background:#fff;color:#07060b;font-size:12px;font-weight:700;padding:4px 9px;border-radius:8px;white-space:nowrap;opacity:0;transition:opacity .2s;pointer-events:none;z-index:2}
.hs.lit .lab{opacity:1}
.tip{font-size:13px;color:#cfc9da;text-align:center;margin:2px 8px 12px;line-height:1.5}
.bar{position:fixed;left:0;right:0;bottom:0;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:linear-gradient(transparent,#07060b 35%);display:flex;gap:10px;justify-content:center}
.btn{flex:1;max-width:220px;text-align:center;padding:13px 10px;border-radius:14px;font-weight:700;font-size:15px;text-decoration:none}
.p{background:#f3efe8;color:#07060b}.s{background:rgba(255,255,255,.12);color:#f3efe8}
.toast{position:fixed;left:50%;top:16px;transform:translateX(-50%);background:#1d1d24;border-radius:12px;padding:9px 14px;font-size:13px;opacity:0;transition:opacity .2s;max-width:90%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style></head><body>
<div class="wrap"><p class="tip">${esc(T.tip)}</p><div class="card"><img src="${img}" alt="${title}">${spots}</div></div>
<div class="toast" id="t"></div>
<div class="bar"><a class="btn p" href="${PLAY}">${esc(T.install)}</a><a class="btn s" href="${SITE}">${esc(T.web)}</a></div>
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
var hs=[].slice.call(document.querySelectorAll(".hs"));hs.forEach(function(h,i){setTimeout(function(){h.classList.add("lit");setTimeout(function(){h.classList.remove("lit")},1100)},700+i*900)});
setTimeout(function(){document.querySelector(".card").classList.add("pulse")},900+hs.length*900);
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
    res.set("Vary", "Accept-Language");
    res.type("html").send(page(req.params.token, rows[0].meta, langOf(req)));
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
