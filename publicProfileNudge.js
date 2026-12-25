// publicProfileNudge.js
// One-off, 26 Dec 2026 at 19:00 Athens (17:00 UTC): "Make your profile public" to people who use the app
// (an episode marked or a sign-in in the last 14 days, at least 10 episodes) and whose profile is still private.
// It goes as an in-app notification (type "public_profile_tip", red dot on Profile + toast on opening) and as a
// push to whoever has notifications on. Profiles are private by default and only the person can open theirs:
// this only tells them where the switch is. Each person is written to push_nudge_log (kind "public_profile_2026")
// before the send, so a restart never sends twice — and that list is what to compare against later to see who
// made their profile public afterwards. Right after deploy the developer gets a preview once.
const { getPool } = require("./db");
const { langOf } = require("./xmasGreeting");
const { ensureInitialized } = require("./pushNotifications");

const START = Date.parse("2026-12-26T17:00:00Z");
const END = Date.parse("2026-12-26T20:00:00Z");
const KIND = "public_profile_2026";
const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";
const TEST = /^(knasiovas(\+[^@]*)?@gmail\.com|kostasnas(\+[^@]*)?@gmail\.com|test@nextup\.app|brati\.arieta@gmail\.com|ariet\.blackeyed@gmail\.com)$/i;

// [title, body] — the menu names are the app's own labels in that language (Greek users see the app in English).
const T = {
  en: ["Show your friends what you watch 👀", "Make your profile public so people can follow you: Settings → Public profile. You'll need a @username first (Settings → Account)."],
  es: ["Enseña a tus amigos lo que ves 👀", "Haz público tu perfil para que te sigan: Ajustes → Perfil público. Antes necesitas un @usuario (Ajustes → Cuenta)."],
  pt: ["Mostre aos amigos o que você assiste 👀", "Deixe seu perfil público para que te sigam: Configurações → Perfil público. Antes você precisa de um @usuário (Configurações → Conta)."],
  it: ["Mostra agli amici cosa guardi 👀", "Rendi pubblico il tuo profilo così possono seguirti: Impostazioni → Profilo pubblico. Prima ti serve un @username (Impostazioni → Account)."],
  fr: ["Montrez à vos amis ce que vous regardez 👀", "Rendez votre profil public pour qu'on puisse vous suivre : Paramètres → Profil public. Il faut d'abord un @pseudo (Paramètres → Compte)."],
  de: ["Zeig deinen Freunden, was du schaust 👀", "Mach dein Profil öffentlich, damit man dir folgen kann: Einstellungen → Öffentliches Profil. Vorher brauchst du einen @Nutzernamen (Einstellungen → Konto)."],
  pl: ["Pokaż znajomym, co oglądasz 👀", "Ustaw profil jako publiczny, żeby inni mogli Cię obserwować: Ustawienia → Profil publiczny. Najpierw potrzebujesz @nazwy (Ustawienia → Account)."],
  tr: ["Arkadaşlarına ne izlediğini göster 👀", "Seni takip edebilmeleri için profilini herkese açık yap: Ayarlar → Herkese açık profil. Önce bir @kullanıcı adı gerekir (Ayarlar → Account)."],
  id: ["Tunjukkan ke teman apa yang kamu tonton 👀", "Jadikan profilmu publik agar orang bisa mengikutimu: Pengaturan → Profil publik. Kamu perlu @username dulu (Pengaturan → Account)."],
  ru: ["Покажите друзьям, что вы смотрите 👀", "Сделайте профиль публичным, чтобы на вас могли подписаться: Настройки → Публичный профиль. Сначала нужен @username (Настройки → Account)."],
  uk: ["Покажіть друзям, що ви дивитеся 👀", "Зробіть профіль публічним, щоб на вас могли підписатися: Налаштування → Публічний профіль. Спершу потрібен @username (Налаштування → Обліковий запис)."],
  ar: ["أرِ أصدقاءك ما تشاهده 👀", "اجعل ملفك الشخصي عامًا ليتمكن الآخرون من متابعتك: الإعدادات ← الملف الشخصي العام. تحتاج أولًا إلى @اسم مستخدم (الإعدادات ← Account)."],
  hi: ["दोस्तों को दिखाएँ आप क्या देखते हैं 👀", "अपनी प्रोफ़ाइल सार्वजनिक करें ताकि लोग आपको फ़ॉलो कर सकें: सेटिंग्स → सार्वजनिक प्रोफ़ाइल। पहले एक @username चाहिए (सेटिंग्स → Account)।"],
  el: ["Δείξε στους φίλους σου τι βλέπεις 👀", "Κάνε το προφίλ σου δημόσιο για να σε ακολουθούν: Settings → Public profile. Χρειάζεσαι πρώτα ένα @username (Settings → Account)."],
};

async function claim(userId, kind) {
  const { rowCount } = await getPool().query(
    `insert into push_nudge_log (user_id, kind) select $1::uuid, $2
      where not exists (select 1 from push_nudge_log where user_id = $1::uuid and kind = $2)`,
    [userId, kind]
  );
  return rowCount > 0;
}

async function sendOne(supabase, sendPushToUser, userId, lang) {
  const [title, body] = T[lang] || T.en;
  const { error } = await supabase.from("notifications").insert({ user_id: userId, type: "public_profile_tip", title, body, data: {} });
  if (error) console.error("Public profile tip notification failed:", error.message);
  await Promise.resolve(sendPushToUser(supabase, userId, { title, body })).catch(() => {});
}

let running = false;
async function runPublicProfileNudge(supabase, sendPushToUser) {
  if (running) return;
  running = true;
  try {
    ensureInitialized();
    const now = Date.now();
    if (now < START) {
      if (await claim(ADMIN, `${KIND}_preview`)) {
        await sendOne(supabase, sendPushToUser, ADMIN, "el");
        console.log("Public profile tip: preview sent to the developer");
      }
      return;
    }
    if (now > END) return;
    const { rows } = await getPool().query(
      `select u.id::text as user_id, u.email, u.raw_user_meta_data->>'language' as language,
              u.raw_user_meta_data->'acquisition'->>'locale' as locale
         from auth.users u
        where u.id <> $2::uuid
          and coalesce(u.raw_user_meta_data->>'public_profile', '') <> 'true'
          and (select count(*) from watched_episodes e where e.user_id::text = u.id::text) >= 10
          and greatest(u.last_sign_in_at, (select max(watched_at) from watched_episodes e where e.user_id::text = u.id::text)) > now() - interval '14 days'
          and not exists (select 1 from push_nudge_log l where l.user_id = u.id and l.kind = $1)`,
      [KIND, ADMIN]
    );
    const people = rows.filter((p) => !TEST.test(p.email || ""));
    let sent = 0;
    for (const p of people) {
      if (!(await claim(p.user_id, KIND))) continue;
      await sendOne(supabase, sendPushToUser, p.user_id, langOf(p.language, p.locale));
      sent++;
      await new Promise((res) => setTimeout(res, 60));
    }
    if (people.length) console.log(`Public profile tip: ${sent}/${people.length} people`);
  } catch (e) {
    console.error("Public profile tip failed:", e.message);
  } finally {
    running = false;
  }
}

function mountPublicProfileNudge(supabase, sendPushToUser) {
  if (Date.now() > END) return;
  setTimeout(() => runPublicProfileNudge(supabase, sendPushToUser), 40000);
  setInterval(() => runPublicProfileNudge(supabase, sendPushToUser), 60000).unref();
}

module.exports = { mountPublicProfileNudge, runPublicProfileNudge };
