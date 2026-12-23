// titlePages.js
// Public page of a show or movie (scenera.online/t/show/<id>, /t/movie/<id>, rewritten by Vercel to here), opened
// from the live share card without an account: poster, year, genres, overview, where to watch in the visitor's
// country, and "Add it to your list with Scenera" (Play), "Open in the app" (scenera://), "Open on the web".
// Messaging apps show the poster as the link preview.
const SITE = "https://scenera.online";
const TMDB = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const TXT = {
  en: { add: "Add it to your list with Scenera", open: "Already have Scenera? Open in the app", web: "Open on the web", where: "Where to watch", none: "Not available to stream in your country yet.", season: (n) => `${n} season${n === 1 ? "" : "s"}`, tag: "Track your shows and movies · Android and web", by: "Streaming data by JustWatch" },
  es: { add: "Añádela a tu lista con Scenera", open: "¿Ya tienes Scenera? Abrir en la app", web: "Abrir en la web", where: "Dónde verla", none: "Aún no disponible en streaming en tu país.", season: (n) => `${n} temporada${n === 1 ? "" : "s"}`, tag: "Organiza tus series y películas · Android y web", by: "Datos de streaming de JustWatch" },
  pt: { add: "Adicione à sua lista com o Scenera", open: "Já tem o Scenera? Abrir no app", web: "Abrir na web", where: "Onde assistir", none: "Ainda não disponível em streaming no seu país.", season: (n) => `${n} temporada${n === 1 ? "" : "s"}`, tag: "Organize suas séries e filmes · Android e web", by: "Dados de streaming por JustWatch" },
  it: { add: "Aggiungila alla tua lista con Scenera", open: "Hai già Scenera? Apri nell’app", web: "Apri sul web", where: "Dove guardarla", none: "Non ancora disponibile in streaming nel tuo paese.", season: (n) => `${n} stagion${n === 1 ? "e" : "i"}`, tag: "Organizza serie e film · Android e web", by: "Dati di streaming di JustWatch" },
  fr: { add: "Ajoutez-la à votre liste avec Scenera", open: "Vous avez déjà Scenera ? Ouvrir dans l’app", web: "Ouvrir sur le web", where: "Où regarder", none: "Pas encore disponible en streaming dans votre pays.", season: (n) => `${n} saison${n === 1 ? "" : "s"}`, tag: "Organisez vos séries et films · Android et web", by: "Données de streaming par JustWatch" },
  de: { add: "Mit Scenera auf deine Liste setzen", open: "Schon Scenera? In der App öffnen", web: "Im Web öffnen", where: "Wo ansehen", none: "In deinem Land noch nicht im Stream verfügbar.", season: (n) => `${n} Staffel${n === 1 ? "" : "n"}`, tag: "Organisiere Serien und Filme · Android und Web", by: "Streaming-Daten von JustWatch" },
  tr: { add: "Scenera ile listene ekle", open: "Scenera’n var mı? Uygulamada aç", web: "Web’de aç", where: "Nerede izlenir", none: "Ülkende henüz yayında değil.", season: (n) => `${n} sezon`, tag: "Dizilerini ve filmlerini düzenle · Android ve web", by: "Yayın verileri JustWatch’tan" },
  el: { add: "Βάλ' τη στη λίστα σου με το Scenera", open: "Έχεις ήδη το Scenera; Άνοιξε στην εφαρμογή", web: "Άνοιξε στο web", where: "Πού να τη δεις", none: "Δεν είναι ακόμα διαθέσιμη για streaming στη χώρα σου.", season: (n) => `${n} σεζόν`, tag: "Οργάνωσε σειρές και ταινίες · Android και web", by: "Δεδομένα streaming από JustWatch" },
};

const cache = new Map();
async function tmdbTitle(kind, id, lang) {
  const key = `${kind}:${id}:${lang}`;
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.v;
  const path = kind === "movie" ? "movie" : "tv";
  const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 7000);
  try {
    const r = await fetch(`${TMDB}/${path}/${id}?api_key=${process.env.TMDB_API_KEY}&language=${lang}&append_to_response=watch/providers`, { signal: ctrl.signal });
    if (!r.ok) return null;
    const v = await r.json();
    if (!v.overview && lang !== "en-US") {
      const r2 = await fetch(`${TMDB}/${path}/${id}?api_key=${process.env.TMDB_API_KEY}&language=en-US`, { signal: ctrl.signal }).catch(() => null);
      const en = r2 && r2.ok ? await r2.json() : null;
      if (en?.overview) v.overview = en.overview;
    }
    cache.set(key, { v, exp: Date.now() + 6 * 3600 * 1000 });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    return v;
  } catch { return null; } finally { clearTimeout(tm); }
}

function visitor(req) {
  const al = String(req.headers["accept-language"] || "en-US").split(",")[0].trim();
  const [l, rg] = al.split("-");
  const code = (l || "en").toLowerCase();
  const region = (rg || ({ el: "GR", it: "IT", es: "ES", pt: "BR", fr: "FR", de: "DE", tr: "TR" }[code] || "US")).toUpperCase().slice(0, 2);
  return { code: TXT[code] ? code : "en", tmdbLang: `${code}-${region}`, region };
}

function render(kind, id, d, v) {
  const T = TXT[v.code];
  const title = d.title || d.name || "";
  const year = String(d.release_date || d.first_air_date || "").slice(0, 4);
  const poster = d.poster_path ? `${IMG}/w500${d.poster_path}` : null;
  const backdrop = d.backdrop_path ? `${IMG}/w1280${d.backdrop_path}` : null;
  const meta = [year, (d.genres || []).slice(0, 3).map((g) => g.name).join(", "), kind === "show" && d.number_of_seasons ? T.season(d.number_of_seasons) : (d.runtime ? `${d.runtime} min` : "")].filter(Boolean).join(" · ");
  const wp = d["watch/providers"]?.results?.[v.region];
  const provs = [...(wp?.flatrate || []), ...(wp?.free || []), ...(wp?.ads || [])]
    .filter((p, i, a) => a.findIndex((x) => x.provider_id === p.provider_id) === i).slice(0, 6);
  const play = `https://play.google.com/store/apps/details?id=com.scenera.app&referrer=utm_source%3Dtitle_page%26utm_content%3D${kind}_${id}`;
  const app = `scenera://${kind === "movie" ? "movie" : "show"}?tmdbId=${id}`;
  const web = `${SITE}/app?${kind === "movie" ? "movie" : "show"}=${id}`;
  const desc = (d.overview || "").slice(0, 300);
  return `<!doctype html><html lang="${v.code}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}${year ? ` (${year})` : ""} · Scenera</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="video.${kind === "movie" ? "movie" : "tv_show"}"><meta property="og:site_name" content="Scenera">
<meta property="og:title" content="${esc(title)}${year ? ` (${year})` : ""}"><meta property="og:description" content="${esc(desc)}">
${poster ? `<meta property="og:image" content="${poster}">` : ""}<meta property="og:url" content="${SITE}/t/${kind}/${id}">
<style>
html,body{margin:0;background:#07060b;color:#f3efe8;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.hero{position:relative;min-height:260px;background:#111 ${backdrop ? `url(${backdrop}) center/cover` : ""}}
.hero:after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(7,6,11,.2),#07060b 92%)}
.wrap{position:relative;max-width:560px;margin:-150px auto 0;padding:0 16px calc(28px + env(safe-area-inset-bottom));z-index:1}
.top{display:flex;gap:16px;align-items:flex-end}
.top img{width:128px;border-radius:14px;box-shadow:0 14px 30px rgba(0,0,0,.6);flex-shrink:0}
h1{font-size:24px;line-height:1.2;margin:0 0 6px}.m{font-size:13px;color:#b8b2c4}
p.o{font-size:15px;line-height:1.6;color:#d8d3e0;margin:18px 0}
h2{font-size:14px;margin:18px 0 8px;color:#b8b2c4;font-weight:600}
.pv{display:flex;gap:10px;flex-wrap:wrap}.pv img{width:44px;height:44px;border-radius:10px}
.n{font-size:13px;color:#8d879a}.c{font-size:11px;color:#6e687a;margin-top:6px}
.btn{display:block;text-align:center;padding:15px 12px;border-radius:14px;font-weight:700;font-size:16px;text-decoration:none;margin-top:12px}
.p{background:#f3efe8;color:#07060b}.s{background:rgba(255,255,255,.1);color:#f3efe8;font-size:14px}
.tag{text-align:center;font-size:12px;color:#8d879a;margin-top:18px}.brand{letter-spacing:5px;font-weight:800}
</style></head><body>
<div class="hero"></div>
<div class="wrap">
<div class="top">${poster ? `<img src="${IMG}/w342${d.poster_path}" alt="">` : ""}<div><h1>${esc(title)}</h1><div class="m">${esc(meta)}</div></div></div>
${desc ? `<p class="o">${esc(d.overview)}</p>` : ""}
<h2>${T.where}</h2>
${provs.length ? `<div class="pv">${provs.map((p) => `<img src="${IMG}/w92${p.logo_path}" alt="${esc(p.provider_name)}" title="${esc(p.provider_name)}">`).join("")}</div><div class="c">${T.by}</div>` : `<div class="n">${T.none}</div>`}
<a class="btn p" href="${play}">${T.add}</a>
<a class="btn s" href="${app}">${T.open}</a>
<a class="btn s" href="${web}">${T.web}</a>
<div class="tag"><span class="brand">SCENERA</span><br>${T.tag}</div>
</div></body></html>`;
}

function mountTitlePages(app, { asyncHandler }) {
  app.get("/t/:kind/:id", asyncHandler(async (req, res) => {
    const kind = req.params.kind === "movie" ? "movie" : req.params.kind === "show" ? "show" : null;
    const id = /^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : null;
    if (!kind || !id) return res.status(404).send("Not found");
    const v = visitor(req);
    const d = await tmdbTitle(kind, id, v.tmdbLang);
    if (!d) return res.status(404).send("Not found");
    res.set("Cache-Control", "public, max-age=3600");
    res.set("Vary", "Accept-Language");
    // helmet's default policy blocks pictures from other sites; this page shows TMDB's posters and logos.
    res.set("Content-Security-Policy", "default-src 'none'; img-src https://image.tmdb.org; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.type("html").send(render(kind, id, d, v));
  }));
}

module.exports = { mountTitlePages, _render: render };
