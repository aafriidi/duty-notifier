/* duty.cmc notifier. Runs on GitHub Actions every ~5 minutes (works on the free Firebase Spark plan).
 * Sends: duty day start, reminder before shift, shift start, and queued admin alerts.
 * Needs the repo secret FIREBASE_ADMIN_KEY (a Firebase service-account JSON key). */

/* ===== EDIT THESE ===== */
const TZ = "Asia/Dhaka";                                           // time zone the roster is worked in
const SHIFT_START = {morning: "06:00", evening: "14:00", night: "22:00", reg: "09:00"};  // shift start times
const CODE_START = {};                                            // per-code override, e.g. {M2: "08:00", N2: "22:00"}
const DAY_START = "05:00";                                        // "duty day start" notification
const REMIND_BEFORE = 30;                                         // reminder, minutes before the shift starts
const LABEL = {SDM: "Service Desk Morning", SDE: "Service Desk Evening", SDN: "Service Desk Night"};   // friendlier names in notifications
const LATE_OK = 30;                                               // still send "duty starts now" if GitHub runs up to this many minutes late
/* ====================== */

function catOf(c) {
  const u = String(c).trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (/^(M\d*|SDM|MORNING)$/.test(u)) return "morning";
  if (/^(E\d*|SDE|EVENING)$/.test(u)) return "evening";
  if (/^(N\d*|SDN|NIGHT)$/.test(u)) return "night";
  if (/^(W_?OFF|G_?OFF|WO|OFF|WEEKLY_OFF)$/.test(u)) return "off";
  if (/^(LFA|L|LEAVE|CL|SL|AL)$/.test(u)) return "leave";
  if (/^(REG|R|REGULAR)$/.test(u)) return "reg";
  return "other";
}
const toMin = hhmm => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const fmt = hhmm => { let [h, m] = hhmm.split(":").map(Number); const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12; return `${h}:${String(m).padStart(2, "0")} ${ap}`; };

function nowInTz(date = new Date()) {
  const p = {};
  new Intl.DateTimeFormat("en-GB", {timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"})
    .formatToParts(date).forEach(x => { p[x.type] = x.value; });
  return {y: +p.year, mo: +p.month, d: +p.day, min: +p.hour * 60 + +p.minute};
}

/* Which notifications are due right now for a person with this shift code?
 * Each is due from its time until a cut-off, so a late GitHub run still delivers it (once; duplicates are blocked in main). */
function dueEvents(rawCode, nowMin) {
  const code = LABEL[String(rawCode).trim().toUpperCase()] || rawCode;
  const lookup = rawCode;
  const start = CODE_START[lookup] || SHIFT_START[catOf(lookup)];
  if (!start) return [];                                  // off, leave and unknown codes: nothing to send
  const s = toMin(start), a = toMin(DAY_START), r = s - REMIND_BEFORE;
  const evs = [
    {type: "day",    from: a, to: Math.min(s, a + 120), title: "Duty today",         body: `You're on ${code} duty today. It starts at ${fmt(start)}.`},
    {type: "remind", from: r, to: s,           title: "Duty starting soon", body: `Your ${code} duty starts at ${fmt(start)}.`},
    {type: "start",  from: s, to: s + LATE_OK, title: "Duty starts now",    body: `Your ${code} duty is starting.`}
  ];
  if (Math.abs(r - a) < 15) evs.splice(1, 1);              // reminder lands on the day-start time: send only one
  return evs.filter(e => e.from >= 0 && nowMin >= e.from && nowMin < e.to);
}

async function main() {
  const admin = require("firebase-admin");
  if (!process.env.FIREBASE_ADMIN_KEY) throw new Error("Missing FIREBASE_ADMIN_KEY secret");
  admin.initializeApp({credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_ADMIN_KEY))});
  const db = admin.firestore();
  const FV = admin.firestore.FieldValue;

  async function send(tokens, userRef, p) {
    const bad = [];
    for (let i = 0; i < tokens.length; i += 500) {
      const chunk = tokens.slice(i, i + 500);
      const res = await admin.messaging().sendEachForMulticast({
        tokens: chunk,
        notification: {title: p.title, body: p.body},
        data: {type: p.type || "alert"},
        android: {priority: "high"},
        webpush: {headers: {Urgency: "high"}, notification: {icon: "/icon-192.png", badge: "/icon-192.png"}, fcmOptions: {link: "/"}}
      });
      res.responses.forEach((r, j) => {
        const c = r.error && r.error.code;
        if (c === "messaging/registration-token-not-registered" || c === "messaging/invalid-registration-token") bad.push(chunk[j]);
      });
    }
    if (bad.length && userRef) await userRef.update({fcmTokens: FV.arrayRemove(...bad)}).catch(() => {});
    return tokens.length - bad.length;
  }

  const n = nowInTz();
  const id = `${n.y}-${String(n.mo).padStart(2, "0")}`;
  console.log(`Now ${id}-${n.d} ${Math.floor(n.min / 60)}:${String(n.min % 60).padStart(2, "0")} (${TZ})`);

  /* 1. duty notifications: one roster read; users are only read when someone is actually due */
  const rs = await db.doc("rosters/" + id).get();
  const data = rs.exists && rs.data().data;
  if (data) {
    const jobs = {};                                      // member -> due events
    for (const member of Object.keys(data)) {
      const code = data[member] && data[member][n.d];
      if (!code) continue;
      const evs = dueEvents(code, n.min);
      if (evs.length) jobs[member] = evs;
    }
    const members = Object.keys(jobs);
    let sentCount = 0;
    for (let i = 0; i < members.length; i += 30) {
      const us = await db.collection("users").where("member", "in", members.slice(i, i + 30)).get();
      for (const u of us.docs) {
        const tokens = (u.data().fcmTokens || []).filter(Boolean);
        if (!tokens.length) continue;
        for (const ev of jobs[u.data().member]) {
          try { await db.doc(`notifyLog/${id}_${n.d}_${u.id}_${ev.type}`).create({at: FV.serverTimestamp()}); }
          catch (e) { continue; }                         // already sent
          sentCount += await send(tokens, u.ref, ev);
          console.log(`Sent ${ev.type} to ${u.data().member}`);
        }
      }
    }
    console.log(`Duty notifications sent: ${sentCount}`);
  } else console.log("No roster for this month.");

  /* 2. admin alerts queued from the app */
  const al = await db.collection("alerts").where("sent", "==", false).limit(20).get();
  if (!al.empty) {
    const all = await db.collection("users").get();
    for (const a of al.docs) {
      const d = a.data();
      await a.ref.update({sent: true, sentAt: FV.serverTimestamp()});   // mark first so it can never go out twice
      let c = 0;
      for (const u of all.docs) {
        const tokens = (u.data().fcmTokens || []).filter(Boolean);
        if (tokens.length) c += await send(tokens, u.ref, {title: String(d.title || "").slice(0, 100), body: String(d.body || "").slice(0, 300), type: "alert"});
      }
      await a.ref.update({count: c});
      console.log(`Alert "${d.title}" sent to ${c} device(s)`);
    }
  }
}

module.exports = {dueEvents, nowInTz, catOf};
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
