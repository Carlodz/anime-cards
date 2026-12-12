// واجهة تطبيق SUNanime: العداد + حسابات وتعليقات وتقييم (تحت /app)
const express = require('express');
const social = require('./app-social');
let db = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 4, ssl: local ? false : { rejectUnauthorized: false } });
  db.on('error', (e) => console.log('[app-db]', e.message));
}
let ready = null;
const init = () => ready || (ready = db.query('CREATE TABLE IF NOT EXISTS sunanime_views (id text PRIMARY KEY, views bigint NOT NULL DEFAULT 0)').catch((e) => { ready = null; throw e; }));
const seen = new Map();
setInterval(() => seen.clear(), 10 * 60 * 1000).unref();

const router = express.Router();
router.use(async (req, res) => {
  const send = (code, obj) => res.status(code).json(obj);
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST' });
  try {
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    if (!db) return send(503, { error: 'DATABASE_URL ناقص' });
    if (req.method === 'GET' && req.path === '/views') {
      await init();
      const { rows } = await db.query('SELECT id, views FROM sunanime_views');
      const views = Object.fromEntries(rows.map((r) => [r.id, Number(r.views)]));
      return send(200, { total: Object.values(views).reduce((a, b) => a + b, 0), views });
    }
    if (req.method === 'POST' && req.path === '/view') {
      let body = '';
      for await (const c of req) { body += c; if (body.length > 500) return send(413, {}); }
      const { id } = JSON.parse(body);
      if (typeof id !== 'string' || !id || id.length > 150) return send(400, {});
      const k = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0] + '|' + id;
      if (!seen.has(k)) {
        await init();
        await db.query('INSERT INTO sunanime_views (id, views) VALUES ($1, 1) ON CONFLICT (id) DO UPDATE SET views = sunanime_views.views + 1', [id]);
        seen.set(k, 1);
      }
      return send(200, { ok: true });
    }
    if (await social(req, send, db)) return;
    send(404, {});
  } catch (e) { console.log('[app]', e.message); send(500, { error: 'خطأ في السيرفر' }); }
});
module.exports = router;
