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
//
// Limits: 10 posts a day and 3 an hour; replies 30 a day and 10 an hour. Every post and reply is checked by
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
  p.is_pinned, p.created_at,
  (select count(*) from live_likes l where l.post_id = p.id)::int as likes,
  exists(select 1 from live_likes l where l.post_id = p.id and l.user_id = $1) as liked,
  (select count(*) from live_posts r where r.parent_id = p.id and not r.hidden)::int as replies,
  (select count(*) from live_reports rp where rp.post_id = p.id)::int as reports`;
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
    author: who.get(r.user_id) || { id: r.user_id, name: "Someone", username: null, avatarUrl: null },
    likes: r.likes,
    liked: r.liked,
    replies: r.replies,
    mine: r.user_id === viewerId,
    ...(admin ? { reports: r.reports } : {}),
  }));
}

async function postsLeftToday(userId) {
  const { rows } = await getPool().query(
    "select count(*)::int as n from live_posts where user_id = $1 and parent_id is null and created_at > now() - interval '1 day'", [userId]);
  return Math.max(0, POST_DAY - rows[0].n);
}

function mountLive(app, { requireAuth, asyncHandler }) {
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
    });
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
    const dup = await pool.query("select 1 from live_posts where user_id = $1 and body = $2 and created_at > now() - interval '10 minutes' limit 1", [req.userId, text]);
    if (dup.rows.length) return fail(res, 409, "You already posted that.", "duplicate");

    const mod = await moderateLive(text);
    if (!mod.ok) {
      if (mod.code === "unavailable") return fail(res, 503, "Couldn't post right now. Check your internet connection and try again.", "unavailable");
      if (mod.code === "blocked") return fail(res, 422, "Not published.", "blocked", { category: mod.category });
      return fail(res, 400, mod.reason || "That post can't be published.", "invalid");
    }

    let title = null;
    const t = req.body?.title;
    if (!isReply && t && (t.kind === "tv" || t.kind === "movie") && Number.isInteger(t.tmdbId) && t.tmdbId > 0 && cleanName(t.name)) {
      title = { kind: t.kind, tmdbId: t.tmdbId, name: cleanName(t.name), posterPath: cleanPoster(t.posterPath) };
    }
    const pinned = !isReply && req.body?.pinned === true && isAdmin(req.userEmail);
    if (pinned) await pool.query("update live_posts set is_pinned = false where is_pinned");
    const ins = await pool.query(
      `insert into live_posts (user_id, parent_id, body, spoiler, title_kind, title_tmdb_id, title_name, title_poster, is_pinned, language)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
      [req.userId, parentId, mod.text, !isReply && req.body?.spoiler === true, title?.kind || null, title?.tmdbId || null, title?.name || null,
        title?.posterPath || null, pinned, mod.language]);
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

  app.put("/live/posts/:id/like", gate, asyncHandler(async (req, res) => {
    if (!POST_ID_RE.test(req.params.id)) return fail(res, 404, "Post not found");
    const ok = await getPool().query(`select 1 from live_posts p where p.id = $2 and not p.hidden and ${NOT_BLOCKED}`, [req.userId, req.params.id]);
    if (!ok.rows.length) return fail(res, 404, "Post not found");
    await getPool().query("insert into live_likes (post_id, user_id) values ($1,$2) on conflict do nothing", [req.params.id, req.userId]);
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
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 300) : null;
    await pool.query("insert into live_reports (post_id, reporter_id, reason) values ($1,$2,$3) on conflict do nothing", [req.params.id, req.userId, reason]);
    const n = (await pool.query("select count(*)::int as n from live_reports where post_id = $1", [req.params.id])).rows[0].n;
    if (n >= HIDE_AT_REPORTS) {
      await pool.query("update live_posts set hidden = true where id = $1", [req.params.id]);
      console.warn(`Live post ${req.params.id} hidden after ${n} reports`);
    } else {
      console.warn(`Live post ${req.params.id} reported (${n})`);
    }
    res.json({ reported: true });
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
