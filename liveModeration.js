// liveModeration.js
// Pre-publish check for posts and replies on the Live feed (public, visible to every Scenera user).
//
//   1. Local rules (length, control characters, repeated characters, more than one link).
//   2. A model classification with a fixed set of category codes, so the app can show a short, polite message
//      in the user's own language instead of a server sentence.
//   3. A second model (backup) is asked only when the first one fails (outage, rate limit, odd reply).
//
// A post is NEVER published unchecked: when both models fail, the result is { ok: false, code: "unavailable" }
// and the app asks the user to try again (the text is not stored).
//
// Returns:
//   { ok: true, text, language }
//   { ok: false, code: "blocked", category }   category is one of CATEGORIES
//   { ok: false, code: "invalid", reason }     local rule (reason is an English fallback, safe to show)
//   { ok: false, code: "unavailable" }         could not be checked right now

const MAX_LEN = 500;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const URL_RE = /(https?:\/\/|www\.)\S+/gi;

const CATEGORIES = ["hate", "harassment", "threat", "sexual", "personal_data", "spam", "promo", "piracy", "self_harm", "other"];

const MODELS = (process.env.LIVE_MODERATION_MODELS || "openai/gpt-oss-120b,openai/gpt-oss-20b")
  .split(",").map((s) => s.trim()).filter(Boolean);

const SYSTEM =
  "You moderate short posts about TV shows and movies for a public feed that includes teenagers and adults. " +
  "Decide if the post may be published. Reject it only if it contains one of these categories, and answer with that category code: " +
  '"hate" (hate speech or slurs aimed at people), ' +
  '"harassment" (harassment, insults aimed at a person, bullying; this includes telling someone to go away or insulting them directly, such as "fuck you", "fuck off", "go to hell", "shut up", "you idiot", in any language and even with typos or masked letters like "fuck of", "f*ck u"), ' +
  '"threat" (threats of violence or death, including jokes or exaggerations like "I will kill the writers"), ' +
  '"sexual" (explicit sexual content, or anything sexual involving minors), ' +
  '"personal_data" (phone numbers, home addresses, email addresses, identity documents), ' +
  '"spam" (advertising, scams, repeated junk, links to unrelated sites), ' +
  '"promo" (self-promotion or recruiting, even with no link: urging others to use, join, follow or switch to an app, website, service, account, channel or community, for example "come to Trakt", "join my Discord", "follow me", "check out my channel"), ' +
  '"piracy" (links or requests for illegal streaming, downloads, torrents or free full episodes), ' +
  '"self_harm" (the person says they want to die, disappear, hurt themselves, or describes suicide or self-harm), ' +
  '"other" (anything else clearly unacceptable for a public feed). ' +
  "ALLOWED: strong opinions, criticism of shows, actors and writers, casual swearing that is not aimed at a person (for example \"this finale was fucking terrible\"), spoilers, questions, asking for recommendations, " +
  'and merely naming another app or service in passing (for example "I used to track this on TV Time"). ' +
  "Links to official trailers or clips on YouTube (youtube.com, youtu.be) or to an official page of a show are ALLOWED. " +
  "Talk about a character who dies or about violence inside a story is ALLOWED. The post may be in any language. " +
  'Also detect the main language as a plain ISO 639-1 code (en, el, pt...), or "unknown" if it is only emoji, names or too short to tell. ' +
  'Reply with JSON only: {"allow": true|false, "category": "<one code above, or none>", "language": "xx"}.';

function localCheck(text) {
  if (typeof text !== "string") return { ok: false, code: "invalid", reason: "Write something first." };
  const t = text.trim();
  if (!t) return { ok: false, code: "invalid", reason: "Write something first." };
  if (t.length > MAX_LEN) return { ok: false, code: "invalid", reason: `Posts can be up to ${MAX_LEN} characters.` };
  if (CONTROL_RE.test(t)) return { ok: false, code: "invalid", reason: "That post contains characters we can't publish." };
  const urls = t.match(URL_RE) || [];
  if (urls.length > 1) return { ok: false, code: "invalid", reason: "Please keep it to one link at most." };
  if (/(.)\1{14,}/u.test(t)) return { ok: false, code: "blocked", category: "spam" };
  return { ok: true, text: t };
}

async function askModel(model, text) {
  const body = {
    model,
    messages: [{ role: "system", content: SYSTEM }, { role: "user", content: text }],
    temperature: 0,
    max_tokens: 3000, // these models spend part of the budget on reasoning before the JSON
    response_format: { type: "json_object" },
  };
  if (/gpt-oss/.test(model)) body.reasoning_effort = "low";
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Groq ${res.status}`);
  const data = await res.json();
  const parsed = JSON.parse(data.choices?.[0]?.message?.content || "{}");
  if (typeof parsed.allow !== "boolean") throw new Error("unexpected moderation reply");
  const lang = typeof parsed.language === "string" && /^[a-z]{2,3}$/i.test(parsed.language) && parsed.language.toLowerCase() !== "unknown"
    ? parsed.language.toLowerCase() : null;
  const category = CATEGORIES.includes(parsed.category) ? parsed.category : "other";
  return { allow: parsed.allow, category, language: lang };
}

async function moderateLive(text) {
  const local = localCheck(text);
  if (!local.ok) return local;
  if (!process.env.GROQ_API_KEY) {
    console.error("Live moderation: GROQ_API_KEY missing, holding the post");
    return { ok: false, code: "unavailable" };
  }
  for (const model of MODELS) {
    try {
      const r = await askModel(model, local.text);
      if (!r.allow) {
        console.warn(`Live post blocked by moderation (${model}): ${r.category}`);
        return { ok: false, code: "blocked", category: r.category };
      }
      return { ok: true, text: local.text, language: r.language };
    } catch (e) {
      console.error(`Live moderation model ${model} failed:`, e.message);
    }
  }
  return { ok: false, code: "unavailable" };
}

module.exports = { moderateLive, localCheck, CATEGORIES, MAX_LEN };
