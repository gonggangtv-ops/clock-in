// ระบบลงเวลาเข้างาน: หน้าลงเวลา + หลังบ้าน + แจ้งเตือนเข้า LINE (ข้อความอย่างเดียว รูปดูบนเว็บ)
// ข้อมูลทั้งหมดอยู่ในฐานข้อมูล D1 (binding "DB") · สรุปเข้า LINE ใช้ Cron ทุกนาที
import PAGE from './page.html';

const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return new Response(PAGE, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SEC_HEADERS },
      });
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/photo/') || url.pathname === '/line/webhook') {
      return new Clock(env, ctx).fetch(req);
    }
    return new Response('Not found', { status: 404 });
  },
  async scheduled(event, env, ctx) {
    await new Clock(env, ctx).cron();
  },
};

/* ---------------- helpers ---------------- */

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SEC_HEADERS },
  });
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const randId = () => {
  const a = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint8Array(20))].map(b => a[b % a.length]).join('');
};
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
function timingSafeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function pbkdf2(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return hex(bits);
}
const pad = n => String(n).padStart(2, '0');
const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isHm = s => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

const validDesc = d => Array.isArray(d) && d.length === 128 && d.every(x => typeof x === 'number' && isFinite(x) && Math.abs(x) < 10) ? d : null;
const TH_DAY = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
const TH_MON = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

const SESSION_MS = 12 * 3600e3;
const OPEN_MS = 18 * 3600e3;
const PHOTO_MAX = 1_500_000;

/* ---------------- ฐานข้อมูล ---------------- */

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT)',
  `CREATE TABLE IF NOT EXISTS staff (id TEXT PRIMARY KEY, name TEXT NOT NULL, pin TEXT, shift TEXT,
    active INTEGER NOT NULL DEFAULT 1, created INTEGER, fails INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0,
    offdays TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS punches (id TEXT PRIMARY KEY, sid TEXT NOT NULL, name TEXT, type TEXT NOT NULL,
    ts INTEGER NOT NULL, day TEXT NOT NULL, late INTEGER NOT NULL DEFAULT 0, src TEXT, photo TEXT, face TEXT, face_d REAL, shift TEXT)`,
  'CREATE INDEX IF NOT EXISTS punches_day ON punches(day)',
  'CREATE INDEX IF NOT EXISTS punches_sid ON punches(sid, ts)',
  'CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, data TEXT NOT NULL, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT, token TEXT NOT NULL, created INTEGER, last INTEGER)',
  'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS offs (sid TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(sid, day))',
  'CREATE TABLE IF NOT EXISTS faces (id TEXT PRIMARY KEY, sid TEXT NOT NULL, d TEXT NOT NULL, created INTEGER, src TEXT)',
  'CREATE INDEX IF NOT EXISTS faces_sid ON faces(sid)',
];
let schemaReady = null;

class Clock {
  constructor(env, ctx) {
    this.env = env;
    this.ctx = ctx;
    this.db = env.DB;
    this.conf = new Map();
  }
  async init() {
    if (!schemaReady) schemaReady = this.migrate().catch(e => { schemaReady = null; throw e; });
    await schemaReady;
    this.conf = new Map((await this.all('SELECT k,v FROM config')).map(r => [r.k, r.v]));
  }
  async migrate() {
    await this.db.batch(SCHEMA.map(q => this.db.prepare(q)));
    // ฐานข้อมูลเดิมยังไม่มีคอลัมน์เวลากะ: เพิ่ม แล้วใส่กะปัจจุบันให้ประวัติเก่า เปลี่ยนกะทีหลังจะไม่ทำให้ผลย้อนหลังเปลี่ยน
    if ((await this.all('PRAGMA table_info(punches)')).some(c => c.name === 'shift')) return;
    try {
      await this.db.batch([
        this.db.prepare('ALTER TABLE punches ADD COLUMN shift TEXT'),
        this.db.prepare('UPDATE punches SET shift=(SELECT shift FROM staff WHERE staff.id=punches.sid)'),
      ]);
    } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
  }
  async all(q, ...args) { return (await this.db.prepare(q).bind(...args).all()).results || []; }
  async run(q, ...args) { await this.db.prepare(q).bind(...args).run(); }

  /* ----- small data helpers ----- */
  cfg(k, d = null) { return this.conf.has(k) ? this.conf.get(k) : d; }
  async setCfg(k, v) {
    if (v === null || v === undefined) { this.conf.delete(k); await this.run('DELETE FROM config WHERE k=?', k); }
    else { this.conf.set(k, String(v)); await this.run('INSERT INTO config(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)); }
  }
  settings() {
    return {
      grace: +this.cfg('grace', '5') || 0,
      requirePhoto: this.cfg('requirePhoto', '1') === '1',
      useOut: this.cfg('useOut', '0') === '1',
      voice: this.cfg('voice', '1') === '1',
      photoDays: +this.cfg('photoDays', '90') || 0,
      qrPin: this.cfg('qrPin', '0') === '1',
      lineMode: this.cfg('lineMode', 'all'),
      summaryPhotos: this.cfg('summaryPhotos', '1') === '1',
      weekly: this.weeklyCfg(),
      faceMode: this.cfg('faceMode', 'flag'),
      faceLevel: this.cfg('faceLevel', 'normal'),
      summaryTimes: this.summaryTimes(),
    };
  }
  summaryTimes() { return (this.cfg('summaryTimes', '') || '').split(',').filter(isHm).sort(); }
  weekday(day) { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
  addDays(day, n) {
    const [y, m, d] = day.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate());
  }
  // วันนั้นพนักงานคนนี้ต้องทำงานไหม: work | off (หยุด) | leave (ลา) | closed (ร้านปิด)
  dayKind(s, day, offs) {
    if (offs.get('*|' + day) === 'off') return 'closed';
    const k = offs.get(s.id + '|' + day);
    if (k) return k;
    return String(s.offdays || '').split(',').includes(String(this.weekday(day))) ? 'off' : 'work';
  }
  async offsMap(from, to) {
    const m = new Map();
    for (const r of (await this.all('SELECT sid,day,kind FROM offs WHERE day>=? AND day<=?', from, to))) m.set(r.sid + '|' + r.day, r.kind);
    return m;
  }
  offset() { return (+this.env.TZ_OFFSET_MIN || 420) * 60000; }
  dayOf(ts) {
    const d = new Date(ts + this.offset());
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }
  localTs(day, hm) {
    const [y, m, d] = day.split('-').map(Number);
    const [h, mi] = hm.split(':').map(Number);
    return Date.UTC(y, m - 1, d, h, mi) - this.offset();
  }
  hm(ts) {
    const d = new Date(ts + this.offset());
    return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  }
  // นาทีที่มาก่อนเวลากะ (บวก = มาเร็ว ลบ = มาสาย) จำกัดต่อวันที่ เร็ว 60 / สาย 120
  // กันวันพิเศษ (เข้ามาเตรียมของ ลืมลงเวลา) ไปดึงค่าเฉลี่ยทั้งช่วง
  earlyMin(shift, day, ts) {
    return Math.max(-120, Math.min(60, Math.round((this.localTs(day, shift) - ts) / 60000)));
  }
  async staffRow(id) { return (await this.all('SELECT * FROM staff WHERE id=?', id))[0] || null; }
  async pinHash(pin) {
    let salt = this.cfg('pinSalt');
    if (!salt) { salt = randHex(16); await this.setCfg('pinSalt', salt); }
    return sha256(salt + ':' + pin);
  }
  async openIn(sid, now) {
    const last = (await this.all('SELECT * FROM punches WHERE sid=? ORDER BY ts DESC LIMIT 1', sid))[0];
    return last && last.type === 'in' && now - last.ts < OPEN_MS ? last : null;
  }
  async lateMin(s, ts, day) {
    if (!s.shift || !isHm(s.shift)) return 0;
    const had = (await this.all("SELECT 1 FROM punches WHERE sid=? AND day=? AND type='in' LIMIT 1", s.id, day)).length;
    if (had) return 0;
    const diff = Math.floor((ts - this.localTs(day, s.shift)) / 60000);
    return diff > this.settings().grace ? diff : 0;
  }

  /* ----- auth ----- */
  async isAdmin(req) {
    const h = req.headers.get('authorization') || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!tok) return false;
    const th = await sha256(tok);
    const r = (await this.all('SELECT expires FROM sessions WHERE token=?', th))[0];
    return !!r && r.expires > Date.now();
  }
  async isDevice(req) {
    const tok = req.headers.get('x-device') || '';
    if (!tok) return false;
    const th = await sha256(tok);
    const r = (await this.all('SELECT id FROM devices WHERE token=?', th))[0];
    if (r) await this.run('UPDATE devices SET last=? WHERE id=?', Date.now(), r.id);
    return !!r;
  }
  async newSession() {
    const tok = randHex(32);
    await this.run('DELETE FROM sessions WHERE expires<?', Date.now());
    await this.run('INSERT INTO sessions(token,expires) VALUES(?,?)', await sha256(tok), Date.now() + SESSION_MS);
    return tok;
  }

  /* ----- router ----- */
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      await this.init();
      // จำที่อยู่เว็บไว้ใช้ทำลิงก์รูปตอนส่งสรุปจาก Cron (ซึ่งไม่มีคำขอจากเบราว์เซอร์)
      if (url.protocol === 'https:' && this.cfg('origin') !== url.origin) await this.setCfg('origin', url.origin);
      if (p.startsWith('/photo/')) return await this.photo(p);
      if (p === '/line/webhook' && req.method === 'POST') return await this.lineWebhook(req);

      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
      const admin = await this.isAdmin(req);

      if (p === '/api/state' && req.method === 'GET') {
        if (!this.cfg('adminHash')) return json({ setup: true });
        const device = admin || (await this.isDevice(req));
        if (!device) return json({ need: 'device', admin }, 401);
        return json(await this.state(admin));
      }
      if (p === '/api/setup' && req.method === 'POST') return await this.setup(body);
      if (p === '/api/login' && req.method === 'POST') return await this.login(body);
      if (p === '/api/logout' && req.method === 'POST') {
        const h = req.headers.get('authorization') || '';
        if (h.startsWith('Bearer ')) await this.run('DELETE FROM sessions WHERE token=?', await sha256(h.slice(7)));
        return json({ ok: true });
      }

      if (p === '/api/pin' || p === '/api/punch' || p === '/api/identify') {
        if (!(admin || (await this.isDevice(req)))) throw new HttpError(401, 'เครื่องนี้ยังไม่ได้ตั้งเป็นเครื่องลงเวลา');
        if (p === '/api/pin') return json(await this.checkPin(body));
        if (p === '/api/identify') {
          const r = await this.identify(body.d);
          if (!r) throw new HttpError(404, 'ไม่รู้จักใบหน้านี้ ลองหันหน้าตรงอีกครั้ง หรือใช้ PIN / บัตร');
          return json({ ok: true, sid: r.sid, name: r.name });
        }
        return json(await this.punch(body, url.origin));
      }

      if (p.startsWith('/api/admin/')) {
        if (!admin) throw new HttpError(401, 'กรุณาเข้าสู่ระบบผู้ดูแล');
        return json(await this.adminApi(p.slice(11), req.method, body, url));
      }
      throw new HttpError(404, 'ไม่พบ');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...(e.extra || {}) }, e.status);
      console.error(e);
      return json({ error: 'เกิดข้อผิดพลาดที่เซิร์ฟเวอร์' }, 500);
    }
  }

  async state(admin) {
    const now = Date.now();
    const today = this.dayOf(now);
    const yday = this.dayOf(now - 864e5);
    const offs = await this.offsMap(today, today);
    const faceN = new Map((await this.all('SELECT sid, COUNT(*) AS n FROM faces GROUP BY sid')).map(r => [r.sid, r.n]));
    const staffRows = (await this.all('SELECT * FROM staff'));
    const staff = staffRows.map(s => ({
      id: s.id, name: s.name, shift: s.shift || '', active: !!s.active, hasPin: !!s.pin,
      offdays: String(s.offdays || '').split(',').filter(Boolean).map(Number),
      faces: faceN.get(s.id) || 0, today: this.dayKind(s, today, offs),
    }));
    const punches = (await this.all('SELECT id,sid,name,type,ts,day,late,src,photo,face FROM punches WHERE day IN (?,?) OR ts>? ORDER BY ts',
      today, yday, now - OPEN_MS));
    const s = this.settings();
    return {
      admin, now, today, staff, punches,
      settings: admin ? s : { grace: s.grace, requirePhoto: s.requirePhoto, qrPin: s.qrPin, faceMode: s.faceMode, useOut: s.useOut, voice: s.voice },
    };
  }

  async setup(body) {
    if (this.cfg('adminHash')) throw new HttpError(409, 'ตั้งรหัสผ่านผู้ดูแลไปแล้ว');
    const pw = String(body.password || '');
    if (pw.length < 6) throw new HttpError(400, 'รหัสผ่านต้องยาวอย่างน้อย 6 ตัว');
    const salt = randHex(16);
    await this.setCfg('adminSalt', salt);
    await this.setCfg('adminHash', await pbkdf2(pw, salt));
    return json({ ok: true, token: await this.newSession() });
  }

  async login(body) {
    const now = Date.now();
    const lock = +this.cfg('adminLock', '0');
    if (now < lock) throw new HttpError(429, `ใส่รหัสผิดหลายครั้ง ลองใหม่ใน ${Math.ceil((lock - now) / 60000)} นาที`);
    const hash = this.cfg('adminHash');
    if (!hash) throw new HttpError(409, 'ยังไม่ได้ตั้งรหัสผ่านผู้ดูแล');
    const ok = timingSafeEq(await pbkdf2(String(body.password || ''), this.cfg('adminSalt')), hash);
    if (!ok) {
      const f = +this.cfg('adminFails', '0') + 1;
      if (f >= 5) { await this.setCfg('adminLock', now + 5 * 60000); await this.setCfg('adminFails', 0); }
      else await this.setCfg('adminFails', f);
      throw new HttpError(403, 'รหัสผ่านไม่ถูกต้อง');
    }
    await this.setCfg('adminFails', 0);
    return json({ ok: true, token: await this.newSession() });
  }

  async verifyStaffPin(s, pin) {
    const now = Date.now();
    if (now < s.lock_until) throw new HttpError(429, `ใส่ PIN ผิดหลายครั้ง ลองใหม่ใน ${Math.ceil((s.lock_until - now) / 1000)} วินาที`);
    if (!s.pin) throw new HttpError(400, 'ยังไม่ได้ตั้ง PIN ให้พนักงานคนนี้ ให้ผู้ดูแลตั้งในแท็บพนักงาน');
    if (timingSafeEq(await this.pinHash(String(pin || '')), s.pin)) {
      await this.run('UPDATE staff SET fails=0 WHERE id=?', s.id);
      return;
    }
    const f = s.fails + 1;
    if (f >= 5) await this.run('UPDATE staff SET fails=0, lock_until=? WHERE id=?', now + 30000, s.id);
    else await this.run('UPDATE staff SET fails=? WHERE id=?', f, s.id);
    throw new HttpError(403, 'PIN ไม่ถูกต้อง');
  }

  async checkPin(body) {
    const s = await this.staffRow(String(body.sid || ''));
    if (!s || !s.active) throw new HttpError(404, 'ไม่พบพนักงาน');
    await this.verifyStaffPin(s, body.pin);
    return { ok: true };
  }

  async punch(body, origin) {
    const s = await this.staffRow(String(body.sid || ''));
    if (!s || !s.active) throw new HttpError(404, 'ไม่พบพนักงาน');
    const st0 = this.settings();
    // ปิดการลงเวลาออก: ลงได้แค่เข้างานวันละครั้ง
    const type = st0.useOut && body.type === 'out' ? 'out' : 'in';
    if (!st0.useOut) {
      const had = (await this.all("SELECT ts FROM punches WHERE sid=? AND day=? AND type='in' ORDER BY ts LIMIT 1", s.id, this.dayOf(Date.now())))[0];
      if (had) throw new HttpError(409, `${s.name} ลงเวลาเข้างานวันนี้แล้ว เมื่อ ${this.hm(had.ts)} น.`, { already: had.ts });
    }
    const via = body.via === 'qr' ? 'qr' : body.via === 'face' ? 'face' : 'pin';
    const st = this.settings();
    if (via === 'face') {
      // สแกนหน้าอย่างเดียว: เซิร์ฟเวอร์ต้องจำหน้าได้ว่าเป็นคนนี้เองถึงจะลงเวลาได้
      if (st.faceMode === 'off') throw new HttpError(400, 'ยังไม่ได้เปิดใช้การเทียบใบหน้า');
      if (!body.photo) throw new HttpError(400, 'ต้องมีรูปถ่าย');
      const r = await this.identify(body.face && body.face.d);
      if (!r || r.sid !== s.id) throw new HttpError(422, 'ยืนยันใบหน้าไม่ผ่าน ลองใหม่หรือใช้ PIN / บัตร', { face: 'mismatch' });
    } else if (via === 'pin' || st.qrPin) await this.verifyStaffPin(s, body.pin);

    let bin = null, photoB64 = null;
    if (body.photo) {
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.photo));
      photoB64 = m && m[1];
      if (!m) throw new HttpError(400, 'รูปไม่ถูกต้อง');
      bin = Uint8Array.from(atob(m[1]), c => c.charCodeAt(0));
      if (bin.length > PHOTO_MAX) throw new HttpError(413, 'รูปใหญ่เกินไป');
    } else if (st.requirePhoto) {
      throw new HttpError(400, 'ต้องถ่ายรูปก่อนลงเวลา');
    }

    // เทียบใบหน้ากับที่ลงทะเบียนไว้ (หน้าเว็บคำนวณลายใบหน้าจากรูป เซิร์ฟเวอร์เป็นคนตัดสิน)
    const fc = await this.faceCheck(s, !!bin, body.face, st);
    if (st.faceMode === 'block' && (fc.face === 'mismatch' || fc.face === 'noface')) {
      throw new HttpError(422, fc.face === 'noface' ? 'ไม่เห็นใบหน้าในรูป ถ่ายใหม่ให้เห็นหน้าชัดๆ' : `ใบหน้าไม่ตรงกับ ${s.name} ลองถ่ายใหม่อีกครั้ง`, { face: fc.face });
    }
    let photoId = null;
    if (bin) {
      photoId = randId();
      await this.run('INSERT INTO photos(id,data,created) VALUES(?,?,?)', photoId, photoB64, Date.now());
    }

    const now = Date.now();
    let day = this.dayOf(now);
    let late = 0;
    if (type === 'out') {
      const o = await this.openIn(s.id, now);
      if (o) day = o.day;
    } else late = await this.lateMin(s, now, day);
    const e = { id: randId(), sid: s.id, name: s.name, type, ts: now, day, late, src: via, photo: photoId, face: fc.face };
    await this.run('INSERT INTO punches(id,sid,name,type,ts,day,late,src,photo,face,face_d,shift) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      e.id, e.sid, e.name, e.type, e.ts, e.day, e.late, e.src, e.photo, e.face, fc.d, s.shift || '');

    if (this.env.LINE_CHANNEL_ACCESS_TOKEN && this.cfg('lineTo')) {
      const job = (async () => {
        if (this.shouldNotify(e, st.lineMode)) await this.notify(e, origin).catch(err => console.error('line', err));
        if (type === 'in') await this.summaryIfAllIn(now).catch(err => console.error('allin', err));
      })();
      this.ctx.waitUntil(job);
    }
    return { ok: true, entry: e };
  }

  /* ----- ใบหน้า ----- */
  // หาว่าใบหน้านี้เป็นใคร: ต้องใกล้กว่าเกณฑ์ และห่างจากคนที่เหมือนรองลงมาพอสมควร (กันจำผิดคน)
  async identify(d) {
    const v = validDesc(d);
    if (!v) return null;
    const thr = this.faceThreshold(this.settings().faceLevel);
    const rows = await this.all('SELECT f.sid, f.d, s.name FROM faces f JOIN staff s ON s.id=f.sid WHERE s.active=1');
    const best = new Map();
    for (const r of rows) {
      let ref; try { ref = JSON.parse(r.d); } catch { continue; }
      if (!validDesc(ref)) continue;
      let sum = 0;
      for (let i = 0; i < 128; i++) sum += (v[i] - ref[i]) ** 2;
      const dist = Math.sqrt(sum);
      const cur = best.get(r.sid);
      if (!cur || dist < cur.dist) best.set(r.sid, { sid: r.sid, name: r.name, dist });
    }
    const list = [...best.values()].sort((a, b) => a.dist - b.dist);
    if (!list.length || list[0].dist > thr) return null;
    if (list[1] && list[1].dist - list[0].dist < 0.06) return null;
    return list[0];
  }
  faceThreshold(level) { return level === 'strict' ? 0.42 : level === 'loose' ? 0.58 : 0.5; }
  // ผล: off | unenrolled | error | noface | match | mismatch
  async faceCheck(s, hasPhoto, face, st) {
    if (st.faceMode === 'off' || !hasPhoto) return { face: null, d: null };
    const saved = (await this.all('SELECT d FROM faces WHERE sid=?', s.id));
    if (!saved.length) return { face: 'unenrolled', d: null };
    if (!face || typeof face !== 'object' || face.err) return { face: 'error', d: null };
    const v = validDesc(face.d);
    if (!v) return { face: 'noface', d: null };
    let best = Infinity;
    for (const r of saved) {
      let ref; try { ref = JSON.parse(r.d); } catch { continue; }
      if (!validDesc(ref)) continue;
      let sum = 0;
      for (let i = 0; i < 128; i++) sum += (v[i] - ref[i]) ** 2;
      best = Math.min(best, Math.sqrt(sum));
    }
    if (!isFinite(best)) return { face: 'unenrolled', d: null };
    const d = Math.round(best * 1000) / 1000;
    return { face: d <= this.faceThreshold(st.faceLevel) ? 'match' : 'mismatch', d };
  }

  shouldNotify(e, mode) {
    if (mode === 'off') return false;
    if (mode === 'in') return e.type === 'in';
    if (mode === 'late') return e.type === 'in' && e.late > 0;
    return true;
  }

  async photo(p) {
    const id = p.slice(7).replace(/\.jpg$/, '');
    if (!/^[A-Za-z0-9]{20}$/.test(id)) return new Response('Not found', { status: 404 });
    const r = (await this.all('SELECT data FROM photos WHERE id=?', id))[0];
    if (!r) return new Response('Not found', { status: 404 });
    return new Response(Uint8Array.from(atob(r.data), c => c.charCodeAt(0)), {
      headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', ...SEC_HEADERS },
    });
  }

  /* ----- admin ----- */
  async adminApi(path, method, body, url) {
    if (path === 'report' && method === 'GET') {
      const m = url.searchParams.get('month') || '';
      if (!/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, 'เดือนไม่ถูกต้อง');
      return {
        punches: (await this.all('SELECT id,sid,name,type,ts,day,late,src,photo,face FROM punches WHERE day>=? AND day<=? ORDER BY ts',
          m + '-01', m + '-31')),
      };
    }
    if (method !== 'POST' && method !== 'GET') throw new HttpError(405, 'ไม่รองรับ');

    if (path === 'staff' && method === 'POST') {
      const name = clean(body.name, 40);
      if (!name) throw new HttpError(400, 'ใส่ชื่อพนักงาน');
      const pin = String(body.pin || '').trim();
      if (pin && !/^\d{4}$/.test(pin)) throw new HttpError(400, 'PIN ต้องเป็นตัวเลข 4 หลัก');
      const shift = body.shift && isHm(body.shift) ? body.shift : '';
      const active = body.active === false ? 0 : 1;
      const old = body.id ? await this.staffRow(String(body.id)) : null;
      const offdays = Array.isArray(body.offdays)
        ? [...new Set(body.offdays.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort().join(',')
        : (old ? old.offdays || '' : '');
      if (old) {
        if (pin) await this.run('UPDATE staff SET name=?,shift=?,active=?,offdays=?,pin=?,fails=0,lock_until=0 WHERE id=?', name, shift, active, offdays, await this.pinHash(pin), old.id);
        else await this.run('UPDATE staff SET name=?,shift=?,active=?,offdays=? WHERE id=?', name, shift, active, offdays, old.id);
        return { ok: true, id: old.id };
      }
      if (!pin) throw new HttpError(400, 'พนักงานใหม่ต้องตั้ง PIN');
      const id = randId();
      await this.run('INSERT INTO staff(id,name,pin,shift,active,created,offdays) VALUES(?,?,?,?,?,?,?)', id, name, await this.pinHash(pin), shift, active, Date.now(), offdays);
      return { ok: true, id };
    }

    if (path === 'settings' && method === 'POST') {
      // บันทึกเฉพาะค่าที่ส่งมา ค่าอื่นคงเดิม
      if ('grace' in body) await this.setCfg('grace', Math.max(0, Math.min(120, Math.round(+body.grace || 0))));
      if ('requirePhoto' in body) await this.setCfg('requirePhoto', body.requirePhoto ? '1' : '0');
      if ('useOut' in body) await this.setCfg('useOut', body.useOut ? '1' : '0');
      if ('voice' in body) await this.setCfg('voice', body.voice ? '1' : '0');
      if ('photoDays' in body) await this.setCfg('photoDays', Math.max(0, Math.min(3650, Math.round(+body.photoDays || 0))));
      if ('qrPin' in body) await this.setCfg('qrPin', body.qrPin ? '1' : '0');
      if (['all', 'in', 'late', 'off'].includes(body.lineMode)) await this.setCfg('lineMode', body.lineMode);
      if ('summaryPhotos' in body) await this.setCfg('summaryPhotos', body.summaryPhotos ? '1' : '0');
      if ('weeklyOn' in body) await this.setCfg('weeklyOn', body.weeklyOn ? '1' : '0');
      if (Number.isInteger(body.weeklyDay) && body.weeklyDay >= 0 && body.weeklyDay <= 6) await this.setCfg('weeklyDay', body.weeklyDay);
      if (isHm(body.weeklyTime)) await this.setCfg('weeklyTime', body.weeklyTime);
      if (['off', 'flag', 'block'].includes(body.faceMode)) await this.setCfg('faceMode', body.faceMode);
      if (['normal', 'strict', 'loose'].includes(body.faceLevel)) await this.setCfg('faceLevel', body.faceLevel);
      if (Array.isArray(body.summaryTimes)) {
        await this.setCfg('summaryTimes', [...new Set(body.summaryTimes.filter(isHm))].sort().slice(0, 6).join(','));
      }
      return { ok: true, settings: this.settings() };
    }
    if (path === 'settings' && method === 'GET') return { settings: this.settings() };

    if (path === 'password' && method === 'POST') {
      const pw = String(body.password || '');
      if (pw.length < 6) throw new HttpError(400, 'รหัสผ่านต้องยาวอย่างน้อย 6 ตัว');
      const salt = randHex(16);
      await this.setCfg('adminSalt', salt);
      await this.setCfg('adminHash', await pbkdf2(pw, salt));
      await this.run('DELETE FROM sessions');
      return { ok: true, token: await this.newSession() };
    }

    if (path === 'manual' && method === 'POST') {
      const s = await this.staffRow(String(body.sid || ''));
      if (!s) throw new HttpError(404, 'ไม่พบพนักงาน');
      if (!isDay(body.date) || !isHm(body.time)) throw new HttpError(400, 'วันที่หรือเวลาไม่ถูกต้อง');
      const type = body.type === 'out' ? 'out' : 'in';
      let ts = this.localTs(body.date, body.time);
      if (type === 'out') {
        const firstIn = (await this.all("SELECT ts FROM punches WHERE sid=? AND day=? AND type='in' ORDER BY ts LIMIT 1", s.id, body.date))[0];
        if (firstIn && ts < firstIn.ts) ts += 864e5;
      }
      const late = type === 'in' ? await this.lateMin(s, ts, body.date) : 0;
      const id = randId();
      await this.run('INSERT INTO punches(id,sid,name,type,ts,day,late,src,photo,shift) VALUES(?,?,?,?,?,?,?,?,NULL,?)',
        id, s.id, s.name, type, ts, body.date, late, 'manual', s.shift || '');
      return { ok: true };
    }

    if (path === 'delete' && method === 'POST') {
      const r = (await this.all('SELECT photo FROM punches WHERE id=?', String(body.id || '')))[0];
      if (!r) throw new HttpError(404, 'ไม่พบรายการ');
      await this.run('DELETE FROM punches WHERE id=?', String(body.id));
      if (r.photo) await this.run('DELETE FROM photos WHERE id=?', r.photo);
      return { ok: true };
    }

    if (path === 'devices' && method === 'GET') {
      return { devices: (await this.all('SELECT id,name,created,last FROM devices ORDER BY created')) };
    }
    if (path === 'device' && method === 'POST') {
      const tok = randHex(32);
      const id = randId();
      await this.run('INSERT INTO devices(id,name,token,created,last) VALUES(?,?,?,?,?)', id, clean(body.name, 40) || 'แท็บเล็ต', await sha256(tok), Date.now(), Date.now());
      return { ok: true, token: tok };
    }
    if (path === 'device-revoke' && method === 'POST') {
      await this.run('DELETE FROM devices WHERE id=?', String(body.id || ''));
      return { ok: true };
    }

    if (path === 'line' && method === 'GET') return { ...this.lineStatus(), summaryNext: this.nextSummary(Date.now()) };
    if (path === 'line-code' && method === 'POST') {
      await this.setCfg('lineCode', String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)));
      await this.setCfg('lineCodeExp', Date.now() + 30 * 60000);
      return this.lineStatus();
    }
    if (path === 'line-unlink' && method === 'POST') {
      await this.setCfg('lineTo', null);
      await this.setCfg('lineToType', null);
      return this.lineStatus();
    }
    if (path === 'line-test' && method === 'POST') {
      await this.linePush([{ type: 'text', text: 'ทดสอบจากระบบลงเวลาเข้างาน ส่งเข้า LINE ได้แล้ว' }]);
      return { ok: true };
    }
    if (path === 'summary' && method === 'GET') {
      const messages = await this.summaryMessages(Date.now());
      return { text: await this.summaryText(Date.now()), card: messages[0].type === 'flex', messages };
    }
    if (path === 'weekly' && method === 'GET') {
      const w = await this.weeklyData(Date.now());
      return { text: this.weeklyText(w), rows: w.rows, from: w.from, to: w.to, weekly: this.weeklyCfg(), messages: await this.weeklyMessages(Date.now()) };
    }
    if (path === 'weekly-send' && method === 'POST') {
      await this.linePush(await this.weeklyMessages(Date.now()));
      return { ok: true };
    }
    if (path === 'summary-send' && method === 'POST') {
      await this.linePush(await this.summaryMessages(Date.now()));
      return { ok: true };
    }

    /* วันหยุด */
    if (path === 'offs' && method === 'GET') {
      const m = url.searchParams.get('month') || '';
      if (!/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, 'เดือนไม่ถูกต้อง');
      return { offs: (await this.all('SELECT sid,day,kind FROM offs WHERE day>=? AND day<=?', m + '-01', m + '-31')) };
    }
    if (path === 'off' && method === 'POST') {
      const sid = String(body.sid || '');
      const day = String(body.day || '');
      if (!isDay(day)) throw new HttpError(400, 'วันที่ไม่ถูกต้อง');
      if (sid !== '*' && !await this.staffRow(sid)) throw new HttpError(404, 'ไม่พบพนักงาน');
      const kind = String(body.kind || '');
      const ok = sid === '*' ? ['off'] : ['off', 'leave', 'work'];
      if (!kind) await this.run('DELETE FROM offs WHERE sid=? AND day=?', sid, day);
      else if (ok.includes(kind)) await this.run('INSERT INTO offs(sid,day,kind) VALUES(?,?,?) ON CONFLICT(sid,day) DO UPDATE SET kind=excluded.kind', sid, day, kind);
      else throw new HttpError(400, 'ประเภทวันหยุดไม่ถูกต้อง');
      return { ok: true };
    }

    /* สรุปเพื่อคิดโบนัส */
    if (path === 'bonus' && method === 'GET') {
      const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
      if (!isDay(from) || !isDay(to) || from > to) throw new HttpError(400, 'ช่วงวันที่ไม่ถูกต้อง');
      if (this.addDays(from, 400) < to) throw new HttpError(400, 'เลือกช่วงได้ไม่เกิน 1 ปี');
      return { rows: await this.attendance(from, to), today: this.dayOf(Date.now()) };
    }

    /* ใบหน้า */
    if (path === 'face' && method === 'POST') {
      const s = await this.staffRow(String(body.sid || ''));
      if (!s) throw new HttpError(404, 'ไม่พบพนักงาน');
      const d = validDesc(body.d);
      if (!d) throw new HttpError(400, 'ข้อมูลใบหน้าไม่ถูกต้อง');
      const n = (await this.all('SELECT COUNT(*) AS n FROM faces WHERE sid=?', s.id))[0].n;
      if (n >= 8) throw new HttpError(400, 'ลงทะเบียนได้สูงสุด 8 รูปต่อคน ลบของเดิมก่อน');
      await this.run('INSERT INTO faces(id,sid,d,created,src) VALUES(?,?,?,?,?)', randId(), s.id,
        JSON.stringify(d.map(x => Math.round(x * 1e5) / 1e5)), Date.now(), clean(body.src, 40));
      return { ok: true, faces: n + 1 };
    }
    if (path === 'staff-delete' && method === 'POST') {
      const s = await this.staffRow(String(body.id || ''));
      if (!s) throw new HttpError(404, 'ไม่พบพนักงาน');
      const n = (await this.all('SELECT COUNT(*) AS n FROM punches WHERE sid=?', s.id))[0].n;
      // มีประวัติลงเวลาแล้ว ต้องลบประวัติด้วย (ยืนยันจากหน้าเว็บ) ไม่งั้นแนะนำให้ตั้งเป็นลาออกแทน
      if (n && !body.withHistory) throw new HttpError(409, `${s.name} มีประวัติลงเวลา ${n} ครั้ง`, { punches: n });
      const photos = await this.all('SELECT photo FROM punches WHERE sid=? AND photo IS NOT NULL', s.id);
      for (const r of photos) await this.run('DELETE FROM photos WHERE id=?', r.photo);
      await this.run('DELETE FROM punches WHERE sid=?', s.id);
      await this.run('DELETE FROM faces WHERE sid=?', s.id);
      await this.run('DELETE FROM offs WHERE sid=?', s.id);
      await this.run('DELETE FROM staff WHERE id=?', s.id);
      return { ok: true };
    }
    if (path === 'face-clear' && method === 'POST') {
      await this.run('DELETE FROM faces WHERE sid=?', String(body.sid || ''));
      return { ok: true };
    }
    if (path === 'staff-photos' && method === 'GET') {
      return {
        photos: (await this.all('SELECT photo,ts,type,face FROM punches WHERE sid=? AND photo IS NOT NULL ORDER BY ts DESC LIMIT 12',
          url.searchParams.get('sid') || '')),
      };
    }
    throw new HttpError(404, 'ไม่พบ');
  }

  /* ----- สถิติการมาทำงาน (ใช้กับโบนัส) ----- */
  async attendance(from, to) {
    const today = this.dayOf(Date.now());
    const last = to < today ? to : today;
    const offs = await this.offsMap(from, to);
    const punches = (await this.all('SELECT sid,name,type,ts,day,late,face,shift FROM punches WHERE day>=? AND day<=? ORDER BY ts', from, to));
    const byKey = new Map();
    for (const e of punches) {
      const k = e.sid + '|' + e.day;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(e);
    }
    const rows = [];
    for (const s of (await this.all('SELECT * FROM staff'))) {
      const r = { sid: s.id, name: s.name, active: !!s.active, scheduled: 0, present: 0, absent: 0, leave: 0, off: 0, extra: 0,
        lateN: 0, lateM: 0, mins: 0, faceBad: 0, days: 0, earlySum: 0, absentDays: [], leaveDays: [], extraDays: [] };
      const start = s.created ? this.dayOf(s.created) : from;
      for (let day = from; day <= last; day = this.addDays(day, 1)) {
        const es = byKey.get(s.id + '|' + day) || [];
        const came = es.some(e => e.type === 'in');
        if (day < start && !came) continue;
        if (!s.active && !es.length) continue;
        const kind = this.dayKind(s, day, offs);
        if (kind === 'work') {
          r.scheduled++;
          if (came) r.present++;
          else if (day < today) { r.absent++; r.absentDays.push(day); }
        } else if (kind === 'leave') { r.leave++; r.leaveDays.push(day); if (came) { r.extra++; r.extraDays.push(day); } }
        else { r.off++; if (came) { r.extra++; r.extraDays.push(day); } }
        let open = null, late = 0;
        for (const e of es) {
          if (e.face === 'mismatch') r.faceBad++;
          if (e.type === 'in') { if (!open) open = e; late = Math.max(late, e.late || 0); }
          else if (open) { r.mins += (e.ts - open.ts) / 60000; open = null; }
        }
        if (late > 0 && kind === 'work') { r.lateN++; r.lateM += late; }
        // เวลาที่ใช้จัดอันดับโบนัส: การเข้างานครั้งแรกของวันที่ต้องทำงาน
        const first = es.find(e => e.type === 'in');
        const shift = first && (first.shift || s.shift);
        if (kind === 'work' && shift && isHm(shift)) { r.days++; r.earlySum += this.earlyMin(shift, day, first.ts); }
      }
      // ชั่วโมงของคู่เข้า-ออกที่ออกหลังวันสุดท้ายของช่วงยังนับในวันเข้างาน (บันทึกใน day ของวันเข้า)
      r.mins = Math.round(r.mins);
      if (r.scheduled || r.present || r.extra || r.leave) rows.push(r);
    }
    for (const r of rows) {
      r.avg = r.days ? Math.round(r.earlySum / r.days * 10) / 10 : null;
      delete r.earlySum;
      r.noLate = r.present > 0 && r.lateN === 0;
      r.noAbsent = r.scheduled > 0 && r.absent === 0;
    }
    // อันดับคิดจากเวลาอย่างเดียว: มาก่อนเวลากะเฉลี่ยมากสุดขึ้นก่อน คนที่ไม่มีเวลาให้คิดอยู่ท้ายตาราง
    rows.sort((a, b) => (b.avg !== null) - (a.avg !== null) || (b.avg ?? 0) - (a.avg ?? 0) || a.name.localeCompare(b.name, 'th'));
    return rows;
  }

  /* ----- สรุปใครมา ใครยังไม่มา ส่งเข้า LINE ตามเวลาที่ตั้ง ----- */
  thDateText(day) {
    const [y, m, d] = day.split('-').map(Number);
    return `${TH_DAY[this.weekday(day)]} ${d} ${TH_MON[m - 1]} ${y + 543}`;
  }
  // ข้อมูลสรุปของวันนี้ ใช้ทั้งข้อความและการ์ด
  async summaryData(now) {
    const today = this.dayOf(now);
    const offs = await this.offsMap(today, today);
    const d = { today, now, closed: offs.get('*|' + today) === 'off', came: [], wait: [], notYet: [], away: [], extra: [], faceBad: [] };
    if (d.closed) return d;
    const es = await this.all('SELECT sid,type,ts,late,face,photo FROM punches WHERE day=? ORDER BY ts', today);
    for (const s of (await this.all('SELECT * FROM staff WHERE active=1')).sort((a, b) => a.name.localeCompare(b.name, 'th'))) {
      const mine = es.filter(e => e.sid === s.id);
      const fin = mine.find(e => e.type === 'in');
      const kind = this.dayKind(s, today, offs);
      if (mine.some(e => e.face === 'mismatch')) d.faceBad.push(s.name);
      if (fin) (kind === 'work' ? d.came : d.extra).push({ name: s.name, ts: fin.ts, late: fin.late || 0, photo: fin.photo });
      else if (kind === 'work') {
        const r = { name: s.name, shift: s.shift || '' };
        (s.shift && isHm(s.shift) && this.localTs(today, s.shift) > now ? d.notYet : d.wait).push(r);
      } else d.away.push({ name: s.name, kind: kind === 'leave' ? 'ลา' : 'หยุด' });
    }
    d.came.sort((a, b) => a.ts - b.ts);
    return d;
  }
  async summaryText(now) { return this.summaryTextFrom(await this.summaryData(now)); }
  summaryTextFrom(d) {
    if (d.closed) return `สรุปการเข้างาน ${this.thDateText(d.today)}\nวันนี้ร้านปิด`;
    const total = d.came.length + d.wait.length + d.notYet.length;
    const all = d.came.length && !d.wait.length && !d.notYet.length;
    const lines = [`${all ? 'มาครบทุกคนแล้ว' : 'สรุปการเข้างาน'} ${this.thDateText(d.today)} เวลา ${this.hm(d.now)} น.`, `มาแล้ว ${d.came.length}/${total} คน`];
    const sec = (title, list) => { if (list.length) lines.push('', `${title} (${list.length})`, ...list.map(x => '- ' + x)); };
    const cameT = e => `${e.name} ${this.hm(e.ts)}${e.late > 0 ? ` (สาย ${e.late} น.)` : ''}`;
    sec('ยังไม่มา', d.wait.map(x => x.shift ? `${x.name} (กะ ${x.shift})` : x.name));
    sec('มาแล้ว', d.came.map(cameT));
    sec('ยังไม่ถึงเวลากะ', d.notYet.map(x => `${x.name} (กะ ${x.shift})`));
    sec('หยุด / ลา', d.away.map(x => `${x.name} (${x.kind})`));
    sec('มาทำงานในวันหยุด', d.extra.map(cameT));
    sec('ใบหน้าไม่ตรง ควรตรวจสอบ', d.faceBad);
    return lines.join('\n');
  }

  // สรุปเป็นการ์ดเดียว (Flex bubble) มีรูปวงกลมของคนที่มาแล้ว ส่งครั้งเดียว LINE นับ 1 ข้อความต่อผู้รับ
  async summaryMessages(now, data) {
    const d = data || await this.summaryData(now);
    const text = this.summaryTextFrom(d);
    const origin = this.cfg('origin');
    if (!this.settings().summaryPhotos || !origin) return [{ type: 'text', text }];
    return [{ type: 'flex', altText: text.slice(0, 380), contents: this.summaryCard(d, origin) }];
  }
  summaryCard(d, origin) {
    const BLUE = '#1240E0', RED = '#C1121F', INK = '#111827', MUTE = '#6B7280', PALE = '#EEF2FF';
    const T = (text, o = {}) => ({ type: 'text', text: String(text || '-').slice(0, 300), ...o });
    const stat = (n, label, color = '#FFFFFF') => ({ type: 'box', layout: 'vertical', flex: 1, contents: [
      T(String(n), { size: 'xxl', weight: 'bold', color }), T(label, { size: 'xs', color: '#C9D4FF' })] });
    const header = { type: 'box', layout: 'vertical', backgroundColor: BLUE, paddingAll: '18px', contents: [
      T(!d.closed && d.came.length && !d.wait.length && !d.notYet.length ? 'มาครบทุกคนแล้ว' : 'สรุปการเข้างาน', { color: '#FFFFFF', weight: 'bold', size: 'lg' }),
      T(`${this.thDateText(d.today)} · ${this.hm(d.now)} น.`, { color: '#C9D4FF', size: 'sm' }),
    ] };
    if (d.closed) {
      header.contents.push(T('วันนี้ร้านปิด', { color: '#FFFFFF', size: 'md', margin: 'lg', weight: 'bold' }));
      return { type: 'bubble', size: 'mega', header, body: { type: 'box', layout: 'vertical', contents: [T('ไม่มีการลงเวลา', { color: MUTE, size: 'sm' })] } };
    }
    const lateN = d.came.filter(e => e.late > 0).length;
    header.contents.push({ type: 'box', layout: 'horizontal', margin: 'lg', contents: [
      stat(`${d.came.length}/${d.came.length + d.wait.length + d.notYet.length}`, 'มาแล้ว'),
      stat(lateN, 'มาสาย', lateN ? '#FFD1D6' : '#FFFFFF'),
      stat(d.wait.length, 'ยังไม่มา', d.wait.length ? '#FFD1D6' : '#FFFFFF'),
    ] });
    const photoUrl = e => `${origin}/photo/${encodeURIComponent(e.photo)}.jpg`;
    const avatar = e => e.photo
      ? { type: 'box', layout: 'vertical', width: '44px', height: '44px', cornerRadius: '22px', flex: 0,
          contents: [{ type: 'image', url: photoUrl(e), size: 'full', aspectMode: 'cover', aspectRatio: '1:1' }] }
      : { type: 'box', layout: 'vertical', width: '44px', height: '44px', cornerRadius: '22px', flex: 0, backgroundColor: PALE, justifyContent: 'center',
          contents: [T(String(e.name || '?').trim().charAt(0) || '?', { align: 'center', color: BLUE, weight: 'bold' })] };
    const badge = (t, fg, bg) => ({ type: 'box', layout: 'vertical', flex: 0, backgroundColor: bg, cornerRadius: '12px',
      paddingStart: '8px', paddingEnd: '8px', paddingTop: '2px', paddingBottom: '2px', contents: [T(t, { size: 'xxs', color: fg, weight: 'bold' })] });
    const row = e => {
      const r = { type: 'box', layout: 'horizontal', spacing: 'md', alignItems: 'center', contents: [avatar(e),
        { type: 'box', layout: 'vertical', flex: 1, contents: [T(e.name, { weight: 'bold', size: 'sm', color: INK }), T(`มา ${this.hm(e.ts)} น.`, { size: 'xs', color: MUTE })] }] };
      if (e.late > 0) r.contents.push(badge(`สาย ${e.late} น.`, RED, '#FDE8EA'));
      if (e.photo) r.action = { type: 'uri', label: 'ดูรูป', uri: photoUrl(e) };
      return r;
    };
    const title = (t, color = INK) => T(t, { weight: 'bold', size: 'sm', color, margin: 'lg' });
    const body = [];
    if (d.wait.length) {
      body.push(title(`ยังไม่มา (${d.wait.length})`, RED));
      body.push(T(d.wait.map(x => x.shift ? `${x.name} (กะ ${x.shift})` : x.name).join(' · '), { size: 'sm', color: INK, wrap: true }));
    }
    body.push(title(`มาแล้ว (${d.came.length})`, BLUE));
    if (d.came.length) {
      const show = d.came.slice(0, 20);
      body.push({ type: 'box', layout: 'vertical', spacing: 'md', margin: 'md', contents: show.map(row) });
      if (d.came.length > show.length) body.push(T(`และอีก ${d.came.length - show.length} คน`, { size: 'xs', color: MUTE }));
    } else body.push(T('ยังไม่มีใครลงเวลา', { size: 'sm', color: MUTE }));
    const line = (t, list) => { if (list.length) { body.push(title(`${t} (${list.length})`, MUTE)); body.push(T(list.join(' · '), { size: 'sm', color: INK, wrap: true })); } };
    line('ยังไม่ถึงเวลากะ', d.notYet.map(x => `${x.name} (${x.shift})`));
    line('หยุด / ลา', d.away.map(x => `${x.name} (${x.kind})`));
    line('มาทำงานในวันหยุด', d.extra.map(x => `${x.name} ${this.hm(x.ts)}`));
    if (d.faceBad.length) { body.push(title(`ใบหน้าไม่ตรง ควรตรวจสอบ (${d.faceBad.length})`, RED)); body.push(T(d.faceBad.join(' · '), { size: 'sm', color: RED, wrap: true })); }
    body[0].margin = 'none';
    return {
      type: 'bubble', size: 'mega', header,
      body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '18px', contents: body },
      footer: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: [
        { type: 'button', style: 'primary', color: BLUE, height: 'sm', action: { type: 'uri', label: 'ดูรูปทั้งหมด', uri: `${origin}/#admin` } }] },
    };
  }

  nextSummary(now) {
    let next = null;
    for (const day of [this.dayOf(now), this.dayOf(now + 864e5)]) {
      for (const t of this.summaryTimes()) {
        const ts = this.localTs(day, t);
        if (ts > now && (next === null || ts < next)) next = ts;
      }
    }
    return next;
  }
  // Cron เรียกทุกนาที: ถ้าถึงรอบส่งสรุปแล้วและยังไม่ได้ส่ง ให้ส่ง (ไม่ส่งย้อนหลังเกิน 30 นาที)
  // ลบรูปที่เก่ากว่าที่ตั้งไว้ (ทำวันละครั้ง) ข้อมูลเวลาเข้างานยังอยู่ครบ แค่ไม่มีรูป
  async cleanupPhotos(now) {
    const days = this.settings().photoDays;
    if (!days) return 0;
    const cutoff = now - days * 864e5;
    await this.run('UPDATE punches SET photo=NULL WHERE photo IS NOT NULL AND ts<?', cutoff);
    const r = await this.db.prepare('DELETE FROM photos WHERE created<?').bind(cutoff).run();
    return (r.meta && r.meta.changes) || 0;
  }
  // ทุกคนที่ต้องทำงานวันนี้ลงเวลาครบแล้ว → ส่งสรุปทันที และไม่ส่งรอบตามเวลาของวันนี้อีก
  async summaryIfAllIn(now) {
    const today = this.dayOf(now);
    if (this.cfg('summaryDone') === today) return;
    const d = await this.summaryData(now);
    if (d.closed || !d.came.length || d.wait.length || d.notYet.length) return;
    await this.setCfg('summaryDone', today);
    try { await this.linePush(await this.summaryMessages(now, d)); }
    catch (e) { await this.setCfg('summaryDone', null); throw e; } // ส่งไม่สำเร็จ ให้รอบตามเวลายังส่งได้
  }
  /* ----- อันดับมาเร็วประจำสัปดาห์ ----- */
  weeklyCfg() { return { on: this.cfg('weeklyOn', '1') === '1', day: +this.cfg('weeklyDay', '1'), time: this.cfg('weeklyTime', '08:30') }; }
  // 7 วันล่าสุดที่จบเมื่อวาน (ส่งวันจันทร์ = จันทร์–อาทิตย์ที่ผ่านมา)
  async weeklyData(now) {
    const to = this.addDays(this.dayOf(now), -1), from = this.addDays(to, -6);
    const offs = await this.offsMap(from, to);
    const ins = await this.all("SELECT sid,ts,day,late,photo,shift FROM punches WHERE type='in' AND day>=? AND day<=? ORDER BY ts", from, to);
    const rows = [];
    for (const s of await this.all('SELECT * FROM staff WHERE active=1')) {
      const first = new Map();
      for (const e of ins) if (e.sid === s.id && !first.has(e.day)) first.set(e.day, e);
      if (!first.size) continue;
      let sum = 0, n = 0, late = 0, photo = null, best = null;
      for (const [day, e] of first) {
        if (e.late > 0) late++;
        if (e.photo) photo = e.photo;
        const shift = e.shift || s.shift;
        if (shift && isHm(shift)) {
          const early = this.earlyMin(shift, day, e.ts);
          sum += early; n++;
          if (best === null || early > best) best = early;
        }
      }
      let absent = 0;
      for (let d = from; d <= to; d = this.addDays(d, 1)) if (this.dayKind(s, d, offs) === 'work' && !first.has(d) && (!s.created || d >= this.dayOf(s.created))) absent++;
      rows.push({ name: s.name, days: first.size, late, absent, photo, avg: n ? Math.round(sum / n) : null, best });
    }
    // อันดับ: เรียงตามเวลาที่มาก่อนเวลากะเฉลี่ย (มาเร็วสุดขึ้นก่อน) ไม่ขึ้นกับจำนวนวัน
    rows.sort((a, b) => (b.avg !== null) - (a.avg !== null) || (b.avg ?? 0) - (a.avg ?? 0) || a.name.localeCompare(b.name, 'th'));
    return { from, to, rows };
  }
  weeklyRange(w) {
    const f = (k, y) => { const [Y, M, D] = k.split('-').map(Number); return `${D} ${TH_MON[M - 1]}${y ? ' ' + (Y + 543) : ''}`; };
    return `${f(w.from)} – ${f(w.to, true)}`;
  }
  earlyText(m) { return m === null ? 'ไม่มีเวลากะ' : m > 0 ? `เร็วเฉลี่ย ${m} น.` : m < 0 ? `สายเฉลี่ย ${-m} น.` : 'ตรงเวลา'; }
  weeklyText(w) {
    const L = [`อันดับมาเร็วประจำสัปดาห์`, this.weeklyRange(w), ''];
    if (!w.rows.length) L.push('สัปดาห์นี้ไม่มีการลงเวลา');
    w.rows.forEach((r, i) => L.push(`${i + 1}. ${r.name} · ${this.earlyText(r.avg)} · มา ${r.days} วัน${r.late ? ` · สาย ${r.late}` : ''}${r.absent ? ` · ขาด ${r.absent}` : ''}`));
    return L.join('\n');
  }
  async weeklyMessages(now) {
    const w = await this.weeklyData(now);
    const text = this.weeklyText(w);
    const origin = this.cfg('origin');
    if (!origin) return [{ type: 'text', text }];
    return [{ type: 'flex', altText: text.slice(0, 380), contents: this.weeklyCard(w, origin) }];
  }
  weeklyCard(w, origin) {
    const INK = '#111827', MUTE = '#6B7280', RED = '#C1121F', GREEN = '#0F9D58';
    const MEDAL = [{ c: '#F5B301', bg: '#FFF6D6', t: 'ที่ 1' }, { c: '#9AA4B2', bg: '#F1F3F6', t: 'ที่ 2' }, { c: '#C77B3B', bg: '#FBEBDD', t: 'ที่ 3' }];
    const T = (text, o = {}) => ({ type: 'text', text: String(text ?? '-').slice(0, 200) || '-', ...o });
    const pic = (r, size, ring) => {
      const inner = r.photo
        ? [{ type: 'image', url: `${origin}/photo/${encodeURIComponent(r.photo)}.jpg`, size: 'full', aspectMode: 'cover', aspectRatio: '1:1' }]
        : [T(String(r.name).trim().charAt(0) || '?', { align: 'center', gravity: 'center', color: '#1240E0', weight: 'bold', size: 'xl' })];
      return { type: 'box', layout: 'vertical', width: size, height: size, cornerRadius: '999px', borderWidth: ring ? '3px' : '0px', borderColor: ring || '#FFFFFF',
        backgroundColor: '#EEF2FF', justifyContent: 'center', flex: 0, contents: inner };
    };
    const header = { type: 'box', layout: 'vertical', paddingAll: '20px',
      background: { type: 'linearGradient', angle: '135deg', startColor: '#0B2BB8', endColor: '#1E6BFF' }, contents: [
        T('อันดับมาเร็วประจำสัปดาห์', { color: '#FFFFFF', weight: 'bold', size: 'xl' }),
        T(this.weeklyRange(w), { color: '#CFE0FF', size: 'sm', margin: 'xs' }),
      ] };
    const r = w.rows;
    if (!r.length) return { type: 'bubble', size: 'mega', header, body: { type: 'box', layout: 'vertical', paddingAll: '20px', contents: [T('สัปดาห์นี้ไม่มีการลงเวลา', { color: MUTE })] } };
    const totLate = r.reduce((s, x) => s + x.late, 0), perfect = r.filter(x => !x.late && !x.absent).length;
    header.contents.push({ type: 'box', layout: 'horizontal', margin: 'lg', contents: [
      { type: 'box', layout: 'vertical', flex: 1, contents: [T(String(perfect), { color: '#FFFFFF', size: 'xxl', weight: 'bold' }), T('ไม่สายไม่ขาด', { color: '#CFE0FF', size: 'xs' })] },
      { type: 'box', layout: 'vertical', flex: 1, contents: [T(String(totLate), { color: totLate ? '#FFD1D6' : '#FFFFFF', size: 'xxl', weight: 'bold' }), T('มาสายรวม (ครั้ง)', { color: '#CFE0FF', size: 'xs' })] },
      { type: 'box', layout: 'vertical', flex: 1, contents: [T(String(r.length), { color: '#FFFFFF', size: 'xxl', weight: 'bold' }), T('คนที่มาทำงาน', { color: '#CFE0FF', size: 'xs' })] },
    ] });
    const top = r.slice(0, 3);
    const podium = top.map((x, i) => ({ type: 'box', layout: 'vertical', flex: 1, alignItems: 'center', spacing: 'xs', paddingAll: '10px',
      backgroundColor: MEDAL[i].bg, cornerRadius: '14px', contents: [
        T(MEDAL[i].t, { size: 'xs', weight: 'bold', color: MEDAL[i].c, align: 'center' }),
        pic(x, i === 0 ? '72px' : '60px', MEDAL[i].c),
        T(x.name, { size: 'sm', weight: 'bold', color: INK, align: 'center', margin: 'sm', wrap: true, maxLines: 2 }),
        T(this.earlyText(x.avg), { size: 'xxs', color: x.avg !== null && x.avg < 0 ? RED : GREEN, align: 'center', weight: 'bold', wrap: true }),
        T(`มา ${x.days} วัน${x.late ? ` · สาย ${x.late}` : ''}`, { size: 'xxs', color: MUTE, align: 'center', wrap: true }),
      ] }));
    // ที่ 1 อยู่กลาง ที่ 2 ซ้าย ที่ 3 ขวา แบบแท่นรับรางวัล
    const order = podium.length === 3 ? [podium[1], podium[0], podium[2]] : podium;
    const body = [{ type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'flex-end', contents: order }];
    const rest = r.slice(3, 20);
    if (rest.length) {
      body.push({ type: 'separator', margin: 'lg' });
      body.push({ type: 'box', layout: 'vertical', spacing: 'md', margin: 'lg', contents: rest.map((x, i) => ({ type: 'box', layout: 'horizontal', spacing: 'md', alignItems: 'center', contents: [
        T(String(i + 4), { size: 'sm', weight: 'bold', color: MUTE, flex: 0 }),
        pic(x, '36px', null),
        { type: 'box', layout: 'vertical', flex: 1, contents: [T(x.name, { size: 'sm', weight: 'bold', color: INK }),
          T(`มา ${x.days} วัน${x.late ? ` · สาย ${x.late}` : ''}${x.absent ? ` · ขาด ${x.absent}` : ''}`, { size: 'xxs', color: MUTE })] },
        T(this.earlyText(x.avg), { size: 'xs', weight: 'bold', color: x.avg !== null && x.avg < 0 ? RED : GREEN, flex: 0 }),
      ] })) });
      if (r.length > 23) body.push(T(`และอีก ${r.length - 23} คน`, { size: 'xs', color: MUTE, margin: 'md' }));
    }
    body.push(T('เรียงตามเวลาที่มาก่อนเวลากะเฉลี่ยทั้งสัปดาห์ · ขอบคุณทุกคนที่ตั้งใจทำงาน', { size: 'xxs', color: MUTE, wrap: true, margin: 'lg' }));
    return { type: 'bubble', size: 'mega', header,
      body: { type: 'box', layout: 'vertical', paddingAll: '16px', contents: body },
      footer: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: [
        { type: 'button', style: 'primary', color: '#1240E0', height: 'sm', action: { type: 'uri', label: 'ดูอันดับโบนัส', uri: `${origin}/#admin` } }] } };
  }

  async cron() {
    await this.init();
    const now = Date.now();
    const today = this.dayOf(now);
    if (this.cfg('lastCleanup') !== today) {
      await this.setCfg('lastCleanup', today);
      try { await this.cleanupPhotos(now); } catch (e) { console.error('cleanup', e); }
    }
    // อันดับประจำสัปดาห์: วันและเวลาที่ตั้ง ครั้งเดียวต่อสัปดาห์
    const wk = this.weeklyCfg();
    if (wk.on && isHm(wk.time) && this.weekday(today) === wk.day && this.cfg('lastWeekly') !== today) {
      const ts = this.localTs(today, wk.time);
      if (now >= ts && now - ts < 30 * 60000) {
        await this.setCfg('lastWeekly', today);
        if (this.env.LINE_CHANNEL_ACCESS_TOKEN && this.cfg('lineTo')) {
          try { await this.linePush(await this.weeklyMessages(now)); } catch (e) { console.error('weekly', e); }
        }
      }
    }
    const due = this.summaryTimes().map(t => ({ t, ts: this.localTs(today, t) })).filter(x => x.ts <= now).pop();
    if (this.cfg('summaryDone') === today) return; // ส่งสรุปตอนมาครบไปแล้ว
    if (!due || now - due.ts > 30 * 60000 || this.cfg('lastSummary') === today + ' ' + due.t) return;
    await this.setCfg('lastSummary', today + ' ' + due.t);
    if (this.env.LINE_CHANNEL_ACCESS_TOKEN && this.cfg('lineTo')) {
      try { await this.linePush(await this.summaryMessages(now)); } catch (e) { console.error('summary', e); }
    }
  }

  /* ----- LINE ----- */
  lineStatus() {
    const exp = +this.cfg('lineCodeExp', '0');
    return {
      configured: !!(this.env.LINE_CHANNEL_ACCESS_TOKEN && this.env.LINE_CHANNEL_SECRET),
      linked: !!this.cfg('lineTo'),
      linkedType: this.cfg('lineToType'),
      code: exp > Date.now() ? this.cfg('lineCode') : null,
      mode: this.settings().lineMode,
      summaryTimes: this.summaryTimes(),
    };
  }

  async linePush(messages) {
    const to = this.cfg('lineTo');
    const token = this.env.LINE_CHANNEL_ACCESS_TOKEN;
    if (!token) throw new HttpError(400, 'ยังไม่ได้ตั้งค่า LINE บน Cloudflare');
    if (!to) throw new HttpError(400, 'ยังไม่ได้เชื่อม LINE ส่งรหัสเชื่อมเข้าแชตของบัญชี LINE ร้านก่อน');
    const r = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ to, messages }),
    });
    if (!r.ok) {
      const t = await r.text();
      console.error('LINE push failed', r.status, t);
      throw new HttpError(502, 'LINE ไม่รับข้อความ (' + r.status + ')');
    }
  }

  async notify(e, origin) {
    const what = e.type === 'in' ? 'เข้างาน' : 'ออกงาน';
    let text = `${what} · ${e.name} · ${this.hm(e.ts)} น.`;
    if (e.late > 0) text += ` · สาย ${e.late} นาที`;
    if (e.src === 'qr') text += ' · สแกนบัตร';
    if (e.face === 'mismatch') text += ' · ใบหน้าไม่ตรง ตรวจสอบด้วย!';
    else if (e.face === 'noface') text += ' · ไม่เห็นใบหน้าในรูป';
    await this.linePush([{ type: 'text', text }]);
  }

  async lineWebhook(req) {
    const secret = this.env.LINE_CHANNEL_SECRET;
    const raw = await req.text();
    if (!secret) return new Response('not configured', { status: 503 });
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)))));
    if (!timingSafeEq(sig, req.headers.get('x-line-signature') || '')) return new Response('bad signature', { status: 401 });

    let data;
    try { data = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }
    const code = this.cfg('lineCode');
    const exp = +this.cfg('lineCodeExp', '0');
    for (const ev of data.events || []) {
      if (ev.type !== 'message' || ev.message?.type !== 'text') continue;
      const txt = String(ev.message.text || '').trim();
      if (!code || Date.now() > exp || !timingSafeEq(txt, code)) continue;
      const src = ev.source || {};
      const to = src.groupId || src.roomId || src.userId;
      if (!to) continue;
      await this.setCfg('lineTo', to);
      await this.setCfg('lineToType', src.type || 'user');
      await this.setCfg('lineCode', null);
      await this.setCfg('lineCodeExp', null);
      if (ev.replyToken && this.env.LINE_CHANNEL_ACCESS_TOKEN) {
        await fetch('https://api.line.me/v2/bot/message/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.env.LINE_CHANNEL_ACCESS_TOKEN },
          body: JSON.stringify({ replyToken: ev.replyToken, messages: [{ type: 'text', text: 'เชื่อมระบบลงเวลาเข้างานแล้ว การแจ้งเตือนลงเวลาและสรุปประจำวันจะส่งมาที่แชตนี้' }] }),
        }).catch(() => {});
      }
    }
    return new Response('ok');
  }
}
