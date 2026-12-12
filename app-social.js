// حسابات + تعليقات + تقييم الحلقات
const crypto = require('crypto');
const scrypt = require('util').promisify(crypto.scrypt);
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const ADMIN = (process.env.ADMIN_USER || '').toLowerCase();   // ينجم يمسح أي تعليق

let ready = null;
const init = (db) => ready || (ready = db.query(`
  CREATE TABLE IF NOT EXISTS sun_users (id serial PRIMARY KEY, username text NOT NULL, pass text NOT NULL, created timestamptz DEFAULT now());
  CREATE UNIQUE INDEX IF NOT EXISTS sun_users_name ON sun_users (lower(username));
  CREATE TABLE IF NOT EXISTS sun_sessions (token text PRIMARY KEY, uid int NOT NULL REFERENCES sun_users ON DELETE CASCADE, expires timestamptz NOT NULL);
  CREATE TABLE IF NOT EXISTS sun_comments (id serial PRIMARY KEY, anime text NOT NULL, ep text NOT NULL, uid int NOT NULL REFERENCES sun_users ON DELETE CASCADE, body text NOT NULL, at timestamptz DEFAULT now());
  CREATE INDEX IF NOT EXISTS sun_comments_ep ON sun_comments (anime, ep);
  CREATE TABLE IF NOT EXISTS sun_ratings (anime text NOT NULL, ep text NOT NULL, uid int NOT NULL REFERENCES sun_users ON DELETE CASCADE, stars int NOT NULL CHECK (stars BETWEEN 1 AND 5), PRIMARY KEY (anime, ep, uid));
`).catch((e) => { ready = null; throw e; }));

const hits = new Map();
setInterval(() => hits.clear(), 10 * 60 * 1000);
const limited = (k, max) => { const n = (hits.get(k) || 0) + 1; hits.set(k, n); return n > max; };

async function readBody(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 4000) throw new Error('big'); }
  return JSON.parse(s || '{}');
}
const str = (v, max) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);

module.exports = async (req, send, db) => {
  const url = new URL(req.url, 'http://x');
  const route = req.method + ' ' + url.pathname;
  if (!['POST /signup', 'POST /login', 'POST /logout', 'GET /ep', 'POST /comment', 'POST /rate', 'POST /delete'].includes(route)) return false;
  await init(db);
  const fail = (code, error) => (send(code, { error }), true);
  const ok = (o) => (send(200, o), true);
  const token = String(req.headers.authorization || '').replace('Bearer ', '');
  const me = token ? (await db.query('SELECT u.id, u.username FROM sun_sessions s JOIN sun_users u ON u.id = s.uid WHERE s.token = $1 AND s.expires > now()', [sha(token)])).rows[0] : null;
  const isAdmin = !!me && me.username.toLowerCase() === ADMIN;

  if (route === 'GET /ep') {
    const a = [url.searchParams.get('anime'), url.searchParams.get('ep')];
    const c = await db.query('SELECT c.id, c.uid, u.username AS user, c.body AS text, c.at FROM sun_comments c JOIN sun_users u ON u.id = c.uid WHERE anime = $1 AND ep = $2 ORDER BY c.id DESC LIMIT 100', a);
    const r = await db.query('SELECT round(avg(stars), 1) AS avg, count(*) AS n, max(stars) FILTER (WHERE uid = $3) AS mine FROM sun_ratings WHERE anime = $1 AND ep = $2', [...a, me ? me.id : 0]);
    return ok({ avg: Number(r.rows[0].avg) || 0, count: Number(r.rows[0].n), mine: r.rows[0].mine || 0,
      comments: c.rows.map(({ uid, ...x }) => ({ ...x, canDelete: isAdmin || (!!me && uid === me.id) })) });
  }

  const b = await readBody(req);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0];

  if (route === 'POST /signup' || route === 'POST /login') {
    if (limited('auth|' + ip, 15)) return fail(429, 'محاولات كثيرة، استنى شوية');
    const name = str(b.username, 20), pw = typeof b.password === 'string' ? b.password : '';
    if (!name || !/^[\p{L}\p{N}_]{3,20}$/u.test(name)) return fail(400, 'الاسم من 3 لـ 20 حرف أو رقم');
    if (pw.length < 6 || pw.length > 100) return fail(400, 'كلمة السر 6 حروف على الأقل');
    let user;
    if (route === 'POST /signup') {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = salt + ':' + (await scrypt(pw, salt, 64)).toString('hex');
      user = (await db.query('INSERT INTO sun_users (username, pass) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id, username', [name, hash])).rows[0];
      if (!user) return fail(409, 'الاسم مأخوذ');
    } else {
      const u = (await db.query('SELECT * FROM sun_users WHERE lower(username) = lower($1)', [name])).rows[0];
      const [salt, hash] = u ? u.pass.split(':') : ['x', '00'.repeat(64)];
      const good = crypto.timingSafeEqual(await scrypt(pw, salt, 64), Buffer.from(hash, 'hex'));
      if (!u || !good) return fail(401, 'الاسم أو كلمة السر غالطين');
      user = u;
    }
    const t = crypto.randomBytes(32).toString('hex');
    await db.query("INSERT INTO sun_sessions VALUES ($1, $2, now() + interval '90 days')", [sha(t), user.id]);
    return ok({ token: t, username: user.username });
  }

  if (!me) return fail(401, 'ادخل لحسابك من الإعدادات');
  if (route === 'POST /logout') { await db.query('DELETE FROM sun_sessions WHERE token = $1', [sha(token)]); return ok({}); }
  if (route === 'POST /delete') {
    await db.query('DELETE FROM sun_comments WHERE id = $1 AND (uid = $2 OR $3)', [Number(b.id) | 0, me.id, isAdmin]);
    return ok({});
  }
  const anime = str(b.anime, 150), ep = str(b.ep, 30);
  if (!anime || !ep) return fail(400, 'حلقة غير معروفة');
  if (limited('w|' + me.id, 40)) return fail(429, 'بالشوية، استنى شوية');
  if (route === 'POST /rate') {
    const n = Number(b.stars);
    if (!Number.isInteger(n) || n < 1 || n > 5) return fail(400, 'التقييم من 1 لـ 5');
    await db.query('INSERT INTO sun_ratings VALUES ($1, $2, $3, $4) ON CONFLICT (anime, ep, uid) DO UPDATE SET stars = $4', [anime, ep, me.id, n]);
    return ok({});
  }
  const text = str(b.text, 500);
  if (!text) return fail(400, 'اكتب تعليق (500 حرف على الأكثر)');
  await db.query('INSERT INTO sun_comments (anime, ep, uid, body) VALUES ($1, $2, $3, $4)', [anime, ep, me.id, text]);
  return ok({});
};
