// متجر التطبيقات: apps + طريقة التثبيت + مفضلة + أصدقاء + تعليقات + رفع apk/exe + إشعارات التحديث حسب نسخة كل مستخدم
// يتركّب فـ server.js:  require('./apps-store')({ app, need, sessionId, adminId, db, store, persist, pushNote, socOf, logEvent, rid, txt });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PLATFORMS = { android: { ext: 'apk', magic: [0x50, 0x4b], mime: 'application/vnd.android.package-archive', label: 'Android' },
                    windows: { ext: 'exe', magic: [0x4d, 0x5a], mime: 'application/octet-stream', label: 'Windows' } };
const IMG_MAX = 8 * 1024 * 1024;
const FILE_MAX = (Number(process.env.APPS_MAX_MB) || 2048) * 1024 * 1024;
const DIR = process.env.APPS_DIR || path.join(__dirname, 'data', 'apps');
const VID_MAX = (Number(process.env.APPS_VIDEO_MB) || 200) * 1024 * 1024; // أقصى حجم للفيديو
const SHOT_MAX_N = 8; // أقصى عدد سكرينات للتطبيق

const DEFAULT_STEPS = {
  android: ['نزّل ملف APK بالزر فوق.', 'افتح الملف من «التنزيلات». إذا طلب منك الهاتف، فعّل «السماح بالتثبيت من هذا المصدر».', 'اضغط «تثبيت» وانتظر حتى يكمل.', 'افتح التطبيق وسجّل الدخول بحسابك فـ الموقع باش تتسجل نسختك وتوصلك إشعارات التحديث.'],
  windows: ['نزّل ملف EXE بالزر فوق.', 'شغّل الملف. إذا ظهرت نافذة SmartScreen اضغط «مزيد من المعلومات» ثم «تشغيل على أي حال».', 'اختر مجلد التثبيت واضغط «تثبيت».', 'افتح التطبيق وسجّل الدخول بحسابك فـ الموقع باش تتسجل نسختك وتوصلك إشعارات التحديث.']
};

const CH = 4 * 1024 * 1024; // حجم القطعة فـ قاعدة البيانات (ثابت باش نحسبو الـ Range)
module.exports = function ({ pool, app, need, sessionId, adminId, isAdmin, db, store, persist, pushNote, socOf, logEvent, rid, txt }) {
  fs.mkdirSync(path.join(DIR, 'img'), { recursive: true });
  fs.mkdirSync(path.join(DIR, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(DIR, 'vid'), { recursive: true });
  // التخزين: 'pg' = ملفات APK/EXE تتخزن قطع فـ Postgres (تخدم حتى لأكثر من 500MB، ما تتمسحش مع النشر)، 'disk' = قرص السيرفر
  const PG = !!pool && process.env.APPS_STORAGE !== 'disk';
  let pgReady = null;
  const pgInit = () => pgReady || (pgReady = pool.query('CREATE TABLE IF NOT EXISTS app_chunks (fid text NOT NULL, idx int NOT NULL, data bytea NOT NULL, PRIMARY KEY (fid, idx))').catch((e) => { pgReady = null; throw e; }));
  const pgDrop = (fid) => pgInit().then(() => pool.query('DELETE FROM app_chunks WHERE fid = $1', [fid])).catch((e) => console.error('[apps] chunk cleanup', e.message));
  const dropFile = (r) => { if (!r || !r.file) return; if (r.pg) pgDrop(r.file); else rm(path.join(DIR, 'bin', r.file)); };
  function receivePg(req, fid, max, magicOk) { // يقرا الرفع ويكتبو قطع 4MB فـ DB (ما يخزنش الملف كامل فـ الرام)
    return new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256'); let size = 0, idx = 0, parts = [], plen = 0, dead = false, first = true, chain = pgInit();
      const fail = (code, msg) => { if (dead) return; dead = true; req.resume(); chain.catch(() => {}).then(() => pgDrop(fid)); reject({ code, msg }); };
      const flush = (final) => {
        while (plen >= CH || (final && plen > 0)) {
          const all = Buffer.concat(parts), n = Math.min(CH, all.length), piece = all.subarray(0, n), rest = all.subarray(n), i = idx++;
          parts = rest.length ? [rest] : []; plen = rest.length;
          chain = chain.then(() => pool.query('INSERT INTO app_chunks (fid, idx, data) VALUES ($1, $2, $3)', [fid, i, piece]));
        }
      };
      req.on('data', (c) => {
        if (dead) return;
        if (first) { first = false; if (!magicOk(c)) return fail(400, 'نوع الملف غير مقبول'); }
        size += c.length; if (size > max) return fail(413, 'الملف كبير بزاف');
        h.update(c); parts.push(c); plen += c.length;
        if (plen >= CH) { flush(false); req.pause(); chain.then(() => { if (!dead) req.resume(); }, () => fail(500, 'تعذّر الحفظ فـ قاعدة البيانات')); }
      });
      req.on('aborted', () => fail(499, 'انقطع الرفع'));
      req.on('error', () => fail(500, 'خطأ فـ الرفع'));
      req.on('end', () => { if (dead) return; if (!size) return fail(400, 'ملف فارغ'); flush(true); chain.then(() => resolve({ size, sha: h.digest('hex') }), () => fail(500, 'تعذّر الحفظ فـ قاعدة البيانات')); });
    });
  }
  async function sendPg(req, res, r, filename, mime) { // تحميل من DB مع دعم Range (استئناف التحميل)
    await pgInit();
    let start = 0, end = r.size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else { start = Math.max(0, r.size - Number(m[2])); }
      if (start > end || start >= r.size) { res.status(416).set('Content-Range', 'bytes */' + r.size).end(); return; }
      code = 206; res.set('Content-Range', 'bytes ' + start + '-' + end + '/' + r.size);
    }
    res.status(code).set({ 'Content-Type': mime, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="' + filename + '"' });
    let closed = false; res.on('close', () => { closed = true; });
    for (let i = Math.floor(start / CH); i <= Math.floor(end / CH) && !closed; i++) {
      const row = (await pool.query('SELECT data FROM app_chunks WHERE fid = $1 AND idx = $2', [r.file, i])).rows[0];
      if (!row) return res.destroy();
      const base = i * CH, buf = row.data.subarray(Math.max(0, start - base), Math.min(row.data.length, end - base + 1));
      if (!res.write(buf)) await new Promise((ok) => { res.once('drain', ok); res.once('close', ok); });
    }
    if (!closed) res.end();
  }
  const X = (store.appsx = store.appsx || {});
  X.apps = X.apps || {}; X.cm = X.cm || {}; X.rt = X.rt || {}; // cm: appId -> [{ id, uid, t, text }] · rt: appId -> { uid: 1..5 }
  const ax = (uid) => (db[uid].ax = db[uid].ax || { fav: [], b: {}, nt: {} });
  const safeId = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

  // ---------- helpers ----------
  const verParts = (v) => (String(v || '').match(/\d+/g) || []).map(Number);
  function cmpVer(a, b) { // -1 / 0 / 1
    const x = verParts(a), y = verParts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
    return 0;
  }
  const okVer = (v) => typeof v === 'string' && /^[0-9][0-9A-Za-z._+-]{0,23}$/.test(v.trim());
  const avatar = (id) => {
    const u = db[id]; if (!u) return '/favicon.png';
    const p = u.pic;
    if (p && typeof p === 'object' && p.s) return '/shop/img/' + encodeURIComponent(p.s);
    if (typeof p === 'string' && p) return p;
    return '/favicon.png';
  };
  const lite = (id) => ({ id, username: db[id].user.username, pic: avatar(id) });
  const stars = (appId) => {
    const L = Object.values(X.rt[appId] || {});
    return { avg: L.length ? Math.round(L.reduce((t, x) => t + x, 0) / L.length * 10) / 10 : 0, n: L.length };
  };
    const imgUrl = (a, k) => (a[k] ? '/apps-files/img/' + a.id + '/' + k + '?v=' + a[k] : null);
  const shotUrl = (a, s) => '/apps-files/shot/' + a.id + '/' + s.id + '?v=' + s.t;
  const ytId = (u) => { const m = /^https:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{11})/.exec(u || ''); return m ? m[1] : null; };
  function videoOf(a) { // { kind: 'file' | 'yt' | 'link', url }
    const v = a.video; if (!v) return null;
    if (v.f) return { kind: 'file', url: '/apps-files/video/' + a.id + '?v=' + v.t, size: v.size || 0 };
    if (v.url) { const y = ytId(v.url); return y ? { kind: 'yt', url: 'https://www.youtube-nocookie.com/embed/' + y } : { kind: 'link', url: v.url }; }
    return null;
  }
  const okBuild = (b) => { b = String(b == null ? '' : b).trim(); return /^[0-9A-Za-z._-]{1,20}$/.test(b) ? b : ''; };
  const myBuild = (uid, appId, p) => (uid && db[uid] ? (ax(uid).b[appId + ':' + p] || null) : null);

  function summary(a, uid) {
    const rels = {};
    for (const p of Object.keys(PLATFORMS)) {
      const r = a.rel && a.rel[p]; if (!r) continue;
      const mb = myBuild(uid, a.id, p);
      rels[p] = { v: r.v, b: r.b || null, size: r.size || 0, t: r.t, dl: r.dl || 0, ext: !!r.url, mine: mb ? mb.v : null, update: !!(mb && cmpVer(mb.v, r.v) < 0) };
    }
    const favN = Object.keys(db).reduce((n, id) => n + (db[id].ax && db[id].ax.fav.includes(a.id) ? 1 : 0), 0);
    return { id: a.id, name: a.name, tag: a.tag || '', icon: imgUrl(a, 'icon'), cover: imgUrl(a, 'cover'), shots: (a.shots || []).map((s) => ({ id: s.id, url: shotUrl(a, s) })), video: videoOf(a), rel: rels, rating: stars(a.id),
      comments: (X.cm[a.id] || []).length, favs: favN, fav: !!(uid && ax(uid).fav.includes(a.id)), hidden: !!a.hidden, t: a.t };
  }

  // ---------- upload helper (stream to disk, no extra dependency) ----------
  function receive(req, dest, max, magicOk) {
    return new Promise((resolve, reject) => {
      const tmp = dest + '.part.' + rid();
      const out = fs.createWriteStream(tmp);
      const h = crypto.createHash('sha256');
      let size = 0, first = null, dead = false;
      const fail = (code, msg) => { if (dead) return; dead = true; out.destroy(); fs.unlink(tmp, () => {}); req.resume(); reject({ code, msg }); };
      req.on('data', (c) => {
        if (dead) return;
        if (!first) { first = c; if (!magicOk(c)) { req.unpipe(); return fail(400, 'نوع الملف غير مقبول'); } }
        size += c.length;
        if (size > max) { req.unpipe(); return fail(413, 'الملف كبير بزاف'); }
        h.update(c);
      });
      req.on('aborted', () => fail(499, 'انقطع الرفع'));
      req.on('error', () => fail(500, 'خطأ فـ الرفع'));
      out.on('error', () => fail(500, 'تعذّرت الكتابة على القرص'));
      out.on('finish', () => {
        if (dead) return;
        if (!size) return fail(400, 'ملف فارغ');
        fs.rename(tmp, dest, (e) => (e ? fail(500, 'تعذّر حفظ الملف') : resolve({ size, sha: h.digest('hex'), first })));
      });
      req.pipe(out);
    });
  }
  const starts = (buf, sig) => buf.length >= sig.length && sig.every((b, i) => buf[i] === b);
  const imgKind = (c) => (starts(c, [0x89, 0x50, 0x4e, 0x47]) ? 'png' : starts(c, [0xff, 0xd8, 0xff]) ? 'jpg' : starts(c, [0x47, 0x49, 0x46, 0x38]) ? 'gif' : (c.length >= 12 && c.toString('latin1', 0, 4) === 'RIFF' && c.toString('latin1', 8, 12) === 'WEBP') ? 'webp' : null);
  const rm = (f) => { if (f) fs.unlink(f, () => {}); };

  // ---------- notifications ----------
  // mode: 'installed' (users whose recorded build is older + users who favourited the app), 'all', 'none'
  function notifyRelease(a, p, mode) {
    if (mode === 'none') return 0;
    const r = a.rel[p], key = a.id + ':' + p; let n = 0;
    for (const uid of Object.keys(db)) {
      if (!db[uid].user) continue;
      const d = ax(uid), mb = d.b[key];
      const usesOther = Object.keys(PLATFORMS).some((q) => q !== p && d.b[a.id + ':' + q]); // يستعمل منصة أخرى: ما نبعثولو تحديث هاد المنصة
      const interested = mode === 'all' || (mb && cmpVer(mb.v, r.v) < 0) || (!mb && !usesOther && d.fav.includes(a.id));
      if (!interested || (mb && cmpVer(mb.v, r.v) >= 0) || d.nt[key] === r.v) continue;
      const body = (mb ? 'نسختك: ' + mb.v + ' ← الجديدة: ' + r.v : 'النسخة ' + r.v + ' متوفرة') + ' (' + PLATFORMS[p].label + ')' + (r.notes ? '\n' + r.notes.slice(0, 300) : '') + '\nحمّلها من: /apps#' + a.id;
      pushNote(uid, 'update', 'تحديث جديد: ' + a.name + ' ' + r.v, body, 'apps', '/apps#' + a.id);
      d.nt[key] = r.v; n++;
    }
    return n;
  }
  function publish(a, p, o) { // o: { v, notes, size, sha, file, url }
    const old = a.rel[p];
    if (old && old.file && old.file !== o.file) dropFile(old);
    a.rel[p] = { v: o.v, b: o.b || null, notes: o.notes || '', t: Date.now(), size: o.size || 0, sha: o.sha || null, file: o.file || null, pg: !!o.pg, url: o.url || null, dl: old ? old.dl || 0 : 0 };
    a.hist = a.hist || [];
    a.hist.unshift({ p, v: o.v, b: o.b || null, notes: o.notes || '', t: Date.now() });
    if (a.hist.length > 40) a.hist.length = 40;
  }

  // ---------- public / user ----------
  app.get('/apps', (req, res) => res.sendFile(path.join(__dirname, 'public', 'apps.html')));

  app.get('/api/apps', (req, res) => {
    const uid = sessionId(req), admin = !!uid && isAdmin(uid);
    res.set('Cache-Control', 'no-store');
    const list = Object.values(X.apps).filter((a) => !a.hidden || admin).sort((a, b) => (a.order || 0) - (b.order || 0) || a.t - b.t).map((a) => summary(a, uid));
    res.json({ me: uid ? { id: uid, username: db[uid].user.username, pic: avatar(uid), admin } : null, apps: list });
  });

  // العميل (التطبيق نفسه) يبلّغ بنسخته: POST { app, platform, build } مع كوكي الجلسة
  app.post('/api/apps/ping', (req, res) => {
    const uid = sessionId(req);
    const b = req.body || {}, a = X.apps[safeId(b.app)], p = String(b.platform || '');
    if (!a || !PLATFORMS[p] || !okVer(String(b.build || ''))) return res.status(400).json({ error: 'bad ping' });
    const r = a.rel[p];
    if (uid) {
      const d = ax(uid), key = a.id + ':' + p, prev = d.b[key];
      if (!prev || prev.v !== String(b.build) || Date.now() - prev.t > 6 * 3600e3) { d.b[key] = { v: String(b.build).trim(), t: Date.now(), src: 'app' }; persist(); }
    }
    res.json({ ok: true, latest: r ? r.v : null, update: !!(r && cmpVer(b.build, r.v) < 0), notes: r ? r.notes : '', url: r ? '/apps#' + a.id : null, dl: r ? '/dl/app/' + a.id + '/' + p : null });
  });
  app.get('/api/apps/check', (req, res) => { // بدون حساب: هل في نسخة أحدث؟
    const a = X.apps[safeId(req.query.app)], p = String(req.query.platform || ''), r = a && PLATFORMS[p] && a.rel[p];
    res.set('Cache-Control', 'no-cache');
    if (!r) return res.status(404).json({});
    res.json({ latest: r.v, update: okVer(String(req.query.build || '')) ? cmpVer(req.query.build, r.v) < 0 : null, notes: r.notes, url: '/apps#' + a.id, dl: '/dl/app/' + a.id + '/' + p });
  });
  // تحديثات تنتظر المستخدم (للتطبيق: يجيب الإشعارات حسب نسخته)
  app.get('/api/apps/updates', (req, res) => {
    const uid = sessionId(req); res.set('Cache-Control', 'no-cache');
    if (!uid) return res.json({ items: [] });
    const d = ax(uid), items = [];
    for (const k of Object.keys(d.b)) {
      const [id, p] = k.split(':'), a = X.apps[id], r = a && a.rel[p];
      if (r && !a.hidden && cmpVer(d.b[k].v, r.v) < 0) items.push({ app: id, name: a.name, platform: p, mine: d.b[k].v, latest: r.v, notes: r.notes, link: '/apps#' + id });
    }
    res.json({ items });
  });

  // الأصدقاء: شنو يستعملو ويفضّلو (للأصدقاء المتبادلين فقط)
  app.get('/api/apps/friends', (req, res) => {
    const uid = need(req, res); if (!uid) return;
    res.set('Cache-Control', 'no-store');
    const out = [];
    for (const f of socOf(uid).f) {
      if (!db[f] || !db[f].user) continue;
      const d = ax(f), items = [];
      for (const a of Object.values(X.apps)) {
        if (a.hidden) continue;
        const vs = Object.keys(PLATFORMS).map((p) => d.b[a.id + ':' + p]).filter(Boolean).sort((x, y) => cmpVer(y.v, x.v));
        if (vs.length || d.fav.includes(a.id)) items.push({ id: a.id, name: a.name, icon: imgUrl(a, 'icon'), v: vs[0] ? vs[0].v : null, fav: d.fav.includes(a.id) });
      }
      out.push({ ...lite(f), apps: items });
    }
    res.json({ friends: out });
  });

  app.get('/api/apps/:id', (req, res) => {
    const uid = sessionId(req), a = X.apps[req.params.id];
    const admin = !!uid && isAdmin(uid);
    if (!a || (a.hidden && !admin)) return res.status(404).json({});
    res.set('Cache-Control', 'no-store');
    const rels = {};
    for (const p of Object.keys(PLATFORMS)) {
      const r = a.rel[p]; if (!r) continue;
      const mb = myBuild(uid, a.id, p);
      rels[p] = { v: r.v, b: r.b || null, notes: r.notes, t: r.t, size: r.size, sha: r.sha, dl: r.dl || 0, ext: !!r.url, mine: mb ? mb.v : null, update: !!(mb && cmpVer(mb.v, r.v) < 0) };
    }
    const friends = [];
    if (uid) for (const f of socOf(uid).f) {
      if (!db[f] || !db[f].user) continue;
      const d = ax(f), v = Object.keys(PLATFORMS).map((p) => d.b[a.id + ':' + p]).filter(Boolean).sort((x, y) => cmpVer(y.v, x.v))[0];
      if (v || d.fav.includes(a.id)) friends.push({ ...lite(f), v: v ? v.v : null, fav: d.fav.includes(a.id) });
    }
    const cm = (X.cm[a.id] || []).slice(-80).reverse().filter((c) => db[c.uid] && db[c.uid].user).map((c) => ({ id: c.id, t: c.t, text: c.text, user: lite(c.uid), mine: c.uid === uid, can: c.uid === uid || admin, stars: (X.rt[a.id] || {})[c.uid] || 0 }));
    res.json({ ...summary(a, uid), desc: a.desc || '', steps: { android: (a.steps && a.steps.android && a.steps.android.length) ? a.steps.android : DEFAULT_STEPS.android, windows: (a.steps && a.steps.windows && a.steps.windows.length) ? a.steps.windows : DEFAULT_STEPS.windows },
      rel: rels, hist: (a.hist || []).slice(0, 12), friends, cm, myStars: (X.rt[a.id] || {})[uid] || 0 });
  });

  app.post('/api/apps/:id/fav', (req, res) => {
    const uid = need(req, res); if (!uid) return;
    const a = X.apps[req.params.id]; if (!a) return res.status(404).json({});
    const d = ax(uid), on = !!(req.body || {}).on, i = d.fav.indexOf(a.id);
    if (on && i < 0) d.fav.push(a.id); if (!on && i >= 0) d.fav.splice(i, 1);
    persist(); res.json({ ok: true, fav: on });
  });

  const cmHits = new Map(); setInterval(() => cmHits.clear(), 10 * 60 * 1000).unref();
  app.post('/api/apps/:id/comment', (req, res) => {
    const uid = need(req, res); if (!uid) return;
    const a = X.apps[req.params.id]; if (!a) return res.status(404).json({});
    const b = req.body || {}, text = txt(b.text, 500), st = Number(b.stars) | 0;
    if (!text && !st) return res.status(400).json({ error: 'اكتب تعليق أو اختر نجوم' });
    if (st && (st < 1 || st > 5)) return res.status(400).json({ error: 'التقييم من 1 لـ 5' });
    const n = (cmHits.get(uid) || 0) + 1; cmHits.set(uid, n); if (n > 20) return res.status(429).json({ error: 'بالشوية، استنى شوية' });
    if (st) (X.rt[a.id] = X.rt[a.id] || {})[uid] = st;
    if (text) { const L = (X.cm[a.id] = X.cm[a.id] || []); L.push({ id: rid(), uid, t: Date.now(), text }); if (L.length > 500) L.splice(0, L.length - 500); }
    persist(); res.json({ ok: true });
  });
  app.delete('/api/apps/:id/comment/:cid', (req, res) => {
    const uid = need(req, res); if (!uid) return;
    const L = X.cm[req.params.id] || [], i = L.findIndex((c) => c.id === req.params.cid);
    if (i < 0) return res.status(404).json({});
    if (L[i].uid !== uid && !isAdmin(uid)) return res.status(403).json({});
    L.splice(i, 1); persist(); res.json({ ok: true });
  });

  // ---------- files ----------
  app.get('/apps-files/img/:id/:kind', (req, res) => {
    const a = X.apps[req.params.id], k = req.params.kind;
    if (!a || !['icon', 'cover'].includes(k) || !a[k + 'F']) return res.sendStatus(404);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(path.join(DIR, 'img', a[k + 'F']), (e) => { if (e && !res.headersSent) res.sendStatus(404); });
  });
  app.get('/dl/app/:id/:platform', (req, res) => {
    const a = X.apps[req.params.id], p = req.params.platform, r = a && PLATFORMS[p] && a.rel[p];
    if (!r || (a.hidden && !(sessionId(req) && isAdmin(sessionId(req))))) return res.sendStatus(404);
    const uid = sessionId(req);
    r.dl = (r.dl || 0) + 1;
    if (uid) { // نسجلو النسخة اللي حمّلها (تتصحّح كي التطبيق يبلّغ بنسخته الحقيقية)
      const d = ax(uid), key = a.id + ':' + p, prev = d.b[key];
      if (!prev || cmpVer(prev.v, r.v) < 0) d.b[key] = { v: r.v, t: Date.now(), src: 'dl' };
    }
    persist();
    if (r.url) return res.redirect(302, r.url);
    const fname = a.name.replace(/[^\w.-]+/g, '_') + '-' + r.v + '.' + PLATFORMS[p].ext;
    if (r.pg) return sendPg(req, res, r, fname, PLATFORMS[p].mime).catch((e) => { console.error('[apps] pg download', e.message); if (!res.headersSent) res.sendStatus(500); else res.destroy(); });
    const f = path.join(DIR, 'bin', r.file || '');
    if (!r.file || !fs.existsSync(f)) return res.status(404).send('الملف غير موجود — رفعو الأدمن من جديد');
    res.type(PLATFORMS[p].mime);
    res.set('Cache-Control', 'no-store');
    res.download(f, a.name.replace(/[^\w.-]+/g, '_') + '-' + r.v + '.' + PLATFORMS[p].ext);
  });

  const seeHidden = (req) => { const u = sessionId(req); return !!u && isAdmin(u); };
  app.get('/apps-files/shot/:id/:sid', (req, res) => {
    const a = X.apps[req.params.id], s = a && (a.shots || []).find((x) => x.id === req.params.sid);
    if (!s || (a.hidden && !seeHidden(req))) return res.sendStatus(404);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(path.join(DIR, 'img', s.f), (e) => { if (e && !res.headersSent) res.sendStatus(404); });
  });
  app.get('/apps-files/video/:id', (req, res) => { // sendFile يدعم Range تلقائياً (تقديم/تأخير الفيديو)
    const a = X.apps[req.params.id];
    if (!a || !a.video || !a.video.f || (a.hidden && !seeHidden(req))) return res.sendStatus(404);
    res.set('Cache-Control', 'public, max-age=3600');
    res.sendFile(path.join(DIR, 'vid', a.video.f), (e) => { if (e && !res.headersSent) res.sendStatus(404); });
  });

  // ---------- admin ----------
  app.get('/api/admin/apps', (req, res) => {
    const me = adminId(req, res); if (!me) return;
    const total = Object.keys(db).filter((id) => db[id].user).length;
    const apps = Object.values(X.apps).sort((a, b) => (a.order || 0) - (b.order || 0) || a.t - b.t).map((a) => {
      const builds = {};
      for (const uid of Object.keys(db)) {
        const d = db[uid].ax; if (!d) continue;
        for (const p of Object.keys(PLATFORMS)) { const b = d.b[a.id + ':' + p]; if (b) { const k = p + ' ' + b.v; builds[k] = (builds[k] || 0) + 1; } }
      }
      return { ...summary(a, null), desc: a.desc || '', steps: a.steps || {}, hist: (a.hist || []).slice(0, 10), builds,
        relFull: Object.fromEntries(Object.entries(a.rel).map(([p, r]) => [p, { v: r.v, b: r.b || '', notes: r.notes, url: r.url || '', size: r.size, sha: r.sha, dl: r.dl || 0, t: r.t }])) };
    });
    res.json({ apps, users: total, dir: PG ? 'Postgres (قاعدة البيانات)' : DIR, maxMB: FILE_MAX / 1048576, maxVideoMB: VID_MAX / 1048576, maxShots: SHOT_MAX_N });
  });

  const cleanSteps = (arr) => { const L = Array.isArray(arr) ? arr.map((s) => txt(s, 300)).filter(Boolean).slice(0, 12) : []; return L.length ? L : null; }; // null = use the default steps
  app.post('/api/admin/apps', (req, res) => { // إنشاء / تعديل بيانات التطبيق
    const me = adminId(req, res); if (!me) return;
    const b = req.body || {}, name = txt(b.name, 60);
    if (!name) return res.status(400).json({ error: 'اسم التطبيق مطلوب' });
    let a = b.id ? X.apps[b.id] : null;
    if (b.id && !a) return res.status(404).json({ error: 'التطبيق غير موجود' });
    if (!a) {
      let id = safeId(b.slug || name) || 'app'; const base = id; let i = 2;
      while (X.apps[id]) id = base + '-' + i++;
      a = X.apps[id] = { id, t: Date.now(), rel: {}, hist: [], order: Object.keys(X.apps).length };
      logEvent(me, 'admin', 'App created: ' + name);
    }
    a.name = name; a.tag = txt(b.tag, 90); a.desc = txt(b.desc, 1500); a.hidden = !!b.hidden;
    a.steps = { android: cleanSteps(b.steps && b.steps.android), windows: cleanSteps(b.steps && b.steps.windows) };
    persist(); res.json({ ok: true, id: a.id });
  });
  app.delete('/api/admin/apps/:id', (req, res) => {
    const me = adminId(req, res); if (!me) return;
    const a = X.apps[req.params.id]; if (!a) return res.status(404).json({});
    Object.values(a.rel).forEach(dropFile);
    ['iconF', 'coverF'].forEach((k) => rm(a[k] && path.join(DIR, 'img', a[k])));
    (a.shots || []).forEach((x) => rm(path.join(DIR, 'img', x.f))); dropVideo(a);
    delete X.apps[a.id]; delete X.cm[a.id]; delete X.rt[a.id];
    Object.keys(db).forEach((u) => { const d = db[u].ax; if (d) { d.fav = d.fav.filter((x) => x !== a.id); Object.keys(d.b).forEach((k) => { if (k.startsWith(a.id + ':')) delete d.b[k]; }); } });
    logEvent(me, 'admin', 'App deleted: ' + a.name); persist(); res.json({ ok: true });
  });

  const guard = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { if (res.headersSent) return; res.status(e && e.code >= 400 && e.code < 600 ? e.code : 500).json({ error: (e && e.msg) || 'خطأ فـ السيرفر' }); if (!(e && e.code)) console.error('[apps]', e); } };

  app.put('/api/admin/apps/:id/img/:kind', guard(async (req, res) => { // الصورتين: icon (أيقونة) + cover (غلاف)
    const me = adminId(req, res); if (!me) { req.resume(); return; }
    const a = X.apps[req.params.id], k = req.params.kind;
    if (!a || !['icon', 'cover'].includes(k)) { req.resume(); return res.status(404).json({}); }
    const tmpName = a.id + '-' + k + '-' + Date.now();
    const dest = path.join(DIR, 'img', tmpName + '.tmp');
    let ext = 'jpg';
    const r = await receive(req, dest, IMG_MAX, (c) => { ext = imgKind(c); return !!ext; });
    const finalName = tmpName + '.' + ext; fs.renameSync(dest, path.join(DIR, 'img', finalName));
    rm(a[k + 'F'] && path.join(DIR, 'img', a[k + 'F']));
    a[k + 'F'] = finalName; a[k] = Date.now();
    persist(); res.json({ ok: true, url: imgUrl(a, k), size: r.size });
  }));

  // سكرينات (حتى SHOT_MAX_N): كل رفع يزيد سكرين واحد
  app.put('/api/admin/apps/:id/shot', guard(async (req, res) => {
    const me = adminId(req, res); if (!me) { req.resume(); return; }
    const a = X.apps[req.params.id]; if (!a) { req.resume(); return res.status(404).json({}); }
    a.shots = a.shots || [];
    if (a.shots.length >= SHOT_MAX_N) { req.resume(); return res.status(400).json({ error: 'الحد الأقصى ' + SHOT_MAX_N + ' سكرينات — امسح وحدة قبل' }); }
    const sid = rid(), tmp = a.id + '-shot-' + sid;
    const dest = path.join(DIR, 'img', tmp + '.tmp');
    let ext = 'jpg';
    const r = await receive(req, dest, IMG_MAX, (c) => { ext = imgKind(c); return !!ext; });
    const f = tmp + '.' + ext; fs.renameSync(dest, path.join(DIR, 'img', f));
    a.shots.push({ id: sid, f, t: Date.now() });
    persist(); res.json({ ok: true, id: sid, url: shotUrl(a, a.shots[a.shots.length - 1]), size: r.size });
  }));
  app.delete('/api/admin/apps/:id/shot/:sid', (req, res) => {
    const me = adminId(req, res); if (!me) return;
    const a = X.apps[req.params.id], i = a ? (a.shots || []).findIndex((x) => x.id === req.params.sid) : -1;
    if (i < 0) return res.status(404).json({});
    rm(path.join(DIR, 'img', a.shots[i].f)); a.shots.splice(i, 1); persist(); res.json({ ok: true });
  });

  // فيديو: ملف mp4/webm مرفوع، أو رابط (YouTube / https مباشر)
  const dropVideo = (a) => { if (a && a.video && a.video.f) rm(path.join(DIR, 'vid', a.video.f)); if (a) a.video = null; };
  app.put('/api/admin/apps/:id/video', guard(async (req, res) => {
    const me = adminId(req, res); if (!me) { req.resume(); return; }
    const a = X.apps[req.params.id]; if (!a) { req.resume(); return res.status(404).json({}); }
    const base = a.id + '-video-' + Date.now(), dest = path.join(DIR, 'vid', base + '.tmp');
    let ext = 'mp4';
    const r = await receive(req, dest, VID_MAX, (c) => {
      if (c.length >= 12 && c.toString('latin1', 4, 8) === 'ftyp') { ext = 'mp4'; return true; }
      if (starts(c, [0x1a, 0x45, 0xdf, 0xa3])) { ext = 'webm'; return true; }
      return false;
    });
    const f = base + '.' + ext; fs.renameSync(dest, path.join(DIR, 'vid', f));
    dropVideo(a); a.video = { f, ext, t: Date.now(), size: r.size };
    persist(); res.json({ ok: true, video: videoOf(a) });
  }));
  app.post('/api/admin/apps/:id/video', (req, res) => { // رابط الفيديو
    const me = adminId(req, res); if (!me) return;
    const a = X.apps[req.params.id]; if (!a) return res.status(404).json({});
    const url = String((req.body || {}).url || '').trim();
    if (!/^https:\/\/[^\s]{4,500}$/.test(url)) return res.status(400).json({ error: 'الرابط لازم يبدا بـ https://' });
    dropVideo(a); a.video = { url, t: Date.now() };
    persist(); res.json({ ok: true, video: videoOf(a) });
  });
  app.delete('/api/admin/apps/:id/video', (req, res) => {
    const me = adminId(req, res); if (!me) return;
    const a = X.apps[req.params.id]; if (!a) return res.status(404).json({});
    dropVideo(a); persist(); res.json({ ok: true });
  });

  async function releaseHandler(req, res, isFile) {
    const me = adminId(req, res); if (!me) { req.resume(); return; }
    const a = X.apps[req.params.id], p = req.params.platform;
    if (!a || !PLATFORMS[p]) { req.resume(); return res.status(404).json({}); }
    const H = (k) => { try { return decodeURIComponent(String(req.headers[k] || '')); } catch (e) { return ''; } };
    const b = isFile ? { version: H('x-version'), build: H('x-build'), notes: H('x-notes'), notify: H('x-notify') } : (req.body || {});
    const v = String(b.version || '').trim(), notes = txt(b.notes, 800), mode = ['all', 'installed', 'none'].includes(b.notify) ? b.notify : 'installed';
    if (!okVer(v)) { if (isFile) req.resume(); return res.status(400).json({ error: 'رقم النسخة غير صالح (مثال 1.2.0)' }); }
    if (a.rel[p] && cmpVer(v, a.rel[p].v) < 0 && !b.force) { if (isFile) req.resume(); return res.status(409).json({ error: 'النسخة أقدم من الحالية (' + a.rel[p].v + ')' }); }
    let o = { v, notes, b: okBuild(b.build) };
    if (isFile) {
      const file = a.id + '-' + p + '-' + v.replace(/[^\w.-]/g, '_') + '-' + rid() + '.' + PLATFORMS[p].ext;
      const ok = (c) => starts(c, PLATFORMS[p].magic);
      const r = PG ? await receivePg(req, file, FILE_MAX, ok) : await receive(req, path.join(DIR, 'bin', file), FILE_MAX, ok);
      o = { ...o, file, size: r.size, sha: r.sha, pg: PG };
    } else {
      const url = String(b.url || '').trim();
      if (!/^https:\/\/[^\s]{4,500}$/.test(url)) return res.status(400).json({ error: 'الرابط لازم يبدا بـ https://' });
      o = { ...o, url, size: 0 };
    }
    publish(a, p, o);
    const sent = notifyRelease(a, p, mode);
    logEvent(me, 'admin', 'Release ' + a.name + ' ' + v + ' (' + p + ') — notified ' + sent);
    persist(); res.json({ ok: true, notified: sent });
  }
  app.put('/api/admin/apps/:id/release/:platform', guard((req, res) => releaseHandler(req, res, true)));
  app.post('/api/admin/apps/:id/release/:platform', guard((req, res) => releaseHandler(req, res, false)));

  app.post('/api/admin/apps/:id/renotify', (req, res) => { // يعاود يبعث الإشعار لمن لسا ما وصلوش (مثلا بعد ما يتغير الجمهور)
    const me = adminId(req, res); if (!me) return;
    const a = X.apps[req.params.id], p = String((req.body || {}).platform || '');
    if (!a || !a.rel[p]) return res.status(404).json({});
    const mode = (req.body || {}).notify === 'all' ? 'all' : 'installed';
    const n = notifyRelease(a, p, mode); persist(); res.json({ ok: true, notified: n });
  });
};
