// pushNotifications.js
// Sends "new episode is out" push notifications via Firebase Cloud
// Messaging. Only notifies about episodes that aired TODAY — this is
// deliberate: if we notified about the whole backlog of unwatched
// episodes every day, it would be a daily spam blast instead of a
// genuine "hey, something new is here" alert.

const admin = require("firebase-admin");
const { getShowDetails } = require("./tmdbMatcher");
const { getPool } = require("./db");

let initialized = false;


// A long list of ids inside one .in() makes the request URL too long (past roughly 16 KB the
// call fails with "fetch failed"), and the old code ignored that error, so a big enough batch
// quietly meant nobody got notified. Always go through these helpers for id lists.
async function selectInChunks(ids, buildQuery, size = 100) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) {
    const { data, error } = await buildQuery(ids.slice(i, i + size));
    if (error) throw error;
    if (data) out.push(...data);
  }
  return out;
}

function ensureInitialized() {
  if (initialized) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT is not set in environment");

  const serviceAccount = JSON.parse(raw);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  initialized = true;
}

// Explicit Android notification styling — set directly on every
// message instead of relying solely on the app's AndroidManifest
// default. This is what actually takes priority on the device; the
// manifest default is only a fallback for messages that omit this.
// "ic_stat_name" must match the drawable resource created via
// Android Studio's Image Asset tool (Notification Icons / Image type).

// FCM says "registration-token-not-registered" once the app is uninstalled (or its data cleared).
// Those tokens can never receive anything again, so drop them: it keeps the counts honest and
// stops every future send from trying them. Only that exact code is removed; any other failure
// (network, quota, bad payload) is left alone because the token may be fine.
async function pruneDeadTokens(supabase, tokens, result) {
  try {
    const dead = [];
    (result?.responses || []).forEach((r, i) => {
      if (!r.success && r.error?.code === "messaging/registration-token-not-registered" && tokens[i]) dead.push(tokens[i]);
    });
    if (dead.length) {
      for (let i = 0; i < dead.length; i += 20) {
        await supabase.from("push_tokens").delete().in("token", dead.slice(i, i + 20)); // FCM tokens are ~160 chars each
      }
      console.log(`Pruned ${dead.length} dead push token(s)`);
    }
    return dead.length;
  } catch (e) {
    console.error("Failed to prune dead push tokens:", e.message);
    return 0;
  }
}

const ANDROID_NOTIFICATION_STYLE = {
  notification: {
    icon: "ic_stat_name",
    color: "#E8A33D",
  },
};

/**
 * Finds every (user, episode) pair where:
 *   - the episode aired today
 *   - the user has the show as 'watching' or 'up_to_date'
 *   - the user hasn't already marked it watched
 * then sends one push notification per user (grouped, so someone
 * watching 3 shows that all dropped an episode today gets a single
 * combined notification, not three separate pings).
 */
async function sendDailyUpcomingNotifications(supabase) {
  ensureInitialized();

  const today = new Date().toISOString().slice(0, 10);

  const { data: rows, error } = await supabase
    .from("episodes")
    .select(`
      id, season_number, episode_number, air_date,
      shows!inner(id, title, poster_path,
        user_watchlist!inner(user_id, status)
      )
    `)
    .eq("air_date", today)
    .in("shows.user_watchlist.status", ["watching", "up_to_date"]);

  if (error) throw error;
  if (!rows || rows.length === 0) return { notifiedUsers: 0, episodesConsidered: 0 };

  // Filter out episodes the user already marked watched (import jobs
  // can occasionally pre-mark same-day episodes), then group by user.
  const episodeIds = rows.map((r) => r.id);
  const alreadyWatched = await selectInChunks(episodeIds, (g) =>
    supabase.from("watched_episodes").select("user_id, episode_id").in("episode_id", g));
  const watchedSet = new Set(alreadyWatched.map((w) => `${w.user_id}:${w.episode_id}`));

  const byUser = new Map(); // user_id -> Map(title -> poster_path)
  for (const row of rows) {
    for (const wl of row.shows.user_watchlist) {
      if (watchedSet.has(`${wl.user_id}:${row.id}`)) continue;
      if (!byUser.has(wl.user_id)) byUser.set(wl.user_id, new Map());
      byUser.get(wl.user_id).set(row.shows.title, row.shows.poster_path);
    }
  }

  if (byUser.size === 0) return { notifiedUsers: 0, episodesConsidered: rows.length };

  const userIds = Array.from(byUser.keys());
  const tokenRows = await selectInChunks(userIds, (g) =>
    supabase.from("push_tokens").select("user_id, token").in("user_id", g));

  const tokensByUser = new Map();
  for (const t of tokenRows) {
    if (!tokensByUser.has(t.user_id)) tokensByUser.set(t.user_id, []);
    tokensByUser.get(t.user_id).push(t.token);
  }

  let notifiedUsers = 0;
  for (const [userId, titleMap] of byUser.entries()) {
    const tokens = tokensByUser.get(userId);
    if (!tokens || tokens.length === 0) continue; // no device registered — nothing to send to

    const titles = Array.from(titleMap.keys());
    const body = titles.length === 1
      ? `A new episode of ${titles[0]} is out.`
      : `New episodes are out for ${titles.length} of your shows.`;
    // Only a single-show notification has one unambiguous poster to
    // show — with several shows there's no single sensible image.
    const posterPath = titles.length === 1 ? titleMap.get(titles[0]) : null;
    const image = posterPath ? `https://image.tmdb.org/t/p/w500${posterPath}` : undefined;

    try {
      const sent = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: { title: "New episode ready to watch", body, imageUrl: image },
        android: ANDROID_NOTIFICATION_STYLE,
      });
      await pruneDeadTokens(supabase, tokens, sent);
      notifiedUsers++;
    } catch (err) {
      console.error(`Push send failed for user ${userId}:`, err.message);
    }
  }

  return { notifiedUsers, episodesConsidered: rows.length };
}

/**
 * Finds shows marked "up_to_date" whose next season premieres within
 * 5 days (per TMDB's own next_episode_to_air field, since our own
 * `episodes` table only knows what we've already synced — it won't
 * know about a season TMDB announced after the person's last import).
 *
 * For each such show: flips every affected user's status from
 * up_to_date -> watching (so it shows up with a countdown in their
 * Watching list, and in Coming Up), caches the newly-known episode
 * into our own `episodes` table, and sends a push notification.
 *
 * The show returns to "up_to_date" automatically once the person
 * marks that episode watched — that part is already handled by the
 * existing finale-detection logic in the app itself, nothing new
 * needed here for the return trip.
 */
async function checkUpcomingPremieres(supabase) {
  ensureInitialized();

  const { data: upToDateRows, error } = await supabase
    .from("user_watchlist")
    .select("user_id, show_id, shows(id, tmdb_id, title, poster_path)")
    .eq("status", "up_to_date");
  if (error) throw error;
  if (!upToDateRows || upToDateRows.length === 0) return { showsChecked: 0, showsPromoted: 0, usersNotified: 0 };

  // Group by show so we only hit TMDB once per show, even if many
  // users have it marked up_to_date.
  const showsMap = new Map();
  for (const row of upToDateRows) {
    if (!row.shows) continue;
    if (!showsMap.has(row.shows.tmdb_id)) showsMap.set(row.shows.tmdb_id, { show: row.shows, userIds: [] });
    showsMap.get(row.shows.tmdb_id).userIds.push(row.user_id);
  }

  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  let showsPromoted = 0;
  let usersNotified = 0;

  for (const { show, userIds } of showsMap.values()) {
    let details;
    try {
      details = await getShowDetails(show.tmdb_id);
    } catch (err) {
      console.error(`TMDB lookup failed for show ${show.tmdb_id}:`, err.message);
      continue;
    }

    const nextEp = details.next_episode_to_air;
    if (!nextEp || !nextEp.air_date) continue;

    const airDate = new Date(nextEp.air_date + "T00:00:00");
    const daysUntil = Math.round((airDate.getTime() - today.getTime()) / MS_PER_DAY);
    if (daysUntil < 0 || daysUntil > 5) continue; // outside the 5-day window

    // Cache this newly-known episode so Coming Up / the Watching
    // countdown (which read from our own `episodes` table, not TMDB
    // live) can see it too.
    await supabase.from("episodes").upsert(
      {
        show_id: show.id,
        tmdb_episode_id: nextEp.id,
        season_number: nextEp.season_number,
        episode_number: nextEp.episode_number,
        air_date: nextEp.air_date,
        title: nextEp.name || null,
      },
      { onConflict: "show_id,season_number,episode_number" }
    );

    // Only flip users who are STILL up_to_date at this exact moment —
    // avoids clobbering a status they may have changed manually
    // in between the query above and this update.
    for (let i = 0; i < userIds.length; i += 100) {
      await supabase
        .from("user_watchlist")
        .update({ status: "watching", updated_at: new Date().toISOString() })
        .in("user_id", userIds.slice(i, i + 100))
        .eq("show_id", show.id)
        .eq("status", "up_to_date");
    }

    showsPromoted++;

    const tokenRows = await selectInChunks(userIds, (g) =>
      supabase.from("push_tokens").select("user_id, token").in("user_id", g));
    const tokensByUser = new Map();
    for (const t of tokenRows) {
      if (!tokensByUser.has(t.user_id)) tokensByUser.set(t.user_id, []);
      tokensByUser.get(t.user_id).push(t.token);
    }

    // Episode 1 = a genuine season premiere. Anything else is just the
    // next episode of a season that's already running (the show was
    // "up_to_date" only because the person caught up before the next
    // episode aired), so calling that a "new season" would be wrong.
    const isSeasonPremiere = nextEp.episode_number === 1;
    const when = daysUntil === 0 ? "today" : `in ${daysUntil} day${daysUntil === 1 ? "" : "s"}`;
    const body = isSeasonPremiere
      ? (daysUntil === 0 ? `${show.title} premieres today!` : `${show.title} premieres ${when}.`)
      : `A new episode of ${show.title} comes out ${when}.`;
    const title = isSeasonPremiere ? "New season coming up" : "New episode coming up";
    const image = show.poster_path ? `https://image.tmdb.org/t/p/w500${show.poster_path}` : undefined;

    for (const userId of userIds) {
      const tokens = tokensByUser.get(userId);
      if (!tokens || tokens.length === 0) continue;
      try {
        const sent = await admin.messaging().sendEachForMulticast({
          tokens,
          notification: { title, body, imageUrl: image },
          android: ANDROID_NOTIFICATION_STYLE,
        });
        await pruneDeadTokens(supabase, tokens, sent);
        usersNotified++;
      } catch (err) {
        console.error(`Premiere notification failed for user ${userId}:`, err.message);
      }
    }
  }

  return { showsChecked: showsMap.size, showsPromoted, usersNotified };
}

// Simple daily re-engagement nudge — sent to every registered device
// once a day (via the same cron trigger as everything else). Rotates
// through a few varied messages so it doesn't feel robotic. This is
// deliberately generic (not tied to any specific show), partly to
// keep people in the habit of opening the app, and partly because
// Google's Closed Testing review specifically checks for consistent
// daily engagement across the 14-day period — the single most common
// reason testing tracks get rejected is testers installing once and
// never opening the app again.
const ENGAGEMENT_MESSAGES = [
  { title: "What are you watching tonight?", body: "Check your Watching list and pick up where you left off." },
  { title: "Did you watch anything today?", body: "Mark it off in Scenera so your stats stay accurate." },
  { title: "Your shows are waiting", body: "See what's ready to watch in Scenera." },
];

// NEW USERS get a different, lighter touch than everyone else: an account
// created in the last NEW_USER_DAYS days gets a playful, title-only push
// (no body) instead of the regular reminder, and the day after sign-up
// has its own "Did you watch anything today?" nudge (sendDayTwoNudge).
// The goal of both is just to get them to open the app again. Old
// accounts keep the regular reminders above, unchanged.
const NEW_USER_DAYS = 10;
const DAY_TWO_TITLE = "Did you watch anything today?";
const PLAYFUL_TITLE = "The popcorn is getting cold \u{1F37F}";

// Sends one notification (title, optional body) to a list of tokens, in
// batches of 500 (the FCM per-call limit). Returns the usual counts.
async function sendToTokens(supabase, tokens, { title, body }) {
  let successCount = 0;
  let failureCount = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    try {
      const notification = body ? { title, body } : { title };
      const result = await admin.messaging().sendEachForMulticast({
        tokens: batch,
        notification,
        android: ANDROID_NOTIFICATION_STYLE,
      });
      successCount += result.successCount;
      failureCount += result.failureCount;
      await pruneDeadTokens(supabase, batch, result);
    } catch (err) {
      console.error("Nudge batch failed:", err.message);
      failureCount += batch.length;
    }
  }
  return { devicesTargeted: tokens.length, successCount, failureCount };
}

// dry: true only counts who WOULD get it and sends nothing, so a new job
// can be checked against real data before it is switched on.
async function sendDailyEngagementNudge(supabase, { dry = false } = {}) {
  ensureInitialized();

  // ONE reminder per absence: only people whose last app open was
  // between 2 and 3 days ago. This runs once a day, so each person falls
  // into that 24h window exactly once and gets a single nudge — not a
  // daily one for as long as they stay away. A token's updated_at
  // refreshes every time the app opens (see App.jsx's push registration
  // effect), so it's a reliable stand-in for "last opened the app".
  const INACTIVE_AFTER_DAYS = 2;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const cutoffNewest = new Date(Date.now() - INACTIVE_AFTER_DAYS * DAY_MS).toISOString();
  const cutoffOldest = new Date(Date.now() - (INACTIVE_AFTER_DAYS + 1) * DAY_MS).toISOString();
  const { rows } = await getPool().query(
    `select t.token, (u.created_at >= now() - ($3 || ' days')::interval) as is_new
       from push_tokens t
       left join auth.users u on u.id = t.user_id::uuid
      where t.updated_at < $1::timestamptz and t.updated_at >= $2::timestamptz`,
    [cutoffNewest, cutoffOldest, String(NEW_USER_DAYS)]
  );

  const newTokens = [...new Set(rows.filter((r) => r.is_new).map((r) => r.token))];
  const oldTokens = [...new Set(rows.filter((r) => !r.is_new).map((r) => r.token))];
  if (newTokens.length + oldTokens.length === 0) return { devicesTargeted: 0 };
  if (dry) return { dry: true, newUserDevices: newTokens.length, regularDevices: oldTokens.length };

  const message = ENGAGEMENT_MESSAGES[Math.floor(Math.random() * ENGAGEMENT_MESSAGES.length)];
  const regular = oldTokens.length ? await sendToTokens(supabase, oldTokens, message) : null;
  const playful = newTokens.length ? await sendToTokens(supabase, newTokens, { title: PLAYFUL_TITLE }) : null;
  return {
    devicesTargeted: oldTokens.length + newTokens.length,
    successCount: (regular?.successCount || 0) + (playful?.successCount || 0),
    failureCount: (regular?.failureCount || 0) + (playful?.failureCount || 0),
    regular,
    newUsers: playful,
  };
}

// The evening after sign-up: people who created their account 24-48 hours
// ago and have not opened the app in the last 24 hours get a title-only
// "Did you watch anything today?". Run once a day, each new account falls
// into that window exactly once.
async function sendDayTwoNudge(supabase, { dry = false } = {}) {
  ensureInitialized();
  const { rows } = await getPool().query(
    `select distinct t.token
       from push_tokens t
       join auth.users u on u.id = t.user_id::uuid
      where u.created_at >= now() - interval '48 hours'
        and u.created_at <  now() - interval '24 hours'
        and t.updated_at <  now() - interval '24 hours'`
  );
  const tokens = rows.map((r) => r.token);
  if (dry || tokens.length === 0) return { dry, devicesTargeted: tokens.length };
  return sendToTokens(supabase, tokens, { title: DAY_TWO_TITLE });
}

// One-off catch-up (manual, not scheduled): everyone who signed up in the
// last `days` days and has not opened the app in the last 24 hours gets
// the FIRST nudge of the sequence ("Did you watch anything today?",
// title-only), because these accounts predate the day-two nudge and never
// got it. message: "popcorn" sends the second, playful one instead.
// testUserId sends it to that one user only (to see how it looks on a real
// device), ignoring the other conditions.
async function sendNewUserCatchUp(supabase, { days = NEW_USER_DAYS, dry = false, testUserId = null, message = "first" } = {}) {
  ensureInitialized();
  const title = message === "popcorn" ? PLAYFUL_TITLE : DAY_TWO_TITLE;
  if (testUserId) {
    return sendPushToUser(supabase, testUserId, { title });
  }
  const { rows } = await getPool().query(
    `select distinct t.token
       from push_tokens t
       join auth.users u on u.id = t.user_id::uuid
      where u.created_at >= now() - ($1 || ' days')::interval
        and t.updated_at <  now() - interval '24 hours'`,
    [String(Number.isFinite(days) && days > 0 ? Math.floor(days) : NEW_USER_DAYS)]
  );
  const tokens = rows.map((r) => r.token);
  if (dry || tokens.length === 0) return { dry, devicesTargeted: tokens.length };
  return sendToTokens(supabase, tokens, { title });
}

/**
 * Sends a push notification to a single user's device(s) — distinct
 * from the broadcast/bulk-send functions above, which target many
 * users at once. Used for one-to-one events like "someone sent you a
 * friend request," where only one specific person needs to know.
 */
async function sendPushToUser(supabase, userId, { title, body, imageUrl, data, appOnly = false }) {
  ensureInitialized();

  // appOnly: phones only, not browsers (used for the developer's own alerts).
  let q = supabase.from("push_tokens").select("token").eq("user_id", userId);
  if (appOnly) q = q.or("platform.is.null,platform.neq.web");
  const { data: tokenRows } = await q;
  const tokens = [...new Set((tokenRows || []).map((t) => t.token))];
  if (tokens.length === 0) return { devicesTargeted: 0 };

  try {
    const result = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: { title, body, imageUrl },
      data, // FCM requires string values only — callers must pass plain strings
      android: ANDROID_NOTIFICATION_STYLE,
    });
    await pruneDeadTokens(supabase, tokens, result);
    return { devicesTargeted: tokens.length, successCount: result.successCount, failureCount: result.failureCount };
  } catch (err) {
    console.error(`Push send failed for user ${userId}:`, err.message);
    return { devicesTargeted: tokens.length, error: err.message };
  }
}

module.exports = { sendToTokens, sendDailyUpcomingNotifications, checkUpcomingPremieres, sendDailyEngagementNudge, sendDayTwoNudge, sendNewUserCatchUp, sendPushToUser, ensureInitialized, pruneDeadTokens };
