// finalePost.js
// "S2 FINALE · JUST AIRED — how would you rate it?" posts for Threads/X, for season finales of shows
// many people in the app have in their list. Semi-automatic, like weeklyPost.js: a daily evening cron
// (/admin/finale-post/notify) pushes the developer when a finale airs in the next 24 hours, with the
// Athens time to schedule the post for (about an hour after the episode ends); the image and captions
// are on /admin/finale-post?secret=...
//
// Finales come from TMDB (episode_type "finale" on next/last episode to air). Seasons released all at
// once (every episode on the same date, e.g. Netflix) are skipped: nobody watches those finales on the
// same night. The exact air time comes from TVmaze (airstamp, UTC); without it only the date is known.
const { Resvg } = require("@resvg/resvg-js");
const { getPool } = require("./db");
const { tmdbFetch } = require("./episodeSync");
const { FONT_FILES, ICON, PLAY, TEST_EMAILS, esc, posterDataUri } = require("./weeklyPost");

const MIN_USERS = Math.max(1, parseInt(process.env.FINALE_MIN_USERS || "3", 10) || 3);
const MAX_SHOWS = 200;
const TZ = "Europe/Athens";

const TEXT = {
  en: {
    pill: (n) => `S${n} FINALE · JUST AIRED`, ask: "How would you rate it? 1–10", nospoil: "No spoilers in the replies",
    footer: "· Android & web",
    caption: (t, n) => `${t} S${n} finale just aired 👀\nHow would you rate it? 1–10 (no spoilers please 🙏)`,
    captionEl: (t, n) => `Μόλις βγήκε το finale της ${n}ης σεζόν του ${t} 👀\nΠόσο θα το βαθμολογούσες; 1–10 (χωρίς spoilers 🙏)`,
    reply: (src) => `I track my shows on my own app, Android and web 👉 ${PLAY}${src}`,
    replyEl: "Καταγράφω τις σειρές μου στη δική μου εφαρμογή, για Android και web 👉 (link)",
  },
  pt: {
    pill: (n) => `FINAL DA T${n} · ACABOU DE SAIR`, ask: "Que nota você dá? 1–10", nospoil: "Sem spoilers nas respostas",
    footer: "· Android e web",
    caption: (t, n) => `Acabou de sair o final da T${n} de ${t} 👀\nQue nota você dá? 1–10 (sem spoilers 🙏)`,
    captionEl: (t, n) => `Μόλις βγήκε το finale της ${n}ης σεζόν του ${t} 👀\nΤι βαθμό του δίνεις; 1–10 (χωρίς spoilers 🙏)`,
    reply: (src) => `Eu acompanho minhas séries no meu próprio app, Android e web 👉 ${PLAY}${src}`,
    replyEl: "Καταγράφω τις σειρές μου στη δική μου εφαρμογή, για Android και web 👉 (link)",
  },
};

// Shows in many people's lists (not dropped), test accounts left out.
async function popularShows() {
  const { rows } = await getPool().query(
    `select s.tmdb_id, s.title, s.poster_path, count(distinct w.user_id)::int as users
       from user_watchlist w
       join shows s on s.id = w.show_id
       join auth.users u on u.id = w.user_id
      where coalesce(w.status, 'watching') <> 'dropped'
        and lower(coalesce(u.email, '')) <> all($1::text[])
      group by s.tmdb_id, s.title, s.poster_path
     having count(distinct w.user_id) >= $2
      order by users desc
      limit $3`,
    [TEST_EMAILS, MIN_USERS, MAX_SHOWS]
  );
  return rows;
}

async function fetchJson(url, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    return r.ok ? await r.json() : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

// Exact UTC air time and runtime from TVmaze, found through the IMDb or TVDB id. null when unknown.
async function tvmazeAirtime(tmdbId, season, number) {
  const ext = await tmdbFetch(`/tv/${tmdbId}/external_ids`).catch(() => null);
  if (!ext) return null;
  let show = null;
  if (ext.imdb_id) show = await fetchJson(`https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(ext.imdb_id)}`);
  if (!show && ext.tvdb_id) show = await fetchJson(`https://api.tvmaze.com/lookup/shows?thetvdb=${ext.tvdb_id}`);
  if (!show?.id) return null;
  const ep = await fetchJson(`https://api.tvmaze.com/shows/${show.id}/episodebynumber?season=${season}&number=${number}`);
  if (!ep?.airstamp) return null;
  return { airstamp: ep.airstamp, runtime: ep.runtime || show.runtime || show.averageRuntime || 60 };
}

const dayStr = (d) => d.toISOString().slice(0, 10);

let listCache = null; // { at, list }
const LIST_CACHE_MS = 3 * 60 * 60 * 1000;

// Finales from 2 days ago to `days` ahead, soonest first.
async function getFinales({ days = 7 } = {}) {
  if (listCache && Date.now() - listCache.at < LIST_CACHE_MS) return listCache.list;
  const from = dayStr(new Date(Date.now() - 2 * 86400000));
  const to = dayStr(new Date(Date.now() + days * 86400000));
  const shows = await popularShows();
  const out = [];
  for (const s of shows) {
    const d = await tmdbFetch(`/tv/${s.tmdb_id}`).catch(() => null);
    if (!d) continue;
    const ep = [d.next_episode_to_air, d.last_episode_to_air].find((e) => e && e.episode_type === "finale" && e.air_date >= from && e.air_date <= to);
    if (!ep) continue;
    const season = await tmdbFetch(`/tv/${s.tmdb_id}/season/${ep.season_number}`).catch(() => null);
    const dates = new Set((season?.episodes || []).map((e) => e.air_date).filter(Boolean));
    if (dates.size <= 1) continue; // whole season released at once
    const tv = await tvmazeAirtime(s.tmdb_id, ep.season_number, ep.episode_number);
    const postAt = tv ? new Date(new Date(tv.airstamp).getTime() + (tv.runtime + 60) * 60000) : null;
    out.push({
      tmdbId: s.tmdb_id, title: d.name || s.title, users: s.users, season: ep.season_number, episode: ep.episode_number,
      airDate: ep.air_date, airstamp: tv?.airstamp || null, postAt: postAt ? postAt.toISOString() : null,
      poster: season?.poster_path || d.poster_path || s.poster_path,
    });
  }
  out.sort((a, b) => (a.postAt || a.airDate).localeCompare(b.postAt || b.airDate));
  listCache = { at: Date.now(), list: out };
  return out;
}

const athens = (iso) => new Date(iso).toLocaleString("el-GR", { timeZone: TZ, weekday: "short", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });

// Width of a piece of text in the image's font, measured by rendering it on its own.
function textWidth(text, size, weight, spacing = 0) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="200"><text x="0" y="150" font-family="DM Sans" font-size="${size}" font-weight="${weight}" letter-spacing="${spacing}">${esc(text)}</text></svg>`;
  const box = new Resvg(svg, { font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: "DM Sans" } }).getBBox();
  return box ? box.width : text.length * size * 0.6;
}

// Same layout as the approved mockup: 1080x1350, blurred poster background, pill, big poster, title, question.
function buildSvg(poster, title, season, lang) {
  const t = TEXT[lang] || TEXT.en;
  const W = 1080, H = 1350, PW = 480, PH = 720, PX = (W - PW) / 2, PY = 168;
  const pill = t.pill(season);
  const pw = Math.round(textWidth(pill, 30, 800, 2)) + 56;
  const titleSize = title.length > 26 ? 48 : title.length > 18 ? 56 : 64;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="DM Sans">
<defs>
<filter id="blur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="55"/></filter>
<linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0.4" stop-color="#0f1217" stop-opacity="0"/><stop offset="0.88" stop-color="#0f1217"/></linearGradient>
<filter id="shadow" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="30" stdDeviation="35" flood-color="#000" flood-opacity="0.65"/></filter>
<clipPath id="pc"><rect x="${PX}" y="${PY}" width="${PW}" height="${PH}" rx="24"/></clipPath>
<clipPath id="ic"><rect x="-210" y="0" width="54" height="54" rx="13"/></clipPath>
</defs>
<rect width="${W}" height="${H}" fill="#0f1217"/>
<image href="${poster}" x="-60" y="-60" width="${W + 120}" height="${H + 120}" preserveAspectRatio="xMidYMid slice" filter="url(#blur)" opacity="0.55"/>
<rect width="${W}" height="${H}" fill="url(#fade)"/>
<rect x="${(W - pw) / 2}" y="64" width="${pw}" height="58" rx="29" fill="#2fe37a"/>
<text x="${W / 2}" y="104" text-anchor="middle" font-size="30" font-weight="800" letter-spacing="2" fill="#0f1217">${esc(pill)}</text>
<rect x="${PX}" y="${PY}" width="${PW}" height="${PH}" rx="24" fill="#1a1f27" filter="url(#shadow)"/>
<image href="${poster}" x="${PX}" y="${PY}" width="${PW}" height="${PH}" preserveAspectRatio="xMidYMid slice" clip-path="url(#pc)"/>
<text x="${W / 2}" y="${PY + PH + 112}" text-anchor="middle" font-size="${titleSize}" font-weight="800" letter-spacing="-1" fill="#f2f4f7">${esc(title)}</text>
<text x="${W / 2}" y="${PY + PH + 176}" text-anchor="middle" font-size="40" font-weight="500" fill="#c7cdd6">${esc(t.ask)}</text>
<text x="${W / 2}" y="${PY + PH + 226}" text-anchor="middle" font-size="28" font-weight="500" fill="#8a93a2">${esc(t.nospoil)}</text>
<g transform="translate(${W / 2} 1252)">
<image href="${ICON}" x="-210" y="0" width="54" height="54" clip-path="url(#ic)"/>
<text x="-139" y="39" font-size="34" font-weight="800" fill="#f2f4f7">Scenera<tspan dx="14" font-size="28" font-weight="500" fill="#9aa3b2">${esc(t.footer)}</tspan></text>
</g>
</svg>`;
}

const pngCache = new Map(); // key -> { at, png }
async function renderFinalePng(tmdbId, lang = "en") {
  lang = TEXT[lang] ? lang : "en";
  const f = (await getFinales()).find((x) => String(x.tmdbId) === String(tmdbId));
  if (!f) throw new Error("No finale for this show in the current window");
  const key = `${tmdbId}:${f.season}:${lang}`;
  const hit = pngCache.get(key);
  if (hit && Date.now() - hit.at < LIST_CACHE_MS) return hit.png;
  const poster = await posterDataUri(f.poster, "w780");
  const png = new Resvg(buildSvg(poster, f.title, f.season, lang), {
    font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: "DM Sans" },
  }).render().asPng();
  if (pngCache.size > 40) pngCache.clear();
  pngCache.set(key, { at: Date.now(), png });
  return png;
}

// Finales whose post time (or, without TVmaze, air date) falls in the next 24 hours — what the evening push announces.
async function finalesForTonight() {
  const now = Date.now(), end = now + 24 * 3600000;
  const tomorrow = dayStr(new Date(now + 86400000));
  return (await getFinales()).filter((f) => (f.postAt ? (Date.parse(f.postAt) >= now && Date.parse(f.postAt) < end) : f.airDate === tomorrow));
}

const h = (s) => esc(s).replace(/"/g, "&quot;");

async function renderAdminPage(secret) {
  const q = encodeURIComponent(secret);
  const list = await getFinales();
  const items = list.map((f) => {
    const when = f.postAt ? `Βάλε το post για: <b>${h(athens(f.postAt))}</b> (ώρα Ελλάδας)` : `Προβολή: ${h(f.airDate)} — άγνωστη ώρα, βάλε το post το πρωί μετά`;
    const langs = ["en", "pt"].map((lang) => {
      const t = TEXT[lang];
      const box = (label, text) => `<div class="box"><div class="lbl">${label}</div><pre>${h(text)}</pre><button onclick="cp(this)">Αντιγραφή</button></div>`;
      const img = `/admin/finale-post.png?secret=${q}&tmdb=${f.tmdbId}&lang=${lang}`;
      return `<h3>${lang === "en" ? "Αγγλικά" : "Πορτογαλικά"}</h3><a href="${img}" target="_blank"><img loading="lazy" src="${img}" alt=""></a>
${box("Κείμενο post", t.caption(f.title, f.season))}<p class="el">${h(t.captionEl(f.title, f.season)).replace(/\n/g, "<br>")}</p>
${box("Reply με link — Threads", t.reply(lang === "pt" ? "threads_pt" : "threads"))}${box("Reply με link — X", t.reply(lang === "pt" ? "x_pt" : "x"))}<p class="el">${h(t.replyEl)}</p>`;
    }).join("");
    return `<section><h2>${h(f.title)} — S${f.season} finale</h2><p>${when}</p><p class="hint">${f.users} άτομα την έχουν στη λίστα τους (μόνο για σένα)</p><details><summary>Εικόνες και κείμενα</summary>${langs}</details></section>`;
  }).join("");
  return `<!doctype html><html lang="el"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Finale posts</title>
<style>body{margin:0;background:#0f1217;color:#f2f4f7;font:16px/1.5 system-ui,sans-serif;padding:16px}main{max-width:560px;margin:auto}
h1{font-size:22px}h2{font-size:18px;margin:28px 0 4px}h3{font-size:16px;color:#9aa3b2}img{width:100%;border-radius:12px;display:block}summary{color:#2fe37a;cursor:pointer}
.hint,.el{color:#9aa3b2;font-size:14px}.box{background:#1a1f27;border-radius:10px;padding:12px;margin-top:12px}.lbl{font-size:13px;color:#2fe37a}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:15px/1.5 system-ui,sans-serif;margin:6px 0}button{background:#2fe37a;color:#0f1217;border:0;border-radius:8px;padding:8px 14px;font-weight:700}</style></head>
<body><main><h1>Finale posts</h1><p class="hint">Season finales από 2 μέρες πριν έως 7 μέρες μπροστά, σε σειρές που έχουν τουλάχιστον ${MIN_USERS} άτομα στη λίστα τους. Οι σεζόν που βγήκαν ολόκληρες μαζί παραλείπονται.</p>
${items || "<p>Κανένα finale αυτές τις μέρες.</p>"}</main>
<script>function cp(b){var t=b.previousElementSibling.textContent;(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){b.textContent="Αντιγράφηκε"},function(){var r=document.createRange();r.selectNodeContents(b.previousElementSibling);var s=getSelection();s.removeAllRanges();s.addRange(r)})}</script></body></html>`;
}

module.exports = { getFinales, finalesForTonight, renderFinalePng, renderAdminPage, buildSvg, athens };
