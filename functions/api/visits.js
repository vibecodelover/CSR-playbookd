// Cloudflare Pages Function: privacy-friendly visit counter.
// Stores only a count per day (no IPs, cookies or personal data).
// Needs a D1 database bound to this Pages project as "DB".
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // IST date

async function counts(db) {
  const month = today().slice(0, 7) + '-01';
  const r = await db.prepare(
    'SELECT COALESCE(SUM(n),0) AS total, COALESCE(SUM(CASE WHEN day >= ?1 THEN n END),0) AS month FROM visits'
  ).bind(month).first();
  return { total: r.total, month: r.month };
}

async function ensure(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS visits (day TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)').run();
}

const json = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});

export async function onRequestGet({ env }) {
  if (!env.DB) return json({ ok: false }, 503);
  try { return json({ ok: true, ...(await counts(env.DB)) }); }
  catch (e) { await ensure(env.DB); return json({ ok: true, ...(await counts(env.DB)) }); }
}

export async function onRequestPost({ env }) {
  if (!env.DB) return json({ ok: false }, 503);
  const add = () => env.DB.prepare(
    'INSERT INTO visits (day, n) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1'
  ).bind(today()).run();
  try { await add(); } catch (e) { await ensure(env.DB); await add(); }
  return json({ ok: true, ...(await counts(env.DB)) });
}
