/* Duty notifier: scheduled every 5 minutes by GitHub Actions.
 * Reliability fixes: per-token delivery tracking, retry transient failures,
 * remove dead tokens, and only mark alerts complete after delivery.
 */
const TZ = "Asia/Dhaka";
const SHIFT_START = {morning: "06:00", evening: "14:00", night: "22:00", reg: "09:00"};
const CODE_START = {};
const DAY_START = "05:00";
const REMIND_BEFORE = 30;
const LABEL = {SDM: "Service Desk Morning", SDE: "Service Desk Evening", SDN: "Service Desk Night"};
const LATE_OK = 30;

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
function dueEvents(rawCode, nowMin) {
  const code = LABEL[String(rawCode).trim().toUpperCase()] || rawCode;
  const start = CODE_START[rawCode] || SHIFT_START[catOf(rawCode)];
  if (!start) return [];
  const s = toMin(start), a = toMin(DAY_START), r = s - REMIND_BEFORE;
  const evs = [
    {type:"day", from:a, to:Math.min(s,a+120), title:"Duty today", body:`You're on ${code} duty today. It starts at ${fmt(start)}.`},
    {type:"remind", from:r, to:s, title:"Duty starting soon", body:`Your ${code} duty starts at ${fmt(start)}.`},
    {type:"start", from:s, to:s+LATE_OK, title:"Duty starts now", body:`Your ${code} duty is starting.`}
  ];
  if (Math.abs(r-a)<15) evs.splice(1,1);
  return evs.filter(e => e.from>=0 && nowMin>=e.from && nowMin<e.to);
}
const crypto = require("crypto");
const tokenId = t => crypto.createHash("sha256").update(t).digest("hex");
const chunks = (arr, size) => { const out=[]; for(let i=0;i<arr.length;i+=size) out.push(arr.slice(i,i+size)); return out; };

async function main() {
  const admin = require("firebase-admin");
  if (!process.env.FIREBASE_ADMIN_KEY) throw new Error("Missing FIREBASE_ADMIN_KEY secret");
  admin.initializeApp({credential:admin.credential.cert(JSON.parse(process.env.FIREBASE_ADMIN_KEY))});
  const db = admin.firestore(), FV = admin.firestore.FieldValue;

  // Sends only tokens not previously confirmed for this event. Successful token IDs
  // are persisted immediately; transient errors remain eligible for the next run.
  async function send(tokens, logRef, payload, userRef) {
    const existing = logRef ? await logRef.get() : null;
    const delivered = new Set(existing && existing.exists ? (existing.data().sentTokenIds || []) : []);
    const pending = tokens.filter(t => !delivered.has(tokenId(t)));
    let success = 0, failures = 0;
    const bad = [];
    for (const batch of chunks(pending, 500)) {
      const res = await admin.messaging().sendEachForMulticast({
        tokens:batch, notification:{title:payload.title, body:payload.body},
        data:{type:payload.type||"alert"},
        android:{priority:"high"},
        webpush:{headers:{Urgency:"high"}, notification:{icon:"/icon-192.png",badge:"/icon-192.png"}, fcmOptions:{link:"/"}}
      });
      const ids=[];
      res.responses.forEach((r,i)=>{
        if(r.success){ success++; ids.push(tokenId(batch[i])); }
        else {
          failures++;
          const c=r.error && r.error.code;
          console.error(`FCM token send failed (${c||"unknown"}): ${r.error && r.error.message || ""}`);
          if(c==="messaging/registration-token-not-registered" || c==="messaging/invalid-registration-token") bad.push(batch[i]);
        }
      });
      if(logRef && ids.length) await logRef.set({sentTokenIds:FV.arrayUnion(...ids), lastAttemptAt:FV.serverTimestamp()}, {merge:true});
    }
    if(bad.length && userRef) await userRef.update({fcmTokens:FV.arrayRemove(...bad)}).catch(e=>console.error("Token cleanup failed:",e.message));
    return {success, failures, pending:pending.length};
  }

  const n=nowInTz(), monthId=`${n.y}-${String(n.mo).padStart(2,"0")}`;
  console.log(`Now ${monthId}-${n.d} ${Math.floor(n.min/60)}:${String(n.min%60).padStart(2,"0")} (${TZ})`);

  // Duty alerts: check a token-specific event log so partial failures can retry.
  const rosterSnap=await db.doc("rosters/"+monthId).get();
  const roster=rosterSnap.exists && rosterSnap.data().data;
  if(roster){
    const jobs={};
    for(const member of Object.keys(roster)){
      const code=roster[member] && roster[member][n.d];
      const evs=code ? dueEvents(code,n.min) : [];
      if(evs.length) jobs[member]=evs;
    }
    const members=Object.keys(jobs);
    for(const group of chunks(members,30)){
      const us=await db.collection("users").where("member","in",group).get();
      for(const u of us.docs){
        const tokens=(u.data().fcmTokens||[]).filter(Boolean);
        if(!tokens.length){console.log(`No FCM token for ${u.data().member}`);continue;}
        for(const ev of jobs[u.data().member]){
          const logRef=db.doc(`notifyLog/${monthId}_${n.d}_${u.id}_${ev.type}`);
          const result=await send(tokens,logRef,ev,u.ref);
          const allDone=((await logRef.get()).data()?.sentTokenIds||[]).length >= tokens.length;
          if(allDone) await logRef.set({complete:true, completedAt:FV.serverTimestamp()}, {merge:true});
          console.log(`Duty ${ev.type} for ${u.data().member}: ${result.success} success, ${result.failures} failed, ${result.pending} attempted`);
        }
      }
    }
  } else console.log("No roster for this month.");

  // Queued alerts: honors optional `to` member list (swap requests are targeted).
  const alerts=await db.collection("alerts").where("sent","==",false).limit(20).get();
  for(const a of alerts.docs){
    const d=a.data(), targets=Array.isArray(d.to)&&d.to.length ? new Set(d.to) : null;
    const users=await db.collection("users").get();
    let remaining=false, totalSuccess=0, totalFailure=0;
    for(const u of users.docs){
      const ud=u.data();
      if(targets && !targets.has(ud.member)) continue;
      const tokens=(ud.fcmTokens||[]).filter(Boolean);
      if(!tokens.length) { console.log(`No FCM token for ${ud.member}; skipped`); continue; }
      const result=await send(tokens,a.ref,{title:String(d.title||"").slice(0,100),body:String(d.body||"").slice(0,300),type:"alert"},u.ref);
      totalSuccess+=result.success; totalFailure+=result.failures;
      if(result.failures) remaining=true;
    }
    // If no eligible users were found, leave it queued for diagnosis/retry.
    if(!remaining) await a.ref.update({sent:true,sentAt:FV.serverTimestamp(),count:totalSuccess,failures:totalFailure});
    else await a.ref.update({lastAttemptAt:FV.serverTimestamp(),count:totalSuccess,failures:totalFailure});
    console.log(`Alert "${d.title}" ${remaining?"still pending":"complete"}: ${totalSuccess} delivered, ${totalFailure} failed`);
  }
}
module.exports={dueEvents,nowInTz,catOf};
if(require.main===module) main().catch(e=>{console.error(e);process.exit(1);});
