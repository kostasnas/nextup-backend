// weeklyPost.js
// "What people on Scenera are watching this week": a 3x3 poster grid for Threads/X, built from
// real app data, plus ready-to-paste captions. Semi-automatic: an external scheduler (cron-job.org,
// Tuesday morning) calls /admin/weekly-post/notify, the developer gets a push, opens
// /admin/weekly-post?secret=... and posts the image by hand.
//
// Ranking: distinct people who marked at least one episode of the show in the last 7 days. Only
// episodes marked in the app (source 'manual') or synced live from Trakt count, so a big file
// import can't push its whole history to the top. Test accounts are left out.
// The image never shows counts — only the order.
const fs = require("fs");
const path = require("path");
const { Resvg } = require("@resvg/resvg-js");
const { getPool } = require("./db");

const TEST_EMAILS = [
  "knasiovas@gmail.com", "knasiovas+reviewer@gmail.com", "knasiovas+ios@gmail.com",
  "kostasnas+30@gmail.com", "test@nextup.app", "brati.arieta@gmail.com", "ariet.blackeyed@gmail.com",
];

const FONT_FILES = ["DMSans-500.ttf", "DMSans-800.ttf"].map((f) => path.join(__dirname, "assets", "fonts", f));
const ICON = "data:image/png;base64," + fs.readFileSync(path.join(__dirname, "assets", "scenera-icon-108.png")).toString("base64");

const PLAY = "https://play.google.com/store/apps/details?id=com.scenera.app&referrer=utm_source%3D";

const TEXT = {
  en: {
    line1: "What people on Scenera", line2a: "are ", line2b: "watching this week", footer: "· Android & web",
    sub: "Ranked by how many people logged an episode this week",
    // ended: titles of shows in the top 5 that have finished airing (the "surprise" line), may be empty.
    caption: (ended) => (ended.length ? `${andList(ended, "and")} ${ended.length > 1 ? "are" : "is"} still in the top 5 😅\n` : "") + "What's your #1 right now?",
    captionEl: (ended) => (ended.length ? `Το ${andList(ended, "και")} είναι ακόμα στο top 5 😅\n` : "") + "Ποιο είναι το δικό σου #1 αυτή τη στιγμή;",
    reply: (src) => `It's on Android and web 👉 ${PLAY}${src}`,
    replyEl: "Υπάρχει για Android και web 👉 (link)",
  },
  pt: {
    line1: "O que a galera no Scenera", line2a: "está ", line2b: "assistindo esta semana", footer: "· Android e web",
    sub: "Ranking por quantas pessoas registraram um episódio esta semana",
    caption: (ended) => (ended.length ? `${andList(ended, "e")} ${ended.length > 1 ? "ainda estão" : "ainda está"} no top 5 😅\n` : "") + "Qual é o seu #1 agora?",
    captionEl: (ended) => (ended.length ? `Το ${andList(ended, "και")} είναι ακόμα στο top 5 😅\n` : "") + "Ποιο είναι το δικό σου #1 αυτή τη στιγμή;",
    reply: (src) => `Tem pra Android e web 👉 ${PLAY}${src}`,
    replyEl: "Υπάρχει για Android και web 👉 (link)",
  },
};

// localePrefix: e.g. "pt" to count only people whose sign-up locale starts with it.
async function getTopShows({ days = 7, limit = 9, localePrefix = null } = {}) {
  const { rows } = await getPool().query(
    `select s.tmdb_id, s.title, s.poster_path, count(distinct we.user_id)::int as users
       from watched_episodes we
       join episodes e on e.id = we.episode_id
       join shows s on s.id = e.show_id
       join auth.users u on u.id = we.user_id
      where we.watched_at >= now() - make_interval(days => $1::int)
        and coalesce(we.source, 'manual') in ('manual', 'trakt_sync')
        and lower(coalesce(u.email, '')) <> all($2::text[])
        and s.poster_path is not null
        and ($3::text is null or lower(coalesce(u.raw_user_meta_data->'acquisition'->>'locale', '')) like $3 || '%')
      group by s.tmdb_id, s.title, s.poster_path
      order by users desc, max(we.watched_at) desc
      limit $4`,
    [days, TEST_EMAILS, localePrefix, limit]
  );
  return rows;
}

// Portuguese image: Portuguese-speaking people's own list when it is big enough (9 shows, the top
// one with at least 2 people), otherwise the global list with Portuguese text.
async function getList(lang) {
  if (lang === "pt") {
    const pt = await getTopShows({ localePrefix: "pt" });
    if (pt.length >= 9 && pt[0].users >= 2) return { shows: pt, scope: "pt" };
  }
  return { shows: await getTopShows(), scope: "all" };
}

async function posterDataUri(posterPath, size = "w342") {
  const r = await fetch(`https://image.tmdb.org/t/p/${size}${posterPath}`);
  if (!r.ok) throw new Error(`poster ${posterPath}: ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const type = r.headers.get("content-type") || "image/jpeg";
  return `data:${type};base64,${buf.toString("base64")}`;
}

const andList = (arr, word) => (arr.length > 1 ? `${arr.slice(0, -1).join(", ")} ${word} ${arr[arr.length - 1]}` : arr[0] || "");

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Same layout as the first hand-made post: 1080 wide, 3x3 posters 280x420, green #n badges.
function buildSvg(posters, lang) {
  const t = TEXT[lang] || TEXT.en;
  const W = 1080, H = 1724, PW = 280, PH = 420, GAP = 22, TOP = 282;
  const x0 = (W - (3 * PW + 2 * GAP)) / 2;
  const cells = posters.map((p, i) => {
    const x = x0 + (i % 3) * (PW + GAP), y = TOP + Math.floor(i / 3) * (PH + GAP);
    return `<clipPath id="c${i}"><rect x="${x}" y="${y}" width="${PW}" height="${PH}" rx="18"/></clipPath>
<rect x="${x}" y="${y}" width="${PW}" height="${PH}" rx="18" fill="#1a1f27"/>
<image href="${p}" x="${x}" y="${y}" width="${PW}" height="${PH}" preserveAspectRatio="xMidYMid slice" clip-path="url(#c${i})"/>
<rect x="${x + 10}" y="${y + 10}" width="66" height="46" rx="14" fill="#2fe37a"/>
<text x="${x + 43}" y="${y + 44}" text-anchor="middle" font-size="30" font-weight="800" fill="#0f1217">#${i + 1}</text>`;
  }).join("\n");
  const fy = TOP + 3 * PH + 2 * GAP + 40; // footer row top
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="DM Sans">
<defs><radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="864" cy="0" r="900" gradientTransform="translate(864 0) scale(1 0.667) translate(-864 0)">
<stop offset="0" stop-color="#1f4a30"/><stop offset="0.6" stop-color="#1f4a30" stop-opacity="0"/></radialGradient></defs>
<rect width="${W}" height="${H}" fill="#0f1217"/><rect width="${W}" height="${H}" fill="url(#glow)"/>
<text x="${W / 2}" y="114" text-anchor="middle" font-size="58" font-weight="800" letter-spacing="-1" fill="#f2f4f7">${esc(t.line1)}</text>
<text x="${W / 2}" y="178" text-anchor="middle" font-size="58" font-weight="800" letter-spacing="-1" fill="#f2f4f7">${esc(t.line2a)}<tspan fill="#2fe37a">${esc(t.line2b)}</tspan></text>
<text x="${W / 2}" y="230" text-anchor="middle" font-size="26" font-weight="500" fill="#9aa3b2">${esc(t.sub)}</text>
${cells}
<g transform="translate(${W / 2} ${fy})">
<clipPath id="ic"><rect x="-210" y="0" width="54" height="54" rx="13"/></clipPath>
<image href="${ICON}" x="-210" y="0" width="54" height="54" clip-path="url(#ic)"/>
<text x="-139" y="39" font-size="34" font-weight="800" fill="#f2f4f7">Scenera<tspan dx="14" font-size="28" font-weight="500" fill="#9aa3b2">${esc(t.footer)}</tspan></text>
</g>
</svg>`;
}

const cache = new Map(); // lang -> { at, png, list }
const CACHE_MS = 10 * 60 * 1000;

async function renderWeeklyPost(lang = "en") {
  lang = TEXT[lang] ? lang : "en";
  const hit = cache.get(lang);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  const list = await getList(lang);
  const shows = list.shows.slice(0, 9);
  if (shows.length < 9) throw new Error(`Only ${shows.length} shows had activity in the last 7 days — need 9.`);
  const [posters, ended] = await Promise.all([Promise.all(shows.map((s) => posterDataUri(s.poster_path))), endedInTop5(shows, lang)]);
  const png = new Resvg(buildSvg(posters, lang), {
    font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: "DM Sans" },
  }).render().asPng();
  const out = { at: Date.now(), png, list: { ...list, shows, ended } };
  cache.set(lang, out);
  return out;
}

// Titles in the top 5 of shows that finished long ago: TMDB status Ended/Canceled AND last episode aired
// 2+ years ago (a show that ended last year is no surprise), and only well-known shows (TMDB vote
// count >= MIN_VOTES), so an obscure title never becomes the "surprise". For Portuguese the title is
// the pt-BR one from TMDB. Any TMDB problem = left out.
const MIN_VOTES = 2000;
async function endedInTop5(shows, lang = "en") {
  const { tmdbFetch } = require("./episodeSync");
  const cutoff = new Date(Date.now() - 2 * 365 * 86400000).toISOString().slice(0, 10);
  const q = lang === "pt" ? "?language=pt-BR" : "";
  const res = await Promise.all(shows.slice(0, 5).map((s) => tmdbFetch(`/tv/${s.tmdb_id}${q}`).catch(() => null)));
  return shows.slice(0, 5)
    .map((s, i) => ({ s, d: res[i] }))
    .filter(({ d }) => d && (d.status === "Ended" || d.status === "Canceled") && d.last_air_date && d.last_air_date < cutoff && (d.vote_count || 0) >= MIN_VOTES)
    .map(({ s, d }) => (lang === "pt" && d.name ? d.name : s.title)).slice(0, 2);
}

function captions(lang, ended) {
  const t = TEXT[lang] || TEXT.en;
  const src = lang === "pt" ? "threads_pt" : "threads";
  return {
    caption: t.caption(ended || []), captionEl: t.captionEl(ended || []),
    replyThreads: t.reply(src), replyX: t.reply(lang === "pt" ? "x_pt" : "x"), replyEl: t.replyEl,
  };
}

const h = (s) => esc(s).replace(/"/g, "&quot;");

async function renderAdminPage(secret) {
  const q = encodeURIComponent(secret);
  const blocks = [];
  for (const lang of ["en", "pt"]) {
    let r;
    try { r = await renderWeeklyPost(lang); } catch (e) {
      blocks.push(`<section><h2>${lang.toUpperCase()}</h2><p class="err">${h(e.message)}</p></section>`);
      continue;
    }
    const c = captions(lang, r.list.ended);
    const rows = r.list.shows.map((s, i) => `<tr><td>#${i + 1}</td><td>${h(s.title)}</td><td>${s.users}</td></tr>`).join("");
    const box = (label, text) => `<div class="box"><div class="lbl">${label}</div><pre>${h(text)}</pre><button onclick="cp(this)">Αντιγραφή</button></div>`;
    blocks.push(`<section><h2>${lang === "en" ? "Αγγλικά" : "Πορτογαλικά"}${lang === "pt" ? ` <small>(${r.list.scope === "pt" ? "λίστα από πορτογαλόφωνους χρήστες" : "όλοι οι χρήστες — λίγοι πορτογαλόφωνοι αυτή την εβδομάδα"})</small>` : ""}</h2>
<a href="/admin/weekly-post.png?secret=${q}&lang=${lang}" target="_blank"><img src="/admin/weekly-post.png?secret=${q}&lang=${lang}" alt=""></a>
<p class="hint">Πάτα την εικόνα για να ανοίξει μόνη της και κράτα το δάχτυλο πάνω της για αποθήκευση.</p>
${box("Κείμενο post", c.caption)}<p class="el">${h(c.captionEl).replace(/\n/g, "<br>")}</p>
${box("Reply με link — Threads", c.replyThreads)}${box("Reply με link — X (όχι στο πρώτο post)", c.replyX)}<p class="el">${h(c.replyEl)}</p>
<details><summary>Άτομα ανά σειρά (μόνο για σένα)</summary><table>${rows}</table></details></section>`);
  }
  return `<!doctype html><html lang="el"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Weekly post</title>
<style>body{margin:0;background:#0f1217;color:#f2f4f7;font:16px/1.5 system-ui,sans-serif;padding:16px}main{max-width:560px;margin:auto}
h1{font-size:22px}h2{font-size:18px;margin-top:32px}small{color:#9aa3b2;font-weight:400}img{width:100%;border-radius:12px;display:block}
.hint,.el{color:#9aa3b2;font-size:14px}.box{background:#1a1f27;border-radius:10px;padding:12px;margin-top:12px}.lbl{font-size:13px;color:#2fe37a}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:15px/1.5 system-ui,sans-serif;margin:6px 0}button{background:#2fe37a;color:#0f1217;border:0;border-radius:8px;padding:8px 14px;font-weight:700}
table{border-collapse:collapse;width:100%}td{padding:4px 8px;border-bottom:1px solid #262c36}.err{color:#ff8080}</style></head>
<body><main><h1>Εβδομαδιαίο post</h1><p class="hint">Τελευταίες 7 μέρες. Η εικόνα δεν δείχνει νούμερα.</p>${blocks.join("")}</main>
<script>function cp(b){var t=b.previousElementSibling.textContent;(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){b.textContent="Αντιγράφηκε"},function(){var r=document.createRange();r.selectNodeContents(b.previousElementSibling);var s=getSelection();s.removeAllRanges();s.addRange(r)})}</script></body></html>`;
}

module.exports = { getTopShows, renderWeeklyPost, renderAdminPage, buildSvg, FONT_FILES, ICON, PLAY, TEST_EMAILS, esc, posterDataUri };
