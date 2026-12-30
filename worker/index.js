// Serves /api/visits and /api/feedback; everything else is a static asset.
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
export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(url.pathname==='/api/visits') return visits(request,env);
    if(url.pathname==='/api/feedback') return feedback(request,env);
    return env.ASSETS.fetch(request);
  }
};
