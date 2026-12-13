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
  constructor(status, message) { super(message); this.status = status; }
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
    `);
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
    };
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
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'เกิดข้อผิดพลาดที่เซิร์ฟเวอร์' }, 500);
    }
  }

  state(admin) {
    const now = Date.now();
    const today = this.dayOf(now);
    const yday = this.dayOf(now - 864e5);
    const staff = this.sql.exec('SELECT id,name,shift,active,pin IS NOT NULL AS hasPin FROM staff').toArray()
      .map(s => ({ id: s.id, name: s.name, shift: s.shift || '', active: !!s.active, hasPin: !!s.hasPin }));
    const punches = this.sql.exec('SELECT id,sid,name,type,ts,day,late,src,photo FROM punches WHERE day IN (?,?) OR ts>? ORDER BY ts',
      today, yday, now - OPEN_MS).toArray();
    const s = this.settings();
    return { admin, now, today, staff, punches, settings: { grace: s.grace, requirePhoto: s.requirePhoto, qrPin: s.qrPin } };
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

    let photoId = null;
    if (body.photo) {
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.photo));
      if (!m) throw new HttpError(400, 'รูปไม่ถูกต้อง');
      const bin = Uint8Array.from(atob(m[1]), c => c.charCodeAt(0));
      if (bin.length > PHOTO_MAX) throw new HttpError(413, 'รูปใหญ่เกินไป');
      photoId = randId();
      this.sql.exec('INSERT INTO photos(id,data,created) VALUES(?,?,?)', photoId, bin.buffer, Date.now());
    } else if (st.requirePhoto) {
      throw new HttpError(400, 'ต้องถ่ายรูปก่อนลงเวลา');
    }

    const now = Date.now();
    let day = this.dayOf(now);
    let late = 0;
    if (type === 'out') {
      const o = this.openIn(s.id, now);
      if (o) day = o.day;
    } else late = this.lateMin(s, now, day);
    const e = { id: randId(), sid: s.id, name: s.name, type, ts: now, day, late, src: via, photo: photoId };
    this.sql.exec('INSERT INTO punches(id,sid,name,type,ts,day,late,src,photo) VALUES(?,?,?,?,?,?,?,?,?)',
      e.id, e.sid, e.name, e.type, e.ts, e.day, e.late, e.src, e.photo);

    if (this.env.LINE_CHANNEL_ACCESS_TOKEN && this.cfg('lineTo') && this.shouldNotify(e, st.lineMode)) this.ctx.waitUntil(this.notify(e, origin).catch(err => console.error('line', err)));
    return { ok: true, entry: e };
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
        punches: this.sql.exec('SELECT id,sid,name,type,ts,day,late,src,photo FROM punches WHERE day>=? AND day<=? ORDER BY ts',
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
      if (old) {
        if (pin) this.sql.exec('UPDATE staff SET name=?,shift=?,active=?,pin=?,fails=0,lock_until=0 WHERE id=?', name, shift, active, await this.pinHash(pin), old.id);
        else this.sql.exec('UPDATE staff SET name=?,shift=?,active=? WHERE id=?', name, shift, active, old.id);
        return { ok: true, id: old.id };
      }
      if (!pin) throw new HttpError(400, 'พนักงานใหม่ต้องตั้ง PIN');
      const id = randId();
      this.sql.exec('INSERT INTO staff(id,name,pin,shift,active,created) VALUES(?,?,?,?,?,?)', id, name, await this.pinHash(pin), shift, active, Date.now());
      return { ok: true, id };
    }

    if (path === 'settings' && method === 'POST') {
      this.setCfg('grace', Math.max(0, Math.min(120, Math.round(+body.grace || 0))));
      this.setCfg('requirePhoto', body.requirePhoto ? '1' : '0');
      this.setCfg('qrPin', body.qrPin ? '1' : '0');
      if (['all', 'in', 'late', 'off'].includes(body.lineMode)) this.setCfg('lineMode', body.lineMode);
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

    if (path === 'line' && method === 'GET') return this.lineStatus();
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
    throw new HttpError(404, 'ไม่พบ');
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
