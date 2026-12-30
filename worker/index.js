// Serves /api/visits, /api/feedback, /api/subscribe, /api/unsubscribe, /feed.xml and /digest; sends the weekly digest on a cron; everything else is a static asset.
import { EmailMessage } from 'cloudflare:email';
const today=()=>new Date(Date.now()+5.5*3600e3).toISOString().slice(0,10);
const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{'content-type':'application/json','cache-control':'no-store'}});
async function ensure(db){await db.prepare('CREATE TABLE IF NOT EXISTS visits (day TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)').run();}
async function counts(db){const month=today().slice(0,7)+'-01';const r=await db.prepare('SELECT COALESCE(SUM(n),0) AS total, COALESCE(SUM(CASE WHEN day >= ?1 THEN n END),0) AS month FROM visits').bind(month).first();return{total:r.total,month:r.month};}
async function visits(request,env){
  if(!env.DB) return json({ok:false},503);
  const db=env.DB;
  try{
    if(request.method==='POST'){
      const add=()=>db.prepare('INSERT INTO visits (day, n) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1').bind(today()).run();
      try{await add();}catch(e){await ensure(db);await add();}
    }
    try{return json({ok:true,...(await counts(db))});}catch(e){await ensure(db);return json({ok:true,...(await counts(db))});}
  }catch(e){return json({ok:false},500);}
}

// ---- Feedback: saved to D1; emailed when the FEEDBACK_MAIL send_email binding exists ----
const FROM='feedback@csrplaybookindia.org', TO='debanjan.sarmah@gmail.com';
const clean=(v,n)=>String(v??'').replace(/\u0000/g,'').trim().slice(0,n);
const oneLine=v=>v.replace(/[\r\n]+/g,' ');
async function sha(t){const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(t));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('').slice(0,24);}
async function ensureFb(db){await db.prepare('CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, role TEXT, rating INTEGER, sections TEXT, liked TEXT, improve TEXT, wish TEXT, email TEXT, page TEXT, iph TEXT, mailed INTEGER DEFAULT 0)').run();}
async function feedback(request,env){
  if(request.method!=='POST') return json({ok:false},405);
  if(!env.DB) return json({ok:false,error:'Feedback is not set up yet.'},503);
  let b; try{b=await request.json();}catch(e){return json({ok:false,error:'Bad request'},400);}
  if(b.website) return json({ok:true}); // honeypot: bots fill the hidden field
  const f={role:oneLine(clean(b.role,60)),rating:Math.max(0,Math.min(5,parseInt(b.rating)||0)),sections:oneLine(clean(Array.isArray(b.sections)?b.sections.join(', '):b.sections,300)),
    liked:clean(b.liked,1500),improve:clean(b.improve,3000),wish:clean(b.wish,1500),email:oneLine(clean(b.email,120)),page:oneLine(clean(b.page,120))};
  if(!f.rating&&!f.improve&&!f.wish&&!f.liked) return json({ok:false,error:'Please add a rating or a comment.'},400);
  if(f.email&&!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(f.email)) f.email='';
  const db=env.DB, ts=new Date().toISOString(), iph=await sha((request.headers.get('cf-connecting-ip')||'')+ts.slice(0,10));
  const ins=()=>db.prepare('INSERT INTO feedback (ts,role,rating,sections,liked,improve,wish,email,page,iph) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)').bind(ts,f.role,f.rating,f.sections,f.liked,f.improve,f.wish,f.email,f.page,iph).run();
  try{
    let recent=0;
    try{recent=(await db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE iph=?1 AND ts>?2").bind(iph,new Date(Date.now()-3600e3).toISOString()).first()).n;}catch(e){await ensureFb(db);}
    if(recent>=5) return json({ok:false,error:'Thanks! You have sent a lot of feedback in the last hour; please try again later.'},429);
    let r; try{r=await ins();}catch(e){await ensureFb(db);r=await ins();}
    let mailed=false;
    if(env.FEEDBACK_MAIL){
      const stars=f.rating?'★'.repeat(f.rating)+'☆'.repeat(5-f.rating)+` (${f.rating}/5)`:'not given';
      const body=['New feedback from csrplaybookindia.org','',`Rating: ${stars}`,`Who: ${f.role||'not given'}`,`Sections used: ${f.sections||'not given'}`,`Page: ${f.page||'-'}`,`Reply to: ${f.email||'not given'}`,'',
        'What works well:',f.liked||'-','','What to improve:',f.improve||'-','','What to add:',f.wish||'-','',`Sent ${ts} · saved as feedback #${r.meta.last_row_id}`].join('\r\n');
      const subj=`CSR Playbook feedback: ${f.rating?f.rating+'/5':'no rating'}${f.role?' from '+f.role.replace(/[^\x20-\x7E]/g,''):''}`;
      const raw=[`From: CSR Playbook India <${FROM}>`,`To: ${TO}`,...(f.email?[`Reply-To: ${f.email}`]:[]),`Subject: ${subj}`,`Message-ID: <${crypto.randomUUID()}@csrplaybookindia.org>`,
        `Date: ${new Date().toUTCString()}`,'MIME-Version: 1.0','Content-Type: text/plain; charset=utf-8','Content-Transfer-Encoding: 8bit','',body].join('\r\n');
      try{await env.FEEDBACK_MAIL.send(new EmailMessage(FROM,TO,raw));mailed=true;await db.prepare('UPDATE feedback SET mailed=1 WHERE id=?1').bind(r.meta.last_row_id).run();}catch(e){}
    }
    return json({ok:true,mailed});
  }catch(e){return json({ok:false,error:'Could not save your feedback. Please try again.'},500);}
}

// ---- Weekly digest: subscribers in D1, RSS feed, web digest, weekly email (cron) ----
const SITE='https://csrplaybookindia.org', DIGEST_FROM='digest@csrplaybookindia.org';
const escH=t=>String(t??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function ensureSub(db){await db.prepare('CREATE TABLE IF NOT EXISTS subscribers (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, role TEXT, ts TEXT, token TEXT, status TEXT DEFAULT \'active\', iph TEXT, last_sent TEXT)').run();}
async function subscribe(request,env){
  if(request.method!=='POST') return json({ok:false},405);
  if(!env.DB) return json({ok:false,error:'Not set up yet.'},503);
  let b;try{b=await request.json();}catch(e){return json({ok:false,error:'Bad request'},400);}
  if(b.website) return json({ok:true});
  const email=oneLine(clean(b.email,120)).toLowerCase(), role=oneLine(clean(b.role,60));
  if(!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return json({ok:false,error:'Please enter a valid email address.'},400);
  if(!b.consent) return json({ok:false,error:'Please tick the box to agree to receive the digest.'},400);
  const db=env.DB, ts=new Date().toISOString(), iph=await sha((request.headers.get('cf-connecting-ip')||'')+ts.slice(0,10));
  try{
    try{await ensureSub(db);}catch(e){}
    const recent=(await db.prepare('SELECT COUNT(*) AS n FROM subscribers WHERE iph=?1 AND ts>?2').bind(iph,new Date(Date.now()-3600e3).toISOString()).first()).n;
    if(recent>=5) return json({ok:false,error:'Too many sign-ups from this connection. Please try later.'},429);
    const token=crypto.randomUUID().replace(/-/g,'');
    await db.prepare("INSERT INTO subscribers (email,role,ts,token,status,iph) VALUES (?1,?2,?3,?4,'active',?5) ON CONFLICT(email) DO UPDATE SET status='active', role=excluded.role").bind(email,role,ts,token,iph).run();
    if(env.FEEDBACK_MAIL){try{const raw=[`From: CSR Playbook India <${FROM}>`,`To: ${TO}`,`Subject: New digest subscriber`,`Message-ID: <${crypto.randomUUID()}@csrplaybookindia.org>`,`Date: ${new Date().toUTCString()}`,'MIME-Version: 1.0','Content-Type: text/plain; charset=utf-8','',`A new reader signed up for the weekly digest.\r\nRole: ${role||'not given'}\r\nTotal active subscribers: ${(await db.prepare("SELECT COUNT(*) AS n FROM subscribers WHERE status='active'").first()).n}`].join('\r\n');await env.FEEDBACK_MAIL.send(new EmailMessage(FROM,TO,raw));}catch(e){}}
    return json({ok:true});
  }catch(e){return json({ok:false,error:'Could not sign you up right now. Please try again.'},500);}
}
async function unsubscribe(url,env){
  const t=url.searchParams.get('t')||'';let ok=false;
  if(env.DB&&/^[a-f0-9]{32}$/.test(t)){try{const r=await env.DB.prepare("UPDATE subscribers SET status='unsub' WHERE token=?1").bind(t).run();ok=r.meta.changes>0;}catch(e){}}
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title><body style="font-family:system-ui;max-width:520px;margin:60px auto;padding:0 18px;line-height:1.5"><h2>${ok?'You are unsubscribed':'Link not recognised'}</h2><p>${ok?'You will not receive the CSR Playbook India weekly digest any more.':'This unsubscribe link is not valid or was already used.'}</p><p><a href="${SITE}">Back to CSR Playbook India</a></p></body>`,{headers:{'content-type':'text/html; charset=utf-8'}});
}
async function asset(env,origin,path){try{const r=await env.ASSETS.fetch(new Request(origin+path));return r.ok?await r.json():null;}catch(e){return null;}}
async function buildDigest(env,origin){
  const [news,comp,cases,awards]=await Promise.all(['/data/news.json','/data/compliance-updates.json','/data/cases.json','/data/awards.json'].map(p=>asset(env,origin,p)));
  const since=new Date(Date.now()-7*864e5).toISOString().slice(0,10);
  const sortD=a=>[...(a||[])].sort((x,y)=>String(y.date).localeCompare(String(x.date)));
  const N=sortD(news&&news.items).filter(i=>i.date>=since).slice(0,8), C=sortD(comp&&comp.items).filter(i=>i.date>=since).slice(0,5), K=sortD(cases&&cases.items).filter(i=>String(i.date)>=since).slice(0,3);
  const m=new Date(Date.now()+5.5*3600e3).getUTCMonth()+1, nxt=[m,m%12+1];
  const A=((awards&&awards.items)||[]).filter(a=>a.dl&&nxt.includes(a.dl)).slice(0,6);
  const day=today();
  const sec=(h,items,fn)=>items.length?`<h2 style="font-size:17px;margin:22px 0 8px;color:#1f2a44">${h}</h2>${items.map(fn).join('')}`:'';
  const li=(t,u,s,meta)=>`<div style="margin:0 0 12px"><a href="${escH(u)}" style="color:#0a66c2;font-weight:600;text-decoration:none">${escH(t)}</a><div style="color:#333;font-size:14px;margin-top:2px">${escH(s)}</div>${meta?`<div style="color:#888;font-size:12px;margin-top:2px">${escH(meta)}</div>`:''}</div>`;
  const body=sec('This week in CSR & ESG',N,i=>li(i.title,i.url,i.summary,`${i.source} · ${i.date}`))
    +sec('Compliance changes',C,i=>li(i.title,i.url,i.summary,`${i.type} · ${i.status} · ${i.date}`))
    +sec('Penalty cases',K,i=>li(i.who,i.url,i.result,`${i.type} · ${i.date}`))
    +sec('Award deadlines this month and next',A,a=>li(a.n,a.u,a.when,a.o));
  const empty=!N.length&&!C.length&&!K.length&&!A.length;
  const html=`<div style="font-family:Arial,Helvetica,sans-serif;max-width:620px;margin:0 auto;padding:18px;color:#222"><div style="height:5px;background:linear-gradient(90deg,#e5243b,#dda63a,#4c9f38,#c5192d,#ff3a21,#26bde2,#fcc30b,#a21942,#fd6925,#dd1367,#fd9d24,#bf8b2e,#3f7e44,#0a97d9,#56c02b,#00689d,#19486a)"></div><h1 style="font-size:22px;margin:14px 0 4px">CSR Playbook India — weekly digest</h1><div style="color:#666;font-size:13px">Week ending ${day}</div>${empty?'<p>A quiet week — no new items. Browse the full site for the latest data and tools.</p>':body}<p style="margin-top:22px"><a href="${SITE}" style="background:#1f2a44;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600">Open CSR Playbook India</a></p><p style="color:#888;font-size:12px;margin-top:22px">Every item links to its source. Not legal or investment advice.{{UNSUB}}</p></div>`;
  const text=['CSR Playbook India — weekly digest',`Week ending ${day}`,'',...N.map(i=>`• ${i.title}\n  ${i.url}`),'',...C.map(i=>`• [Compliance] ${i.title}\n  ${i.url}`),'',...K.map(i=>`• [Case] ${i.who}: ${i.result}\n  ${i.url}`),'',...A.map(a=>`• [Award deadline] ${a.n}\n  ${a.u}`),'',SITE,'{{UNSUBT}}'].join('\n');
  return {subject:`CSR Playbook India digest — week ending ${day}`,html,text,count:N.length+C.length+K.length+A.length};
}
function mime(from,to,subject,text,html,unsubUrl){
  const bnd='b'+crypto.randomUUID().replace(/-/g,'');
  const subjEnc='=?UTF-8?B?'+btoa(unescape(encodeURIComponent(subject)))+'?=';
  return [`From: CSR Playbook India <${from}>`,`To: ${to}`,`Subject: ${subjEnc}`,`Message-ID: <${crypto.randomUUID()}@csrplaybookindia.org>`,`Date: ${new Date().toUTCString()}`,...(unsubUrl?[`List-Unsubscribe: <${unsubUrl}>`,'List-Unsubscribe-Post: List-Unsubscribe=One-Click']:[]),'MIME-Version: 1.0',`Content-Type: multipart/alternative; boundary="${bnd}"`,'',
    `--${bnd}`,'Content-Type: text/plain; charset=utf-8','Content-Transfer-Encoding: 8bit','',text,'',`--${bnd}`,'Content-Type: text/html; charset=utf-8','Content-Transfer-Encoding: 8bit','',html,'',`--${bnd}--`].join('\r\n');
}
async function sendDigest(env){
  const mailer=env.DIGEST_MAIL||env.FEEDBACK_MAIL;if(!mailer)return {sent:0};
  const d=await buildDigest(env,SITE);let sent=0;
  // Owner copy (works on the free plan: the owner's address is verified)
  try{await mailer.send(new EmailMessage(DIGEST_FROM,TO,mime(DIGEST_FROM,TO,d.subject,d.text.replace('{{UNSUBT}}','(Owner copy)'),d.html.replace('{{UNSUB}}',' Owner copy.'),null)));sent++;}catch(e){}
  // Subscribers: needs Cloudflare Email Sending (Workers Paid) to reach any address; switched on with the DIGEST_PUBLIC variable
  if(env.DIGEST_PUBLIC==='1'&&env.DB&&env.DIGEST_MAIL){
    let rows=[];try{rows=(await env.DB.prepare("SELECT email,token FROM subscribers WHERE status='active'").all()).results||[];}catch(e){}
    for(const r of rows){const u=`${SITE}/api/unsubscribe?t=${r.token}`;
      try{await env.DIGEST_MAIL.send(new EmailMessage(DIGEST_FROM,r.email,mime(DIGEST_FROM,r.email,d.subject,d.text.replace('{{UNSUBT}}','Unsubscribe: '+u),d.html.replace('{{UNSUB}}',` <a href="${u}" style="color:#888">Unsubscribe</a>.`),u)));sent++;
        await env.DB.prepare('UPDATE subscribers SET last_sent=?1 WHERE token=?2').bind(new Date().toISOString(),r.token).run();}catch(e){}}
  }
  return {sent};
}
async function feed(env,origin){
  const news=await asset(env,origin,'/data/news.json');const items=[...((news&&news.items)||[])].sort((a,b)=>String(b.date).localeCompare(String(a.date))).slice(0,40);
  const x=items.map(i=>`<item><title>${escH(i.title)}</title><link>${escH(i.url)}</link><guid isPermaLink="false">${escH(i.url)}</guid><pubDate>${new Date(i.date+'T06:00:00+05:30').toUTCString()}</pubDate><category>${escH(i.tag)}</category><description>${escH(i.summary)} (${escH(i.source)})</description></item>`).join('');
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>CSR Playbook India — What's New</title><link>${SITE}</link><description>CSR and ESG news, curated daily, with links to sources.</description><language>en-in</language>${x}</channel></rss>`,{headers:{'content-type':'application/rss+xml; charset=utf-8','cache-control':'public, max-age=1800'}});
}
async function digestPage(env,origin){const d=await buildDigest(env,origin);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escH(d.subject)}</title><body style="margin:0;background:#f5f4ef">${d.html.replace('{{UNSUB}}',' <a href="/#whats-new" style="color:#888">Subscribe on the site</a>.')}</body></html>`,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'public, max-age=900'}});}

export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(url.pathname==='/api/visits') return visits(request,env);
    if(url.pathname==='/api/feedback') return feedback(request,env);
    if(url.pathname==='/api/subscribe') return subscribe(request,env);
    if(url.pathname==='/api/unsubscribe') return unsubscribe(url,env);
    if(url.pathname==='/feed.xml') return feed(env,url.origin);
    if(url.pathname==='/digest') return digestPage(env,url.origin);
    return env.ASSETS.fetch(request);
  },
  async scheduled(event,env,ctx){ctx.waitUntil(sendDigest(env));}
};
