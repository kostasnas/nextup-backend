// featureRequests.js
// A simple in-app "suggest a feature" board: any signed-in user can
// post an idea and upvote existing ones, ranked by vote count. Kostas
// moves a request's status (open -> planned -> shipped / declined)
// directly in Supabase's table editor — no separate admin UI needed.

// `isAdmin`: the developer account. It gets a canReply flag and sees every reply; everyone else sees the
// replies only under the request they wrote themselves (a reply is a private answer, not a public comment).
async function listFeatureRequests(supabase, userId, { isAdmin = false } = {}) {
  const { data: requests, error } = await supabase
    .from("feature_requests")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) throw error;

  const { data: votes, error: votesError } = await supabase
    .from("feature_request_votes")
    .select("feature_request_id, user_id");
  if (votesError) throw votesError;

  const repliesByRequest = {};
  if (userId) {
    const { data: replies, error: repliesError } = await supabase
      .from("feature_request_replies")
      .select("id, feature_request_id, body, created_at")
      .order("created_at", { ascending: true });
    // Not fatal: if the replies table is not there yet (migration not run), the board still loads without replies.
    if (repliesError) console.error("Failed to load feature request replies:", repliesError.message);
    for (const rp of (repliesError ? [] : replies) || []) {
      (repliesByRequest[rp.feature_request_id] ||= []).push({ id: rp.id, body: rp.body, createdAt: rp.created_at });
    }
  }

  const voteCounts = {};
  const myVotes = new Set();
  for (const v of votes || []) {
    voteCounts[v.feature_request_id] = (voteCounts[v.feature_request_id] || 0) + 1;
    if (v.user_id === userId) myVotes.add(v.feature_request_id);
  }

  const enriched = (requests || []).map((r) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    status: r.status,
    createdAt: r.created_at,
    isMine: r.user_id === userId,
    voteCount: voteCounts[r.id] || 0,
    votedByMe: myVotes.has(r.id),
    canReply: !!isAdmin,
    replies: userId && (isAdmin || r.user_id === userId) ? repliesByRequest[r.id] || [] : [],
  }));

  // Open/planned requests first (ranked by votes) — shipped/declined
  // sink to the bottom since they're no longer actionable, but stay
  // visible so people can see what's already been done.
  const ACTIVE_STATUSES = new Set(["open", "planned"]);
  enriched.sort((a, b) => {
    const aActive = ACTIVE_STATUSES.has(a.status) ? 0 : 1;
    const bActive = ACTIVE_STATUSES.has(b.status) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return b.voteCount - a.voteCount;
  });

  return enriched;
}

async function createFeatureRequest(supabase, userId, title, description) {
  const { data, error } = await supabase
    .from("feature_requests")
    .insert({ user_id: userId, title, description: description || null })
    .select()
    .single();
  if (error) throw error;

  // Auto-vote your own suggestion, same as every similar board (Canny,
  // etc.) — otherwise it'd sit at 0 votes right after posting it.
  const { error: voteError } = await supabase
    .from("feature_request_votes")
    .insert({ feature_request_id: data.id, user_id: userId });
  if (voteError) throw voteError;

  return {
    id: data.id,
    title: data.title,
    description: data.description,
    status: data.status,
    createdAt: data.created_at,
    isMine: true,
    voteCount: 1,
    votedByMe: true,
    canReply: false,
    replies: [],
  };
}

// The developer's answer to a request. Returns the reply and who wrote the request, so the caller can notify them.
async function addReply(supabase, authorId, requestId, body) {
  const { data: request, error: findError } = await supabase
    .from("feature_requests")
    .select("id, user_id, title")
    .eq("id", requestId)
    .maybeSingle();
  if (findError) throw findError;
  if (!request) return null;
  const { data, error } = await supabase
    .from("feature_request_replies")
    .insert({ feature_request_id: requestId, author_id: authorId, body })
    .select("id, body, created_at")
    .single();
  if (error) throw error;
  return {
    reply: { id: data.id, body: data.body, createdAt: data.created_at },
    requesterId: request.user_id,
    title: request.title,
  };
}

async function toggleVote(supabase, userId, requestId) {
  const { data: existing, error: findError } = await supabase
    .from("feature_request_votes")
    .select("user_id")
    .eq("feature_request_id", requestId)
    .eq("user_id", userId)
    .maybeSingle();
  if (findError) throw findError;

  if (existing) {
    const { error } = await supabase
      .from("feature_request_votes")
      .delete()
      .eq("feature_request_id", requestId)
      .eq("user_id", userId);
    if (error) throw error;
    return { voted: false };
  }

  const { error } = await supabase
    .from("feature_request_votes")
    .insert({ feature_request_id: requestId, user_id: userId });
  if (error) throw error;
  return { voted: true };
}

module.exports = { listFeatureRequests, createFeatureRequest, toggleVote, addReply };
