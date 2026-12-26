// live.js
// "Live": one public feed of short posts about series and movies, visible to every Scenera user.
//
// Closed test: while LIVE_OPEN is not "true", only the e-mails in LIVE_TESTERS (comma separated, Render env var) can
// use any of these routes. Everyone else gets 403 "live_closed", so it is enforced here and not only in the app.
// LIVE_ADMINS (default knasiovas@gmail.com) may pin the question of the day, delete any post and see report counts.
//
//   GET    /live/access                      { allowed, isAdmin }          (never 403)
//   GET    /live/me                          { noticeVersion, noticeAccepted, postsLeftToday }
//   PUT    /live/me/notice                   { version, ageConfirmed: true }  rules + 16+ (needed before the first post)
//   GET    /live/feed?filter&before&limit    filter: everyone | following; newest first; first page also returns `pinned`
//   GET    /live/posts/:id                   one post with its replies (one level)
//   POST   /live/posts                       { body, spoiler?, title?, parentId?, pinned? }  title = { kind, tmdbId, name, posterPath }
//   DELETE /live/posts/:id                   my own post (admin: any)
//   PUT    /live/posts/:id/like   (DELETE = unlike)
//   POST   /live/posts/:id/report            { reason? }  one report per person; 3 different reporters hide the post
//   POST   /live/users/:id/block             same block as in Followers (both ways, follows removed)
//   GET    /live/notifications               likes and replies on my posts (likes on one post are grouped) + unread count
//   GET    /live/notifications/unread        { unread, adminOpen }  (small, for the red dot)
//   GET    /live/users/:id/posts?kind=posts|replies&before   one person's posts or replies (first page also returns counts)
//   POST   /live/notifications/read          { openId? }  mark one thread (or everything) as read
//   PUT    /live/me/settings                 { notifications: boolean }
//   GET    /live/admin/reports?tab=open|hidden|done   admin only: reported posts with the reasons
//   POST   /live/admin/posts/:id/keep        admin only: close the reports and show the post again
//
// Limits: posts 5 per 30 minutes and 10 a day; replies 10 an hour and 30 a day (admins are exempt). Every post and reply is checked by
// liveModeration.js before it is stored; a post that cannot be checked is not published.
// Tables are created on first use, so there is no manual migration step.
const { getPool } = require("./db");
const store = require("./commsStore");
const { moderateLive, MAX_LEN } = require("./liveModeration");
const { block } = require("./follows");

const NOTICE_VERSION = "live-1";
// Rolling limits per person: a short window (minutes) and a 24 hour total. Posts: 5 per 30 minutes, 10 per day.
// Replies: 10 per hour, 30 per day. The admin accounts (LIVE_ADMINS) are not limited, so they can test freely.
const POST_BURST = 5, POST_BURST_MIN = 30, POST_DAY = 10, REPLY_BURST = 10, REPLY_BURST_MIN = 60, REPLY_DAY = 30;
const HIDE_AT_REPORTS = 3;
const PAGE = 20;
const MAX_REPLIES = 200;
const REPORT_REASONS = ["spam", "harassment", "hateful", "spoiler", "other"];
// Push titles in the receiver's language: someone, replied, liked post, liked reply, n liked post, n liked reply
const PUSH_T = {
  en: ["Someone", (w) => `${w} replied to your post`, (w) => `${w} liked your post`, (w) => `${w} liked your reply`, (n) => `${n} people liked your post`, (n) => `${n} people liked your reply`],
  el: ["Κάποιος", (w) => `${w}: νέα απάντηση στην ανάρτησή σου`, (w) => `${w}: like στην ανάρτησή σου`, (w) => `${w}: like στην απάντησή σου`, (n) => `Σε ${n} άτομα άρεσε η ανάρτησή σου`, (n) => `Σε ${n} άτομα άρεσε η απάντησή σου`],
  es: ["Alguien", (w) => `${w} respondió a tu publicación`, (w) => `A ${w} le gustó tu publicación`, (w) => `A ${w} le gustó tu respuesta`, (n) => `A ${n} personas les gustó tu publicación`, (n) => `A ${n} personas les gustó tu respuesta`],
  pt: ["Alguém", (w) => `${w} respondeu à sua publicação`, (w) => `${w} curtiu sua publicação`, (w) => `${w} curtiu sua resposta`, (n) => `${n} pessoas curtiram sua publicação`, (n) => `${n} pessoas curtiram sua resposta`],
  it: ["Qualcuno", (w) => `${w} ha risposto al tuo post`, (w) => `A ${w} piace il tuo post`, (w) => `A ${w} piace la tua risposta`, (n) => `A ${n} persone piace il tuo post`, (n) => `A ${n} persone piace la tua risposta`],
  fr: ["Quelqu'un", (w) => `${w} a répondu à votre publication`, (w) => `${w} a aimé votre publication`, (w) => `${w} a aimé votre réponse`, (n) => `${n} personnes ont aimé votre publication`, (n) => `${n} personnes ont aimé votre réponse`],
  de: ["Jemand", (w) => `${w} hat auf deinen Beitrag geantwortet`, (w) => `${w} mag deinen Beitrag`, (w) => `${w} mag deine Antwort`, (n) => `${n} Personen gefällt dein Beitrag`, (n) => `${n} Personen gefällt deine Antwort`],
  pl: ["Ktoś", (w) => `${w} odpowiedział(a) na Twój post`, (w) => `${w} polubił(a) Twój post`, (w) => `${w} polubił(a) Twoją odpowiedź`, (n) => `Twój post polubiło ${n} osób`, (n) => `Twoją odpowiedź polubiło ${n} osób`],
  tr: ["Biri", (w) => `${w} gönderine yanıt verdi`, (w) => `${w} gönderini beğendi`, (w) => `${w} yanıtını beğendi`, (n) => `${n} kişi gönderini beğendi`, (n) => `${n} kişi yanıtını beğendi`],
  id: ["Seseorang", (w) => `${w} membalas postinganmu`, (w) => `${w} menyukai postinganmu`, (w) => `${w} menyukai balasanmu`, (n) => `${n} orang menyukai postinganmu`, (n) => `${n} orang menyukai balasanmu`],
  ru: ["Кто-то", (w) => `${w} ответил(а) на ваш пост`, (w) => `${w} оценил(а) ваш пост`, (w) => `${w} оценил(а) ваш ответ`, (n) => `Ваш пост понравился: ${n}`, (n) => `Ваш ответ понравился: ${n}`],
  uk: ["Хтось", (w) => `${w} відповів(ла) на ваш допис`, (w) => `${w} вподобав(ла) ваш допис`, (w) => `${w} вподобав(ла) вашу відповідь`, (n) => `Ваш допис сподобався: ${n}`, (n) => `Ваша відповідь сподобалася: ${n}`],
  ar: ["شخص ما", (w) => `ردّ ${w} على منشورك`, (w) => `أعجب ${w} بمنشورك`, (w) => `أعجب ${w} بردّك`, (n) => `أعجب ${n} أشخاص بمنشورك`, (n) => `أعجب ${n} أشخاص بردّك`],
  hi: ["किसी ने", (w) => `${w} ने आपकी पोस्ट का जवाब दिया`, (w) => `${w} को आपकी पोस्ट पसंद आई`, (w) => `${w} को आपका जवाब पसंद आया`, (n) => `${n} लोगों को आपकी पोस्ट पसंद आई`, (n) => `${n} लोगों को आपका जवाब पसंद आया`],
};
async function langOfUser(userId) {
  const { rows } = await getPool().query(
    "select raw_user_meta_data->>'language' as l, raw_user_meta_data->'acquisition'->>'locale' as loc from auth.users where id = $1::uuid", [userId]);
  for (const v of [rows[0]?.l, rows[0]?.loc]) { const l = String(v || "").slice(0, 2).toLowerCase(); if (PUSH_T[l]) return l; }
  return "en";
}

const EDIT_WINDOW_MIN = 30; // a post or reply can be edited by its author for this long after it was posted
const TRANSLATE_PER_MIN = 30;

// One image or one GIF per post. Images: the app uploads them to our Supabase bucket (the sender's own folder);
// GIFs: Giphy's CDN only. Images are checked by the vision model; one that can't be checked is not published.
function pickImage(userId, b) {
  const { checkImageUrl, checkGifUrl } = require("./commsWrite");
  if (b?.gifUrl) { const g = checkGifUrl(b.gifUrl); return g ? { url: g.url, kind: "gif" } : { bad: true }; }
  if (b?.imageUrl) { const i = checkImageUrl(userId, b.imageUrl); return i ? { url: i.url, kind: "image" } : { bad: true }; }
  return null;
}
async function checkPicture(res, image) {
  if (!image || image.kind !== "image") return true;
  const { moderateImage } = require("./commsModeration");
  const im = await moderateImage(image.url);
  if (im.ok) return true;
  if (im.unavailable) { fail(res, 503, "Images can't be checked right now. Try again later.", "image_unavailable"); return false; }
  console.warn("Live image blocked by moderation:", im.reason || "unspecified");
  fail(res, 422, "Not published.", "image_blocked");
  return false;
}
const translateHits = new Map();
function translateLimited(userId) {
  const now = Date.now();
  const arr = (translateHits.get(userId) || []).filter((t) => now - t < 60000);
  if (arr.length >= TRANSLATE_PER_MIN) { translateHits.set(userId, arr); return true; }
  arr.push(now); translateHits.set(userId, arr); return false;
}

const LIKE_PUSH_GAP_MIN = 10; // at most one push per post for likes in this window; replies always push

let ready = null;
function ensureTables() {
  if (!ready) {
    ready = getPool().query(`
      create table if not exists live_posts (
        id bigserial primary key,
        user_id uuid not null,
        parent_id bigint references live_posts(id) on delete cascade,
        body text not null,
        spoiler boolean not null default false,
        title_kind text,
        title_tmdb_id integer,
        title_name text,
        title_poster text,
        is_pinned boolean not null default false,
        hidden boolean not null default false,
        language text,
        created_at timestamptz not null default now()
      );
      create index if not exists live_posts_feed_idx on live_posts (id desc) where parent_id is null;
      create index if not exists live_posts_parent_idx on live_posts (parent_id, id);
      create index if not exists live_posts_user_idx on live_posts (user_id, created_at desc);
      create table if not exists live_likes (
        post_id bigint not null references live_posts(id) on delete cascade,
        user_id uuid not null,
        created_at timestamptz not null default now(),
        primary key (post_id, user_id)
      );
      create table if not exists live_reports (
        post_id bigint not null references live_posts(id) on delete cascade,
        reporter_id uuid not null,
        reason text,
        created_at timestamptz not null default now(),
        primary key (post_id, reporter_id)
      );
      alter table live_reports add column if not exists resolved_at timestamptz;
      create table if not exists live_notifications (
        id bigserial primary key,
        user_id uuid not null,
        kind text not null,
        post_id bigint not null references live_posts(id) on delete cascade,
        open_id bigint not null,
        reply_id bigint references live_posts(id) on delete cascade,
        actor_id uuid not null,
        pushed boolean not null default false,
        read_at timestamptz,
        created_at timestamptz not null default now()
      );
      create index if not exists live_notif_user_idx on live_notifications (user_id, id desc);
      create unique index if not exists live_notif_like_uniq on live_notifications (post_id, actor_id) where kind = 'like';
      create table if not exists live_settings (
        user_id uuid primary key,
        notifications boolean not null default true
      );
      alter table live_posts add column if not exists image_url text;
      alter table live_posts add column if not exists image_kind text;
      alter table live_posts add column if not exists edited_at timestamptz;
      alter table live_posts add column if not exists original_body text;
      alter table live_posts add column if not exists original_image text;
      create table if not exists live_translations (
        post_id bigint not null references live_posts(id) on delete cascade,
        lang text not null,
        text text not null,
        created_at timestamptz not null default now(),
        primary key (post_id, lang)
      );
      alter table live_translations enable row level security;
      alter table live_notifications enable row level security;
      alter table live_settings enable row level security;
      alter table live_posts enable row level security;
      alter table live_likes enable row level security;
      alter table live_reports enable row level security;
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const emailList = (v) => String(v || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const isAllowed = (email) => process.env.LIVE_OPEN === "true" || emailList(process.env.LIVE_TESTERS).includes(String(email || "").toLowerCase());
const isAdmin = (email) => emailList(process.env.LIVE_ADMINS || "knasiovas@gmail.com").includes(String(email || "").toLowerCase());

function fail(res, status, error, code, extra) {
  return res.status(status).json({ error, ...(code ? { code } : {}), ...(extra || {}) });
}

const cleanName = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, 200) : "");
const cleanPoster = (p) => (typeof p === "string" && /^\/[A-Za-z0-9._-]{3,80}$/.test(p) ? p : null);
const POST_ID_RE = /^\d{1,15}$/;

async function authors(ids) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Map();
  const { rows } = await getPool().query(
    `select u.id, u.raw_user_meta_data->>'display_name' as display_name, u.raw_user_meta_data->>'avatar_url' as avatar_url, up.username
       from auth.users u left join user_profiles up on up.user_id = u.id
      where u.id = any($1::uuid[])`,
    [uniq]
  );
  return new Map(rows.map((r) => [r.id, {
    id: r.id,
    name: r.display_name || r.username || "Someone",
    username: r.username || null,
    avatarUrl: r.avatar_url || null,
  }]));
}

const POST_COLS = `p.id, p.user_id, p.parent_id, p.body, p.spoiler, p.title_kind, p.title_tmdb_id, p.title_name, p.title_poster,
  p.is_pinned, p.created_at, p.image_url, p.image_kind, p.edited_at, p.language, p.original_body, p.original_image,
  (select count(*) from live_likes l where l.post_id = p.id)::int as likes,
  exists(select 1 from live_likes l where l.post_id = p.id and l.user_id = $1) as liked,
  (select count(*) from live_posts r where r.parent_id = p.id and not r.hidden)::int as replies,
  (select count(*) from live_reports rp where rp.post_id = p.id and rp.resolved_at is null)::int as reports`;
const NOT_BLOCKED = `not exists (select 1 from user_blocks b where (b.blocker_id = $1 and b.blocked_id = p.user_id) or (b.blocker_id = p.user_id and b.blocked_id = $1))`;

async function shape(rows, viewerId, admin) {
  const who = await authors(rows.map((r) => r.user_id));
  return rows.map((r) => ({
    id: String(r.id),
    parentId: r.parent_id ? String(r.parent_id) : null,
    body: r.body,
    spoiler: r.spoiler,
    title: r.title_tmdb_id ? { kind: r.title_kind, tmdbId: r.title_tmdb_id, name: r.title_name, posterPath: r.title_poster } : null,
    pinned: r.is_pinned,
    createdAt: r.created_at,
    image: r.image_url ? { url: r.image_url, kind: r.image_kind || "image" } : null,
    editedAt: r.edited_at || null,
    language: r.language && r.language !== "unknown" ? r.language : null,
    editableUntil: r.user_id === viewerId ? new Date(new Date(r.created_at).getTime() + EDIT_WINDOW_MIN * 60000).toISOString() : null,
    author: who.get(r.user_id) || { id: r.user_id, name: "Someone", username: null, avatarUrl: null },
    likes: r.likes,
    liked: r.liked,
    replies: r.replies,
    mine: r.user_id === viewerId,
    ...(admin ? { reports: r.reports, ...(r.edited_at ? { original: { body: r.original_body, image: r.original_image } } : {}) } : {}),
  }));
}

async function postsLeftToday(userId) {
  const { rows } = await getPool().query(
    "select count(*)::int as n from live_posts where user_id = $1 and parent_id is null and created_at > now() - interval '1 day'", [userId]);
  return Math.max(0, POST_DAY - rows[0].n);
}

const snippet = (s, n = 70) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// Push and in-app notifications must never break the action that caused them, so callers use these fire-and-forget.
async function pushTo(push, supabase, userId, payload) {
  if (!push || !supabase) return;
  await push(supabase, userId, payload);
}

async function adminIds() {
  const { rows } = await getPool().query("select id from auth.users where lower(email) = any($1::text[])", [emailList(process.env.LIVE_ADMINS || "knasiovas@gmail.com")]);
  return rows.map((r) => r.id);
}

// One row per event. A like or reply on someone's post: skipped for yourself, when they switched Live notifications off
// and between people who blocked each other. Replies always push; likes push at most once per post per 10 minutes.
async function notifyPostOwner({ supabase, push }, { kind, actorId, postId, ownerId, openId, replyId }) {
  if (!ownerId || ownerId === actorId) return;
  const pool = getPool();
  const off = await pool.query("select 1 from live_settings where user_id = $1 and not notifications", [ownerId]);
  if (off.rows.length) return;
  const blocked = await pool.query("select 1 from user_blocks where (blocker_id = $1 and blocked_id = $2) or (blocker_id = $2 and blocked_id = $1) limit 1", [ownerId, actorId]);
  if (blocked.rows.length) return;
  const ins = await pool.query(
    `insert into live_notifications (user_id, kind, post_id, open_id, reply_id, actor_id) values ($1,$2,$3,$4,$5,$6)
     on conflict do nothing returning id`, [ownerId, kind, postId, openId, replyId || null, actorId]);
  if (!ins.rows.length) return;
  let send = true;
  if (kind === "like") {
    const recent = await pool.query(
      "select 1 from live_notifications where user_id = $1 and kind = 'like' and post_id = $2 and pushed and created_at > now() - make_interval(mins => $3) limit 1",
      [ownerId, postId, LIKE_PUSH_GAP_MIN]);
    send = !recent.rows.length;
  }
  if (!send) return;
  const who = (await authors([actorId])).get(actorId);
  const target = (await pool.query("select body, parent_id, image_url from live_posts where id = $1", [postId])).rows[0];
  if (!target) return;
  const T = PUSH_T[await langOfUser(ownerId).catch(() => "en")] || PUSH_T.en;
  const name = who?.name || T[0];
  let title;
  if (kind === "reply") title = T[1](name);
  else {
    const n = (await pool.query("select count(*)::int as n from live_notifications where user_id = $1 and kind = 'like' and post_id = $2 and read_at is null", [ownerId, postId])).rows[0].n;
    const isReply = !!target.parent_id;
    title = n > 1 ? T[isReply ? 5 : 4](n) : T[isReply ? 3 : 2](name);
  }
  await pool.query("update live_notifications set pushed = true where id = $1", [ins.rows[0].id]);
  await pushTo(push, supabase, ownerId, { title, body: `“${bodyOrPhoto(target.body, target.image_url)}”`, data: { type: "live_post", postId: String(openId) } });
}

// Text check shared by new posts and edits. A post with an image may have no text. Returns { text, language } or null
// (the error was already sent).
async function moderateBody(res, text, image) {
  if (!text && image) return { text: "", language: null };
  const mod = await moderateLive(text);
  if (mod.ok) return mod;
  if (mod.code === "unavailable") fail(res, 503, "Couldn't post right now. Check your internet connection and try again.", "unavailable");
  else if (mod.code === "blocked") fail(res, 422, "Not published.", "blocked", { category: mod.category });
  else fail(res, 400, mod.reason || "That post can't be published.", "invalid");
  return null;
}
const bodyOrPhoto = (body, img) => (String(body || "").trim() ? snippet(body) : img ? "📷" : "");

const REASON_LABEL = { spam: "Spam", harassment: "Insult or harassment", hateful: "Hateful or sexual content", spoiler: "Unmarked spoiler", other: "Other" };
async function notifyAdmins({ supabase, push }, title, body) {
  for (const id of await adminIds()) await pushTo(push, supabase, id, { title, body, data: { type: "live_reports" } });
}

// The same list feeds the screen and the unread count: likes on one post become one line, every reply is its own line.
const NOTIF_GROUPS = `
  select n.kind, n.open_id, n.post_id,
         case when n.kind = 'reply' then n.id else 0 end as one,
         max(n.id) as last_id, max(n.created_at) as created_at, count(*)::int as cnt,
         bool_or(n.read_at is null) as unread,
         (array_agg(n.actor_id order by n.id desc))[1:2] as actors,
         (array_agg(n.reply_id order by n.id desc))[1] as reply_id
    from live_notifications n
    join live_posts p on p.id = n.post_id and not p.hidden
   where n.user_id = $1
     and not exists (select 1 from user_blocks b where (b.blocker_id = $1 and b.blocked_id = n.actor_id) or (b.blocker_id = n.actor_id and b.blocked_id = $1))
   group by n.kind, n.open_id, n.post_id, case when n.kind = 'reply' then n.id else 0 end`;

function mountLive(app, { requireAuth, asyncHandler, supabase, sendPushToUser }) {
  const ctx = { supabase, push: sendPushToUser };
  const adminOnly = (req, res, next) => (isAdmin(req.userEmail) ? next() : fail(res, 403, "Not allowed."));
  const gate = [requireAuth, (req, res, next) => {
    if (!isAllowed(req.userEmail)) return fail(res, 403, "Not available yet.", "live_closed");
    next();
  }, asyncHandler(async (req, res, next) => { await ensureTables(); next(); })];

  app.get("/live/access", requireAuth, (req, res) => {
    const allowed = isAllowed(req.userEmail);
    res.json({ allowed, isAdmin: allowed && isAdmin(req.userEmail) });
  });

  app.get("/live/me", gate, asyncHandler(async (req, res) => {
    res.json({
      noticeVersion: NOTICE_VERSION,
      noticeAccepted: await store.hasNoticeAck(req.userId, NOTICE_VERSION),
      postsLeftToday: await postsLeftToday(req.userId),
      maxLength: MAX_LEN,
      notificationsOn: !(await getPool().query("select 1 from live_settings where user_id = $1 and not notifications", [req.userId])).rows.length,
    });
  }));

  app.put("/live/me/settings", gate, asyncHandler(async (req, res) => {
    if (typeof req.body?.notifications !== "boolean") return fail(res, 400, "notifications must be true or false.");
    await getPool().query(
      "insert into live_settings (user_id, notifications) values ($1,$2) on conflict (user_id) do update set notifications = excluded.notifications",
      [req.userId, req.body.notifications]);
    res.json({ notificationsOn: req.body.notifications });
  }));

  app.put("/live/me/notice", gate, asyncHandler(async (req, res) => {
    if (req.body?.version !== NOTICE_VERSION) return fail(res, 409, "The rules have changed. Please read them again.", "notice_outdated");
    if (req.body?.ageConfirmed !== true) return fail(res, 400, "Age confirmation is required.", "age_required");
    await store.recordNoticeAck(req.userId, NOTICE_VERSION);
    res.json({ noticeAccepted: true });
  }));

  app.get("/live/feed", gate, asyncHandler(async (req, res) => {
    const admin = isAdmin(req.userEmail);
    const filter = req.query.filter === "following" ? "following" : "everyone";
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || PAGE, 1), 50);
    const before = POST_ID_RE.test(String(req.query.before || "")) ? String(req.query.before) : null;
    const args = [req.userId, limit];
    let where = `p.parent_id is null and not p.hidden and not p.is_pinned and ${NOT_BLOCKED}`;
    if (before) { args.push(before); where += ` and p.id < $${args.length}`; }
    if (filter === "following") where += " and (p.user_id = $1 or exists(select 1 from follows f where f.follower_id = $1 and f.followed_id = p.user_id))";
    const { rows } = await getPool().query(`select ${POST_COLS} from live_posts p where ${where} order by p.id desc limit $2`, args);
    const out = { posts: await shape(rows, req.userId, admin), hasMore: rows.length === limit };
    if (!before && filter === "everyone") {
      const pin = await getPool().query(
        `select ${POST_COLS} from live_posts p where p.is_pinned and not p.hidden and ${NOT_BLOCKED} order by p.id desc limit 1`, [req.userId]);
      out.pinned = (await shape(pin.rows, req.userId, admin))[0] || null;
    }
    res.json(out);
  }));

  app.get("/live/posts/:id", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    const admin = isAdmin(req.userEmail);
    const one = await getPool().query(
      `select ${POST_COLS} from live_posts p where p.id = $2 and p.parent_id is null and not p.hidden and ${NOT_BLOCKED}`, [req.userId, req.params.id]);
    if (!one.rows.length) return fail(res, 404, "Post not found");
    const reps = await getPool().query(
      `select ${POST_COLS} from live_posts p where p.parent_id = $2 and not p.hidden and ${NOT_BLOCKED} order by p.id asc limit ${MAX_REPLIES}`,
      [req.userId, req.params.id]);
    res.json({ post: (await shape(one.rows, req.userId, admin))[0], replies: await shape(reps.rows, req.userId, admin) });
  }));

  app.post("/live/posts", gate, asyncHandler(async (req, res) => {
    if (!(await store.hasNoticeAck(req.userId, NOTICE_VERSION))) return fail(res, 403, "Please read the rules and confirm your age before posting.", "notice_required");
    const pool = getPool();
    const isReply = req.body?.parentId != null;
    let parentId = null;
    if (isReply) {
      if (!POST_ID_RE.test(String(req.body.parentId))) return fail(res, 404, "Post not found");
      const parent = await pool.query(
        `select p.id from live_posts p where p.id = $2 and p.parent_id is null and not p.hidden and ${NOT_BLOCKED}`, [req.userId, req.body.parentId]);
      if (!parent.rows.length) return fail(res, 404, "Post not found");
      parentId = parent.rows[0].id;
    }

    // Limits are counted in the database so they survive restarts. A person who hits one is told how long to wait.
    if (!isAdmin(req.userEmail)) {
      const [maxB, burstMin, maxD] = isReply ? [REPLY_BURST, REPLY_BURST_MIN, REPLY_DAY] : [POST_BURST, POST_BURST_MIN, POST_DAY];
      const counts = await pool.query(
        `select count(*) filter (where created_at > now() - make_interval(mins => $3))::int as b,
                count(*)::int as d,
                min(created_at) filter (where created_at > now() - make_interval(mins => $3)) as oldest_b,
                min(created_at) as oldest_d
           from live_posts where user_id = $1 and created_at > now() - interval '1 day' and (parent_id is not null) = $2`,
        [req.userId, isReply, burstMin]
      );
      const c = counts.rows[0];
      const hitBurst = c.b >= maxB, hitDay = c.d >= maxD;
      if (hitBurst || hitDay) {
        const waits = [];
        if (hitBurst) waits.push(new Date(c.oldest_b).getTime() + burstMin * 60000 - Date.now());
        if (hitDay) waits.push(new Date(c.oldest_d).getTime() + 24 * 3600000 - Date.now());
        const retryAfterMinutes = Math.max(1, Math.ceil(Math.max(...waits) / 60000));
        return fail(res, 429, "You're posting a lot. Try again a bit later.", "slow_down", { retryAfterMinutes, postsLeftToday: await postsLeftToday(req.userId) });
      }
    }

    const text = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    const image = pickImage(req.userId, req.body);
    if (image?.bad) return fail(res, 400, "That image can't be posted.", "bad_image");
    if (text) {
      const dup = await pool.query("select 1 from live_posts where user_id = $1 and body = $2 and created_at > now() - interval '10 minutes' limit 1", [req.userId, text]);
      if (dup.rows.length) return fail(res, 409, "You already posted that.", "duplicate");
    }

    const mod = await moderateBody(res, text, image);
    if (!mod) return;
    if (!(await checkPicture(res, image))) return;

    let title = null;
    const t = req.body?.title;
    if (!isReply && t && (t.kind === "tv" || t.kind === "movie") && Number.isInteger(t.tmdbId) && t.tmdbId > 0 && cleanName(t.name)) {
      title = { kind: t.kind, tmdbId: t.tmdbId, name: cleanName(t.name), posterPath: cleanPoster(t.posterPath) };
    }
    const pinned = !isReply && req.body?.pinned === true && isAdmin(req.userEmail);
    if (pinned) await pool.query("update live_posts set is_pinned = false where is_pinned");
    const ins = await pool.query(
      `insert into live_posts (user_id, parent_id, body, spoiler, title_kind, title_tmdb_id, title_name, title_poster, is_pinned, language, image_url, image_kind)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
      [req.userId, parentId, mod.text, !isReply && req.body?.spoiler === true, title?.kind || null, title?.tmdbId || null, title?.name || null,
        title?.posterPath || null, pinned, mod.language, image?.url || null, image?.kind || null]);
    if (isReply) {
      const owner = (await pool.query("select user_id from live_posts where id = $1", [parentId])).rows[0]?.user_id;
      notifyPostOwner(ctx, { kind: "reply", actorId: req.userId, postId: parentId, ownerId: owner, openId: parentId, replyId: ins.rows[0].id })
        .catch((e) => console.error("Live reply notification failed:", e.message));
    }
    const row = await pool.query(`select ${POST_COLS} from live_posts p where p.id = $2`, [req.userId, ins.rows[0].id]);
    res.status(201).json({ post: (await shape(row.rows, req.userId, isAdmin(req.userEmail)))[0], postsLeftToday: await postsLeftToday(req.userId) });
  }));

  app.delete("/live/posts/:id", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    const r = isAdmin(req.userEmail)
      ? await getPool().query("delete from live_posts where id = $1 returning id", [req.params.id])
      : await getPool().query("delete from live_posts where id = $1 and user_id = $2 returning id", [req.params.id, req.userId]);
    if (!r.rows.length) return fail(res, 404, "Post not found");
    res.json({ ok: true });
  }));

  // Edit: the author only, within EDIT_WINDOW_MIN of posting. Text and image are checked again. The first version is
  // kept (original_body / original_image) so admins see what was reported. Cached translations are dropped.
  app.patch("/live/posts/:id", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    const pool = getPool();
    const cur = (await pool.query(
      "select id, parent_id, body, image_url, created_at from live_posts where id = $1 and user_id = $2 and not hidden", [req.params.id, req.userId])).rows[0];
    if (!cur) return fail(res, 404, "Post not found");
    if (Date.now() - new Date(cur.created_at).getTime() > EDIT_WINDOW_MIN * 60000) return fail(res, 403, "This can't be edited anymore.", "edit_closed");
    const isReply = cur.parent_id != null;
    const text = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    const image = pickImage(req.userId, req.body);
    if (image?.bad) return fail(res, 400, "That image can't be posted.", "bad_image");
    const mod = await moderateBody(res, text, image);
    if (!mod) return;
    if (image && image.url !== cur.image_url && !(await checkPicture(res, image))) return;
    let title = null;
    const t = req.body?.title;
    if (!isReply && t && (t.kind === "tv" || t.kind === "movie") && Number.isInteger(t.tmdbId) && t.tmdbId > 0 && cleanName(t.name)) {
      title = { kind: t.kind, tmdbId: t.tmdbId, name: cleanName(t.name), posterPath: cleanPoster(t.posterPath) };
    }
    const changed = mod.text !== cur.body || (image?.url || null) !== (cur.image_url || null);
    await pool.query(
      `update live_posts set body = $2, image_url = $3, image_kind = $4, language = $5, spoiler = $6,
              title_kind = $7, title_tmdb_id = $8, title_name = $9, title_poster = $10,
              original_body = case when $11 then coalesce(original_body, body) else original_body end,
              original_image = case when $11 and edited_at is null then image_url else original_image end,
              edited_at = case when $11 then now() else edited_at end
        where id = $1`,
      [cur.id, mod.text, image?.url || null, image?.kind || null, mod.language, !isReply && req.body?.spoiler === true,
        title?.kind || null, title?.tmdbId || null, title?.name || null, title?.posterPath || null, changed]);
    if (changed) await pool.query("delete from live_translations where post_id = $1", [cur.id]);
    const row = await pool.query(`select ${POST_COLS} from live_posts p where p.id = $2`, [req.userId, cur.id]);
    res.json({ post: (await shape(row.rows, req.userId, isAdmin(req.userEmail)))[0] });
  }));

  // Translate a post or reply into the reader's app language. Remembered per post + language.
  app.post("/live/posts/:id/translate", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    const { translateText, LANGS } = require("./commentTranslate");
    const lang = String(req.body?.lang || "").toLowerCase().slice(0, 2);
    if (!LANGS[lang]) return fail(res, 400, "Unsupported language");
    const pool = getPool();
    const p = (await pool.query(`select p.id, p.body, p.language from live_posts p where p.id = $2 and not p.hidden and ${NOT_BLOCKED}`, [req.userId, req.params.id])).rows[0];
    if (!p || !String(p.body || "").trim()) return fail(res, 404, "Post not found");
    const hit = (await pool.query("select text from live_translations where post_id = $1 and lang = $2", [p.id, lang])).rows[0];
    if (hit) return res.json({ text: hit.text, source: p.language || null });
    if (translateLimited(req.userId)) return fail(res, 429, "Too many translations, try again in a minute", "slow_down");
    let r;
    try { r = await translateText(p.body, lang); } catch (e) {
      console.error("Live translate failed:", e.message);
      return fail(res, e.status || 503, "Translation isn't available right now.", "unavailable");
    }
    const out = r.same ? p.body : r.translation;
    await pool.query("insert into live_translations (post_id, lang, text) values ($1,$2,$3) on conflict (post_id, lang) do update set text = excluded.text", [p.id, lang, out]);
    res.json({ text: out, source: r.source || p.language || null });
  }));

  app.put("/live/posts/:id/like", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    const ok = await getPool().query(`select p.user_id, p.parent_id from live_posts p where p.id = $2 and not p.hidden and ${NOT_BLOCKED}`, [req.userId, req.params.id]);
    if (!ok.rows.length) return fail(res, 404, "Post not found");
    const liked = await getPool().query("insert into live_likes (post_id, user_id) values ($1,$2) on conflict do nothing returning post_id", [req.params.id, req.userId]);
    if (liked.rows.length) {
      notifyPostOwner(ctx, { kind: "like", actorId: req.userId, postId: req.params.id, ownerId: ok.rows[0].user_id, openId: ok.rows[0].parent_id || req.params.id })
        .catch((e) => console.error("Live like notification failed:", e.message));
    }
    res.json({ liked: true });
  }));
  app.delete("/live/posts/:id/like", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    await getPool().query("delete from live_likes where post_id = $1 and user_id = $2", [req.params.id, req.userId]);
    res.json({ liked: false });
  }));

  app.post("/live/posts/:id/report", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    const pool = getPool();
    const p = await pool.query("select user_id from live_posts where id = $1", [req.params.id]);
    if (!p.rows.length) return fail(res, 404, "Post not found");
    if (p.rows[0].user_id === req.userId) return fail(res, 400, "You can't report your own post.");
    const raw = typeof req.body?.reason === "string" ? req.body.reason.trim().toLowerCase() : "";
    const reason = REPORT_REASONS.includes(raw) ? raw : "other";
    const ins = await pool.query("insert into live_reports (post_id, reporter_id, reason) values ($1,$2,$3) on conflict do nothing returning post_id", [req.params.id, req.userId, reason]);
    if (!ins.rows.length) return res.json({ reported: true, already: true });
    const n = (await pool.query("select count(*)::int as n from live_reports where post_id = $1 and resolved_at is null", [req.params.id])).rows[0].n;
    const pr = (await pool.query("select body, image_url from live_posts where id = $1", [req.params.id])).rows[0];
    const line = `“${String(pr?.body || "").trim() ? snippet(pr.body, 60) : pr?.image_url ? "📷" : ""}” (${REASON_LABEL[reason]})`;
    if (n >= HIDE_AT_REPORTS) {
      const was = await pool.query("update live_posts set hidden = true where id = $1 and not hidden returning id", [req.params.id]);
      console.warn(`Live post ${req.params.id} hidden after ${n} reports`);
      if (was.rows.length) notifyAdmins(ctx, "Live post hidden (3 reports)", line).catch((e) => console.error("Admin push failed:", e.message));
    } else {
      console.warn(`Live post ${req.params.id} reported (${n})`);
      if (n === 1) notifyAdmins(ctx, "New Live report", line).catch((e) => console.error("Admin push failed:", e.message));
    }
    res.json({ reported: true });
  }));

  // ── Notifications ──
  app.get("/live/notifications", gate, asyncHandler(async (req, res) => {
    const pool = getPool();
    const { rows } = await pool.query(`${NOTIF_GROUPS} order by max(n.id) desc limit 50`, [req.userId]);
    const who = await authors(rows.flatMap((r) => r.actors));
    const bodies = new Map((await pool.query("select id, body, parent_id, image_url from live_posts where id = any($1::bigint[])", [rows.map((r) => r.post_id)])).rows.map((r) => [String(r.id), r]));
    const items = rows.map((r) => {
      const t = bodies.get(String(r.post_id));
      return {
        id: `${r.kind}-${r.post_id}-${r.one}`,
        kind: r.kind,
        targetIsReply: !!t?.parent_id,
        count: r.cnt,
        actors: r.actors.map((a) => who.get(a)?.name || "Someone"),
        actorAvatars: r.actors.map((a) => who.get(a)?.avatarUrl || null),
        openId: String(r.open_id),
        snippet: bodyOrPhoto(t?.body, t?.image_url),
        createdAt: r.created_at,
        unread: r.unread,
      };
    });
    res.json({ items, unread: items.filter((i) => i.unread).length });
  }));

  app.get("/live/notifications/unread", gate, asyncHandler(async (req, res) => {
    const pool = getPool();
    const n = (await pool.query(`select count(*)::int as n from (${NOTIF_GROUPS} having bool_or(n.read_at is null)) g`, [req.userId])).rows[0].n;
    const out = { unread: n };
    if (isAdmin(req.userEmail)) {
      out.adminOpen = (await pool.query(
        "select count(distinct r.post_id)::int as n from live_reports r where r.resolved_at is null")).rows[0].n;
    }
    res.json(out);
  }));

  app.post("/live/notifications/read", gate, asyncHandler(async (req, res) => {
    const openId = POST_ID_RE.test(String(req.body?.openId || "")) ? String(req.body.openId) : null;
    if (openId) await getPool().query("update live_notifications set read_at = now() where user_id = $1 and open_id = $2 and read_at is null", [req.userId, openId]);
    else await getPool().query("update live_notifications set read_at = now() where user_id = $1 and read_at is null", [req.userId]);
    res.json({ ok: true });
  }));

  // ── Admin: reported posts ──
  app.get("/live/admin/reports", gate, adminOnly, asyncHandler(async (req, res) => {
    const pool = getPool();
    const tab = ["open", "hidden", "done"].includes(req.query.tab) ? req.query.tab : "open";
    const unresolved = "exists (select 1 from live_reports r where r.post_id = p.id and r.resolved_at is null)";
    const where = tab === "open" ? `not p.hidden and ${unresolved}`
      : tab === "hidden" ? `p.hidden and ${unresolved}`
      : `not ${unresolved} and exists (select 1 from live_reports r where r.post_id = p.id)`;
    const ids = await pool.query(
      `select p.id from live_posts p where ${where}
        order by (select max(coalesce(r.resolved_at, r.created_at)) from live_reports r where r.post_id = p.id) desc limit 50`);
    if (!ids.rows.length) return res.json({ items: [] });
    const list = ids.rows.map((r) => r.id);
    const posts = await pool.query(`select ${POST_COLS} from live_posts p where p.id = any($2::bigint[])`, [req.userId, list]);
    const shaped = new Map((await shape(posts.rows, req.userId, true)).map((p) => [p.id, p]));
    const rs = await pool.query(
      `select post_id, reason, count(*)::int as n from live_reports where post_id = any($1::bigint[]) and (resolved_at is null) = $2 group by post_id, reason`,
      [list, tab !== "done"]);
    const reasons = new Map();
    for (const r of rs.rows) { const m = reasons.get(String(r.post_id)) || {}; m[r.reason || "other"] = r.n; reasons.set(String(r.post_id), m); }
    res.json({ items: list.map((id) => {
      const rsn = reasons.get(String(id)) || {};
      return { post: shaped.get(String(id)), reasons: rsn, reportCount: Object.values(rsn).reduce((a, b) => a + b, 0), hidden: tab === "hidden" };
    }).filter((i) => i.post) });
  }));

  app.post("/live/admin/posts/:id/keep", gate, adminOnly, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    await getPool().query("update live_reports set resolved_at = now() where post_id = $1 and resolved_at is null", [req.params.id]);
    await getPool().query("update live_posts set hidden = false where id = $1", [req.params.id]);
    res.json({ ok: true });
  }));

  // ── Someone's posts and replies (my own for "My posts", another person's for their profile) ──
  // A reply is listed only while the post it answers is visible to the viewer, so every row opens a thread that exists.
  app.get("/live/users/:id/posts", gate, asyncHandler(async (req, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return fail(res, 404, "Profile not found");
    const pool = getPool();
    const admin = isAdmin(req.userEmail);
    const target = req.params.id.toLowerCase();
    const kind = req.query.kind === "replies" ? "replies" : "posts";
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || PAGE, 1), 50);
    const before = POST_ID_RE.test(String(req.query.before || "")) ? String(req.query.before) : null;
    const parentOk = `exists (select 1 from live_posts q where q.id = p.parent_id and not q.hidden
      and not exists (select 1 from user_blocks b where (b.blocker_id = $1 and b.blocked_id = q.user_id) or (b.blocker_id = q.user_id and b.blocked_id = $1)))`;
    const base = `p.user_id = $2 and not p.hidden and ${NOT_BLOCKED} and (p.parent_id is null or ${parentOk})`;
    const args = [req.userId, target, limit];
    let where = `${base} and ${kind === "replies" ? "p.parent_id is not null" : "p.parent_id is null"}`;
    if (before) { args.push(before); where += ` and p.id < $${args.length}`; }
    const { rows } = await pool.query(
      `select ${POST_COLS}, (select q.body from live_posts q where q.id = p.parent_id) as parent_body,
              (select q.user_id from live_posts q where q.id = p.parent_id) as parent_user
         from live_posts p where ${where} order by p.id desc limit $3`, args);
    const posts = await shape(rows, req.userId, admin);
    if (kind === "replies") {
      const who = await authors(rows.map((r) => r.parent_user).filter(Boolean));
      posts.forEach((p, i) => {
        const a = who.get(rows[i].parent_user);
        p.replyTo = { id: String(rows[i].parent_id), name: a?.name || "Someone", username: a?.username || null, snippet: snippet(rows[i].parent_body, 80) };
      });
    }
    const out = { posts, hasMore: rows.length === limit };
    if (!before) {
      const c = (await pool.query(
        `select count(*) filter (where p.parent_id is null)::int as posts, count(*) filter (where p.parent_id is not null)::int as replies
           from live_posts p where ${base}`, [req.userId, target])).rows[0];
      out.counts = { posts: c.posts, replies: c.replies };
    }
    res.json(out);
  }));

  app.post("/live/users/:id/block", gate, asyncHandler(async (req, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return fail(res, 404, "Profile not found");
    res.json(await block(req.userId, req.params.id.toLowerCase()));
  }));
}

// Called when an account is deleted: everything the person wrote, liked or reported on Live goes with it.
async function deleteUserLiveData(userId) {
  await ensureTables();
  const pool = getPool();
  await pool.query("delete from live_posts where user_id = $1", [userId]); // replies and likes on them cascade
  await pool.query("delete from live_likes where user_id = $1", [userId]);
  await pool.query("delete from live_reports where reporter_id = $1", [userId]);
  await pool.query("delete from live_notifications where user_id = $1 or actor_id = $1", [userId]);
  await pool.query("delete from live_settings where user_id = $1", [userId]);
}

// "Export my data": what this account wrote and did in Live. Other people's posts are never included; a like or a report
// is exported as the post id and the time only.
async function exportUserLiveData(userId) {
  await ensureTables();
  const pool = getPool();
  const posts = await pool.query(
    `select id, parent_id, body, spoiler, title_kind, title_tmdb_id, title_name, hidden, language, created_at
       from live_posts where user_id = $1 order by id`,
    [userId]
  );
  const likes = await pool.query("select post_id, created_at from live_likes where user_id = $1 order by created_at", [userId]);
  const reports = await pool.query("select post_id, reason, created_at from live_reports where reporter_id = $1 order by created_at", [userId]);
  return {
    posts: posts.rows.map((r) => ({
      id: r.id,
      reply_to_post_id: r.parent_id,
      text: r.body,
      spoiler: r.spoiler,
      title_type: r.title_kind,
      title_tmdb_id: r.title_tmdb_id,
      title: r.title_name,
      hidden_by_reports: r.hidden,
      language: r.language,
      posted_at: r.created_at,
    })),
    likes_given: likes.rows.map((r) => ({ post_id: r.post_id, liked_at: r.created_at })),
    reports_made: reports.rows.map((r) => ({ post_id: r.post_id, reason: r.reason, reported_at: r.created_at })),
  };
}

module.exports = { mountLive, deleteUserLiveData, exportUserLiveData, isAllowed };
