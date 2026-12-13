// ระบบลงเวลาเข้างาน: หน้าลงเวลา + หลังบ้าน + ส่งรูปเข้า LINE
// ข้อมูลทั้งหมดอยู่ใน Durable Object ตัวเดียว (SQLite) ชื่อ "main"
import { DurableObject } from 'cloudflare:workers';
import PAGE from './page.html';

const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return new Response(PAGE, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SEC_HEADERS },
      });
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/photo/') || url.pathname === '/line/webhook') {
      const stub = env.STORE.get(env.STORE.idFromName('main'));
      return stub.fetch(req);
    }
    return new Response('Not found', { status: 404 });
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

/* ---------------- Durable Object ---------------- */

export class ClockStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS staff (id TEXT PRIMARY KEY, name TEXT NOT NULL, pin TEXT, shift TEXT,
        active INTEGER NOT NULL DEFAULT 1, created INTEGER, fails INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS punches (id TEXT PRIMARY KEY, sid TEXT NOT NULL, name TEXT, type TEXT NOT NULL,
        ts INTEGER NOT NULL, day TEXT NOT NULL, late INTEGER NOT NULL DEFAULT 0, src TEXT, photo TEXT);
      CREATE INDEX IF NOT EXISTS punches_day ON punches(day);
      CREATE INDEX IF NOT EXISTS punches_sid ON punches(sid, ts);
      CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, data BLOB NOT NULL, created INTEGER);
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT, token TEXT NOT NULL, created INTEGER, last INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS offs (sid TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(sid, day));
      CREATE TABLE IF NOT EXISTS faces (id TEXT PRIMARY KEY, sid TEXT NOT NULL, d TEXT NOT NULL, created INTEGER, src TEXT);
      CREATE INDEX IF NOT EXISTS faces_sid ON faces(sid);
    `);
    // คอลัมน์ที่เพิ่มทีหลัง (ฐานข้อมูลเดิมยังไม่มี)
    const cols = t => this.sql.exec(`PRAGMA table_info(${t})`).toArray().map(c => c.name);
    if (!cols('staff').includes('offdays')) this.sql.exec("ALTER TABLE staff ADD COLUMN offdays TEXT NOT NULL DEFAULT ''");
    const pc = cols('punches');
    if (!pc.includes('face')) this.sql.exec('ALTER TABLE punches ADD COLUMN face TEXT');
    if (!pc.includes('face_d')) this.sql.exec('ALTER TABLE punches ADD COLUMN face_d REAL');
    this.alarmChecked = false;
  }

  /* ----- small data helpers ----- */
  cfg(k, d = null) {
    const r = this.sql.exec('SELECT v FROM config WHERE k=?', k).toArray()[0];
    return r ? r.v : d;
  }
  setCfg(k, v) {
    if (v === null || v === undefined) this.sql.exec('DELETE FROM config WHERE k=?', k);
    else this.sql.exec('INSERT INTO config(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v));
  }
  settings() {
    return {
      grace: +this.cfg('grace', '5') || 0,
      requirePhoto: this.cfg('requirePhoto', '1') === '1',
      qrPin: this.cfg('qrPin', '0') === '1',
      lineMode: this.cfg('lineMode', 'all'),
      faceMode: this.cfg('faceMode', 'flag'),
      faceLevel: this.cfg('faceLevel', 'normal'),
      summaryTimes: this.summaryTimes(),
      bonus: this.bonusWeights(),
    };
  }
  summaryTimes() { return (this.cfg('summaryTimes', '') || '').split(',').filter(isHm).sort(); }
  bonusWeights() {
    const d = { base: 100, late: 5, absent: 20, leave: 0, extra: 0 };
    try { return { ...d, ...JSON.parse(this.cfg('bonus', '{}')) }; } catch { return d; }
  }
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
  offsMap(from, to) {
    const m = new Map();
    for (const r of this.sql.exec('SELECT sid,day,kind FROM offs WHERE day>=? AND day<=?', from, to).toArray()) m.set(r.sid + '|' + r.day, r.kind);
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
  staffRow(id) { return this.sql.exec('SELECT * FROM staff WHERE id=?', id).toArray()[0] || null; }
  async pinHash(pin) {
    let salt = this.cfg('pinSalt');
    if (!salt) { salt = randHex(16); this.setCfg('pinSalt', salt); }
    return sha256(salt + ':' + pin);
  }
  openIn(sid, now) {
    const last = this.sql.exec('SELECT * FROM punches WHERE sid=? ORDER BY ts DESC LIMIT 1', sid).toArray()[0];
    return last && last.type === 'in' && now - last.ts < OPEN_MS ? last : null;
  }
  lateMin(s, ts, day) {
    if (!s.shift || !isHm(s.shift)) return 0;
    const had = this.sql.exec("SELECT 1 FROM punches WHERE sid=? AND day=? AND type='in' LIMIT 1", s.id, day).toArray().length;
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
    const r = this.sql.exec('SELECT expires FROM sessions WHERE token=?', th).toArray()[0];
    return !!r && r.expires > Date.now();
  }
  async isDevice(req) {
    const tok = req.headers.get('x-device') || '';
    if (!tok) return false;
    const th = await sha256(tok);
    const r = this.sql.exec('SELECT id FROM devices WHERE token=?', th).toArray()[0];
    if (r) this.sql.exec('UPDATE devices SET last=? WHERE id=?', Date.now(), r.id);
    return !!r;
  }
  async newSession() {
    const tok = randHex(32);
    this.sql.exec('DELETE FROM sessions WHERE expires<?', Date.now());
    this.sql.exec('INSERT INTO sessions(token,expires) VALUES(?,?)', await sha256(tok), Date.now() + SESSION_MS);
    return tok;
  }

  /* ----- router ----- */
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (!this.alarmChecked) {
      this.alarmChecked = true;
      if (this.summaryTimes().length && !(await this.ctx.storage.getAlarm())) await this.scheduleSummary();
    }
    try {
      if (p.startsWith('/photo/')) return this.photo(p);
      if (p === '/line/webhook' && req.method === 'POST') return await this.lineWebhook(req);

      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
      const admin = await this.isAdmin(req);

      if (p === '/api/state' && req.method === 'GET') {
        if (!this.cfg('adminHash')) return json({ setup: true });
        const device = admin || (await this.isDevice(req));
        if (!device) return json({ need: 'device', admin }, 401);
        return json(this.state(admin));
      }
      if (p === '/api/setup' && req.method === 'POST') return await this.setup(body);
      if (p === '/api/login' && req.method === 'POST') return await this.login(body);
      if (p === '/api/logout' && req.method === 'POST') {
        const h = req.headers.get('authorization') || '';
        if (h.startsWith('Bearer ')) this.sql.exec('DELETE FROM sessions WHERE token=?', await sha256(h.slice(7)));
        return json({ ok: true });
      }

      if (p === '/api/pin' || p === '/api/punch') {
        if (!(admin || (await this.isDevice(req)))) throw new HttpError(401, 'เครื่องนี้ยังไม่ได้ตั้งเป็นเครื่องลงเวลา');
        if (p === '/api/pin') return json(await this.checkPin(body));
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

  state(admin) {
    const now = Date.now();
    const today = this.dayOf(now);
    const yday = this.dayOf(now - 864e5);
    const offs = this.offsMap(today, today);
    const faceN = new Map(this.sql.exec('SELECT sid, COUNT(*) AS n FROM faces GROUP BY sid').toArray().map(r => [r.sid, r.n]));
    const staffRows = this.sql.exec('SELECT * FROM staff').toArray();
    const staff = staffRows.map(s => ({
      id: s.id, name: s.name, shift: s.shift || '', active: !!s.active, hasPin: !!s.pin,
      offdays: String(s.offdays || '').split(',').filter(Boolean).map(Number),
      faces: faceN.get(s.id) || 0, today: this.dayKind(s, today, offs),
    }));
    const punches = this.sql.exec('SELECT id,sid,name,type,ts,day,late,src,photo,face FROM punches WHERE day IN (?,?) OR ts>? ORDER BY ts',
      today, yday, now - OPEN_MS).toArray();
    const s = this.settings();
    return {
      admin, now, today, staff, punches,
      settings: admin ? s : { grace: s.grace, requirePhoto: s.requirePhoto, qrPin: s.qrPin, faceMode: s.faceMode },
    };
  }

  async setup(body) {
    if (this.cfg('adminHash')) throw new HttpError(409, 'ตั้งรหัสผ่านผู้ดูแลไปแล้ว');
    const pw = String(body.password || '');
    if (pw.length < 6) throw new HttpError(400, 'รหัสผ่านต้องยาวอย่างน้อย 6 ตัว');
    const salt = randHex(16);
    this.setCfg('adminSalt', salt);
    this.setCfg('adminHash', await pbkdf2(pw, salt));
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
      if (f >= 5) { this.setCfg('adminLock', now + 5 * 60000); this.setCfg('adminFails', 0); }
      else this.setCfg('adminFails', f);
      throw new HttpError(403, 'รหัสผ่านไม่ถูกต้อง');
    }
    this.setCfg('adminFails', 0);
    return json({ ok: true, token: await this.newSession() });
  }

  async verifyStaffPin(s, pin) {
    const now = Date.now();
    if (now < s.lock_until) throw new HttpError(429, `ใส่ PIN ผิดหลายครั้ง ลองใหม่ใน ${Math.ceil((s.lock_until - now) / 1000)} วินาที`);
    if (!s.pin) throw new HttpError(400, 'ยังไม่ได้ตั้ง PIN ให้พนักงานคนนี้ ให้ผู้ดูแลตั้งในแท็บพนักงาน');
    if (timingSafeEq(await this.pinHash(String(pin || '')), s.pin)) {
      this.sql.exec('UPDATE staff SET fails=0 WHERE id=?', s.id);
      return;
    }
    const f = s.fails + 1;
    if (f >= 5) this.sql.exec('UPDATE staff SET fails=0, lock_until=? WHERE id=?', now + 30000, s.id);
    else this.sql.exec('UPDATE staff SET fails=? WHERE id=?', f, s.id);
    throw new HttpError(403, 'PIN ไม่ถูกต้อง');
  }

  async checkPin(body) {
    const s = this.staffRow(String(body.sid || ''));
    if (!s || !s.active) throw new HttpError(404, 'ไม่พบพนักงาน');
    await this.verifyStaffPin(s, body.pin);
    return { ok: true };
  }

  async punch(body, origin) {
    const s = this.staffRow(String(body.sid || ''));
    if (!s || !s.active) throw new HttpError(404, 'ไม่พบพนักงาน');
    const type = body.type === 'out' ? 'out' : 'in';
    const via = body.via === 'qr' ? 'qr' : 'pin';
    const st = this.settings();
    if (via === 'pin' || st.qrPin) await this.verifyStaffPin(s, body.pin);

    let bin = null;
    if (body.photo) {
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.photo));
      if (!m) throw new HttpError(400, 'รูปไม่ถูกต้อง');
      bin = Uint8Array.from(atob(m[1]), c => c.charCodeAt(0));
      if (bin.length > PHOTO_MAX) throw new HttpError(413, 'รูปใหญ่เกินไป');
    } else if (st.requirePhoto) {
      throw new HttpError(400, 'ต้องถ่ายรูปก่อนลงเวลา');
    }

    // เทียบใบหน้ากับที่ลงทะเบียนไว้ (หน้าเว็บคำนวณลายใบหน้าจากรูป เซิร์ฟเวอร์เป็นคนตัดสิน)
    const fc = this.faceCheck(s, !!bin, body.face, st);
    if (st.faceMode === 'block' && (fc.face === 'mismatch' || fc.face === 'noface')) {
      throw new HttpError(422, fc.face === 'noface' ? 'ไม่เห็นใบหน้าในรูป ถ่ายใหม่ให้เห็นหน้าชัดๆ' : `ใบหน้าไม่ตรงกับ ${s.name} ลองถ่ายใหม่อีกครั้ง`, { face: fc.face });
    }
    let photoId = null;
    if (bin) {
      photoId = randId();
      this.sql.exec('INSERT INTO photos(id,data,created) VALUES(?,?,?)', photoId, bin.buffer, Date.now());
    }

    const now = Date.now();
    let day = this.dayOf(now);
    let late = 0;
    if (type === 'out') {
      const o = this.openIn(s.id, now);
      if (o) day = o.day;
    } else late = this.lateMin(s, now, day);
    const e = { id: randId(), sid: s.id, name: s.name, type, ts: now, day, late, src: via, photo: photoId, face: fc.face };
    this.sql.exec('INSERT INTO punches(id,sid,name,type,ts,day,late,src,photo,face,face_d) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      e.id, e.sid, e.name, e.type, e.ts, e.day, e.late, e.src, e.photo, e.face, fc.d);

    if (this.env.LINE_CHANNEL_ACCESS_TOKEN && this.cfg('lineTo') && this.shouldNotify(e, st.lineMode)) this.ctx.waitUntil(this.notify(e, origin).catch(err => console.error('line', err)));
    return { ok: true, entry: e };
  }

  /* ----- ใบหน้า ----- */
  faceThreshold(level) { return level === 'strict' ? 0.42 : level === 'loose' ? 0.58 : 0.5; }
  // ผล: off | unenrolled | error | noface | match | mismatch
  faceCheck(s, hasPhoto, face, st) {
    if (st.faceMode === 'off' || !hasPhoto) return { face: null, d: null };
    const saved = this.sql.exec('SELECT d FROM faces WHERE sid=?', s.id).toArray();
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

  photo(p) {
    const id = p.slice(7).replace(/\.jpg$/, '');
    if (!/^[A-Za-z0-9]{20}$/.test(id)) return new Response('Not found', { status: 404 });
    const r = this.sql.exec('SELECT data FROM photos WHERE id=?', id).toArray()[0];
    if (!r) return new Response('Not found', { status: 404 });
    return new Response(r.data, {
      headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', ...SEC_HEADERS },
    });
  }

  /* ----- admin ----- */
  async adminApi(path, method, body, url) {
    if (path === 'report' && method === 'GET') {
      const m = url.searchParams.get('month') || '';
      if (!/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, 'เดือนไม่ถูกต้อง');
      return {
        punches: this.sql.exec('SELECT id,sid,name,type,ts,day,late,src,photo,face FROM punches WHERE day>=? AND day<=? ORDER BY ts',
          m + '-01', m + '-31').toArray(),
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
      const old = body.id ? this.staffRow(String(body.id)) : null;
      const offdays = Array.isArray(body.offdays)
        ? [...new Set(body.offdays.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort().join(',')
        : (old ? old.offdays || '' : '');
      if (old) {
        if (pin) this.sql.exec('UPDATE staff SET name=?,shift=?,active=?,offdays=?,pin=?,fails=0,lock_until=0 WHERE id=?', name, shift, active, offdays, await this.pinHash(pin), old.id);
        else this.sql.exec('UPDATE staff SET name=?,shift=?,active=?,offdays=? WHERE id=?', name, shift, active, offdays, old.id);
        return { ok: true, id: old.id };
      }
      if (!pin) throw new HttpError(400, 'พนักงานใหม่ต้องตั้ง PIN');
      const id = randId();
      this.sql.exec('INSERT INTO staff(id,name,pin,shift,active,created,offdays) VALUES(?,?,?,?,?,?,?)', id, name, await this.pinHash(pin), shift, active, Date.now(), offdays);
      return { ok: true, id };
    }

    if (path === 'settings' && method === 'POST') {
      // บันทึกเฉพาะค่าที่ส่งมา ค่าอื่นคงเดิม
      if ('grace' in body) this.setCfg('grace', Math.max(0, Math.min(120, Math.round(+body.grace || 0))));
      if ('requirePhoto' in body) this.setCfg('requirePhoto', body.requirePhoto ? '1' : '0');
      if ('qrPin' in body) this.setCfg('qrPin', body.qrPin ? '1' : '0');
      if (['all', 'in', 'late', 'off'].includes(body.lineMode)) this.setCfg('lineMode', body.lineMode);
      if (['off', 'flag', 'block'].includes(body.faceMode)) this.setCfg('faceMode', body.faceMode);
      if (['normal', 'strict', 'loose'].includes(body.faceLevel)) this.setCfg('faceLevel', body.faceLevel);
      if (Array.isArray(body.summaryTimes)) {
        this.setCfg('summaryTimes', [...new Set(body.summaryTimes.filter(isHm))].sort().slice(0, 6).join(','));
        await this.scheduleSummary();
      }
      if (body.bonus && typeof body.bonus === 'object') {
        const b = {};
        for (const k of ['base', 'late', 'absent', 'leave', 'extra']) {
          const v = Number(body.bonus[k]);
          if (isFinite(v)) b[k] = Math.max(-1000, Math.min(1000, Math.round(v * 10) / 10));
        }
        this.setCfg('bonus', JSON.stringify({ ...this.bonusWeights(), ...b }));
      }
      return { ok: true, settings: this.settings() };
    }
    if (path === 'settings' && method === 'GET') return { settings: this.settings() };

    if (path === 'password' && method === 'POST') {
      const pw = String(body.password || '');
      if (pw.length < 6) throw new HttpError(400, 'รหัสผ่านต้องยาวอย่างน้อย 6 ตัว');
      const salt = randHex(16);
      this.setCfg('adminSalt', salt);
      this.setCfg('adminHash', await pbkdf2(pw, salt));
      this.sql.exec('DELETE FROM sessions');
      return { ok: true, token: await this.newSession() };
    }

    if (path === 'manual' && method === 'POST') {
      const s = this.staffRow(String(body.sid || ''));
      if (!s) throw new HttpError(404, 'ไม่พบพนักงาน');
      if (!isDay(body.date) || !isHm(body.time)) throw new HttpError(400, 'วันที่หรือเวลาไม่ถูกต้อง');
      const type = body.type === 'out' ? 'out' : 'in';
      let ts = this.localTs(body.date, body.time);
      if (type === 'out') {
        const firstIn = this.sql.exec("SELECT ts FROM punches WHERE sid=? AND day=? AND type='in' ORDER BY ts LIMIT 1", s.id, body.date).toArray()[0];
        if (firstIn && ts < firstIn.ts) ts += 864e5;
      }
      const late = type === 'in' ? this.lateMin(s, ts, body.date) : 0;
      const id = randId();
      this.sql.exec('INSERT INTO punches(id,sid,name,type,ts,day,late,src,photo) VALUES(?,?,?,?,?,?,?,?,NULL)',
        id, s.id, s.name, type, ts, body.date, late, 'manual');
      return { ok: true };
    }

    if (path === 'delete' && method === 'POST') {
      const r = this.sql.exec('SELECT photo FROM punches WHERE id=?', String(body.id || '')).toArray()[0];
      if (!r) throw new HttpError(404, 'ไม่พบรายการ');
      this.sql.exec('DELETE FROM punches WHERE id=?', String(body.id));
      if (r.photo) this.sql.exec('DELETE FROM photos WHERE id=?', r.photo);
      return { ok: true };
    }

    if (path === 'devices' && method === 'GET') {
      return { devices: this.sql.exec('SELECT id,name,created,last FROM devices ORDER BY created').toArray() };
    }
    if (path === 'device' && method === 'POST') {
      const tok = randHex(32);
      const id = randId();
      this.sql.exec('INSERT INTO devices(id,name,token,created,last) VALUES(?,?,?,?,?)', id, clean(body.name, 40) || 'แท็บเล็ต', await sha256(tok), Date.now(), Date.now());
      return { ok: true, token: tok };
    }
    if (path === 'device-revoke' && method === 'POST') {
      this.sql.exec('DELETE FROM devices WHERE id=?', String(body.id || ''));
      return { ok: true };
    }

    if (path === 'line' && method === 'GET') return { ...this.lineStatus(), summaryNext: await this.ctx.storage.getAlarm() };
    if (path === 'line-code' && method === 'POST') {
      this.setCfg('lineCode', String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)));
      this.setCfg('lineCodeExp', Date.now() + 30 * 60000);
      return this.lineStatus();
    }
    if (path === 'line-unlink' && method === 'POST') {
      this.setCfg('lineTo', null);
      this.setCfg('lineToType', null);
      return this.lineStatus();
    }
    if (path === 'line-test' && method === 'POST') {
      await this.linePush([{ type: 'text', text: 'ทดสอบจากระบบลงเวลาเข้างาน ส่งเข้า LINE ได้แล้ว' }]);
      return { ok: true };
    }
    if (path === 'summary' && method === 'GET') return { text: this.summaryText(Date.now()) };
    if (path === 'summary-send' && method === 'POST') {
      await this.linePush([{ type: 'text', text: this.summaryText(Date.now()) }]);
      return { ok: true };
    }

    /* วันหยุด */
    if (path === 'offs' && method === 'GET') {
      const m = url.searchParams.get('month') || '';
      if (!/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, 'เดือนไม่ถูกต้อง');
      return { offs: this.sql.exec('SELECT sid,day,kind FROM offs WHERE day>=? AND day<=?', m + '-01', m + '-31').toArray() };
    }
    if (path === 'off' && method === 'POST') {
      const sid = String(body.sid || '');
      const day = String(body.day || '');
      if (!isDay(day)) throw new HttpError(400, 'วันที่ไม่ถูกต้อง');
      if (sid !== '*' && !this.staffRow(sid)) throw new HttpError(404, 'ไม่พบพนักงาน');
      const kind = String(body.kind || '');
      const ok = sid === '*' ? ['off'] : ['off', 'leave', 'work'];
      if (!kind) this.sql.exec('DELETE FROM offs WHERE sid=? AND day=?', sid, day);
      else if (ok.includes(kind)) this.sql.exec('INSERT INTO offs(sid,day,kind) VALUES(?,?,?) ON CONFLICT(sid,day) DO UPDATE SET kind=excluded.kind', sid, day, kind);
      else throw new HttpError(400, 'ประเภทวันหยุดไม่ถูกต้อง');
      return { ok: true };
    }

    /* สรุปเพื่อคิดโบนัส */
    if (path === 'bonus' && method === 'GET') {
      const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
      if (!isDay(from) || !isDay(to) || from > to) throw new HttpError(400, 'ช่วงวันที่ไม่ถูกต้อง');
      if (this.addDays(from, 400) < to) throw new HttpError(400, 'เลือกช่วงได้ไม่เกิน 1 ปี');
      return { rows: this.attendance(from, to), bonus: this.bonusWeights(), today: this.dayOf(Date.now()) };
    }

    /* ใบหน้า */
    if (path === 'face' && method === 'POST') {
      const s = this.staffRow(String(body.sid || ''));
      if (!s) throw new HttpError(404, 'ไม่พบพนักงาน');
      const d = validDesc(body.d);
      if (!d) throw new HttpError(400, 'ข้อมูลใบหน้าไม่ถูกต้อง');
      const n = this.sql.exec('SELECT COUNT(*) AS n FROM faces WHERE sid=?', s.id).toArray()[0].n;
      if (n >= 8) throw new HttpError(400, 'ลงทะเบียนได้สูงสุด 8 รูปต่อคน ลบของเดิมก่อน');
      this.sql.exec('INSERT INTO faces(id,sid,d,created,src) VALUES(?,?,?,?,?)', randId(), s.id,
        JSON.stringify(d.map(x => Math.round(x * 1e5) / 1e5)), Date.now(), clean(body.src, 40));
      return { ok: true, faces: n + 1 };
    }
    if (path === 'face-clear' && method === 'POST') {
      this.sql.exec('DELETE FROM faces WHERE sid=?', String(body.sid || ''));
      return { ok: true };
    }
    if (path === 'staff-photos' && method === 'GET') {
      return {
        photos: this.sql.exec('SELECT photo,ts,type,face FROM punches WHERE sid=? AND photo IS NOT NULL ORDER BY ts DESC LIMIT 12',
          url.searchParams.get('sid') || '').toArray(),
      };
    }
    throw new HttpError(404, 'ไม่พบ');
  }

  /* ----- สถิติการมาทำงาน (ใช้กับโบนัส) ----- */
  attendance(from, to) {
    const today = this.dayOf(Date.now());
    const last = to < today ? to : today;
    const offs = this.offsMap(from, to);
    const punches = this.sql.exec('SELECT sid,name,type,ts,day,late,face FROM punches WHERE day>=? AND day<=? ORDER BY ts', from, to).toArray();
    const byKey = new Map();
    for (const e of punches) {
      const k = e.sid + '|' + e.day;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(e);
    }
    const rows = [];
    for (const s of this.sql.exec('SELECT * FROM staff').toArray()) {
      const r = { sid: s.id, name: s.name, active: !!s.active, scheduled: 0, present: 0, absent: 0, leave: 0, off: 0, extra: 0,
        lateN: 0, lateM: 0, mins: 0, faceBad: 0, absentDays: [], leaveDays: [], extraDays: [] };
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
      }
      // ชั่วโมงของคู่เข้า-ออกที่ออกหลังวันสุดท้ายของช่วงยังนับในวันเข้างาน (บันทึกใน day ของวันเข้า)
      r.mins = Math.round(r.mins);
      if (r.scheduled || r.present || r.extra || r.leave) rows.push(r);
    }
    const w = this.bonusWeights();
    for (const r of rows) {
      r.score = Math.round((w.base - r.lateN * w.late - r.absent * w.absent - r.leave * w.leave + r.extra * w.extra) * 10) / 10;
      r.noLate = r.present > 0 && r.lateN === 0;
      r.noAbsent = r.scheduled > 0 && r.absent === 0;
    }
    // คนที่ไม่มีวันต้องทำงานในช่วงนี้อยู่ท้ายตาราง
    rows.sort((a, b) => (b.scheduled > 0) - (a.scheduled > 0) || b.score - a.score || b.present - a.present || a.lateM - b.lateM || a.name.localeCompare(b.name, 'th'));
    return rows;
  }

  /* ----- สรุปใครมา ใครยังไม่มา ส่งเข้า LINE ตามเวลาที่ตั้ง ----- */
  thDateText(day) {
    const [y, m, d] = day.split('-').map(Number);
    return `${TH_DAY[this.weekday(day)]} ${d} ${TH_MON[m - 1]} ${y + 543}`;
  }
  summaryText(now) {
    const today = this.dayOf(now);
    const offs = this.offsMap(today, today);
    if (offs.get('*|' + today) === 'off') return `สรุปการเข้างาน ${this.thDateText(today)}\nวันนี้ร้านปิด`;
    const es = this.sql.exec('SELECT sid,type,ts,late,face FROM punches WHERE day=? ORDER BY ts', today).toArray();
    const came = [], wait = [], notYet = [], away = [], extra = [], faceBad = [];
    for (const s of this.sql.exec('SELECT * FROM staff WHERE active=1').toArray().sort((a, b) => a.name.localeCompare(b.name, 'th'))) {
      const mine = es.filter(e => e.sid === s.id);
      const fin = mine.find(e => e.type === 'in');
      const kind = this.dayKind(s, today, offs);
      if (mine.some(e => e.face === 'mismatch')) faceBad.push(s.name);
      if (fin) {
        const t = `${s.name} ${this.hm(fin.ts)}${fin.late > 0 ? ` (สาย ${fin.late} น.)` : ''}`;
        (kind === 'work' ? came : extra).push(t);
      } else if (kind === 'work') {
        if (s.shift && isHm(s.shift) && this.localTs(today, s.shift) > now) notYet.push(`${s.name} (กะ ${s.shift})`);
        else wait.push(s.shift ? `${s.name} (กะ ${s.shift})` : s.name);
      } else away.push(`${s.name} (${kind === 'leave' ? 'ลา' : 'หยุด'})`);
    }
    const total = came.length + wait.length + notYet.length;
    const lines = [`สรุปการเข้างาน ${this.thDateText(today)} เวลา ${this.hm(now)} น.`, `มาแล้ว ${came.length}/${total} คน`];
    const sec = (title, list) => { if (list.length) lines.push('', `${title} (${list.length})`, ...list.map(x => '- ' + x)); };
    sec('ยังไม่มา', wait);
    sec('มาแล้ว', came);
    sec('ยังไม่ถึงเวลากะ', notYet);
    sec('หยุด / ลา', away);
    sec('มาทำงานในวันหยุด', extra);
    sec('ใบหน้าไม่ตรง ควรตรวจสอบ', faceBad);
    return lines.join('\n');
  }
  async scheduleSummary() {
    const times = this.summaryTimes();
    if (!times.length) { await this.ctx.storage.deleteAlarm(); return null; }
    const now = Date.now();
    let next = null;
    for (const day of [this.dayOf(now), this.dayOf(now + 864e5)]) {
      for (const t of times) {
        const ts = this.localTs(day, t);
        if (ts > now + 1000 && (next === null || ts < next)) next = ts;
      }
    }
    await this.ctx.storage.setAlarm(next);
    return next;
  }
  async alarm() {
    const now = Date.now();
    const today = this.dayOf(now);
    // รอบล่าสุดที่ถึงเวลาแล้ว (ไม่ส่งซ้ำ และไม่ส่งย้อนหลังถ้าช้าเกิน 1 ชั่วโมง)
    const due = this.summaryTimes().map(t => ({ t, ts: this.localTs(today, t) })).filter(x => x.ts <= now + 60000).pop();
    if (due && now - due.ts < 3600e3 && this.cfg('lastSummary') !== today + ' ' + due.t) {
      this.setCfg('lastSummary', today + ' ' + due.t);
      if (this.env.LINE_CHANNEL_ACCESS_TOKEN && this.cfg('lineTo')) {
        try { await this.linePush([{ type: 'text', text: this.summaryText(now) }]); } catch (e) { console.error('summary', e); }
      }
    }
    await this.scheduleSummary();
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
    const messages = [];
    if (e.photo) {
      const u = `${origin}/photo/${e.photo}.jpg`;
      messages.push({ type: 'image', originalContentUrl: u, previewImageUrl: u });
    }
    messages.push({ type: 'text', text });
    await this.linePush(messages);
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
      this.setCfg('lineTo', to);
      this.setCfg('lineToType', src.type || 'user');
      this.setCfg('lineCode', null);
      this.setCfg('lineCodeExp', null);
      if (ev.replyToken && this.env.LINE_CHANNEL_ACCESS_TOKEN) {
        await fetch('https://api.line.me/v2/bot/message/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.env.LINE_CHANNEL_ACCESS_TOKEN },
          body: JSON.stringify({ replyToken: ev.replyToken, messages: [{ type: 'text', text: 'เชื่อมระบบลงเวลาเข้างานแล้ว รูปตอนพนักงานลงเวลาจะส่งมาที่แชตนี้' }] }),
        }).catch(() => {});
      }
    }
    return new Response('ok');
  }
}
