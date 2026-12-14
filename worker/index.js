// Serves /api/visits; everything else is a static asset.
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
export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(url.pathname==='/api/visits') return visits(request,env);
    return env.ASSETS.fetch(request);
  }
};
