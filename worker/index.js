/* Matze-Backend: Cloudflare Worker + Durable Object (SQLite) + Resend */
import { DurableObject } from 'cloudflare:workers';
import '../assets/js/automation-core.js';

const A = globalThis.BoeAuto;
const ADMIN = new Set(['state', 'saveSettings', 'updateLead', 'sendQuote', 'deleteLead']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin');
    const head = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, Vary: 'Origin', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    const out = (o, status = 200) => Response.json(o, { status, headers: head });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...head, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' } });
    if (req.method !== 'POST') return out({ ok: true, info: 'Matze-Backend läuft.', bereit: !!(env.RESEND_API_KEY && env.ADMIN_PASSWORD && env.TEST_EMAIL) });
    if (origin !== env.ALLOWED_ORIGIN) return out({ ok: false, error: 'Nicht erlaubt.' }, 403);
    let q;
    try {
      const body = await req.text();
      if (body.length > 60000) throw 0;
      q = JSON.parse(body);
      if (!q || typeof q !== 'object') throw 0;
    } catch { return out({ ok: false, error: 'Ungültige Anfrage.' }, 400); }
    const ns = env.LOCAL ? env.CRM : env.CRM.jurisdiction('eu');
    try {
      return out(await ns.get(ns.idFromName('main')).handle(String(q.action), q.data && typeof q.data === 'object' ? q.data : {}, String(q.password || ''), req.headers.get('CF-Connecting-IP') || ''));
    } catch (e) { // z. B. Neustart der Datenbank während einer Bereitstellung
      console.error('CRM', e);
      return out({ ok: false, error: 'Der Server ist gerade nicht erreichbar. Bitte versuchen Sie es in einer Minute erneut.' }, 503);
    }
  }
};

export class Crm extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS leads (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, json TEXT NOT NULL)');
    this.tail = Promise.resolve();
    this.hits = new Map();
    this.engine = A.engine({
      loadSettings: () => {
        const r = this.sql.exec("SELECT v FROM kv WHERE k = 'settings'").toArray()[0];
        return r ? JSON.parse(r.v) : { mail: { testMode: true, testEmail: env.TEST_EMAIL, ownerEmail: env.TEST_EMAIL } };
      },
      saveSettings: (s) => { this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('settings', ?)", JSON.stringify(s)); },
      leads: () => this.sql.exec('SELECT json FROM leads ORDER BY ts').toArray().map((r) => JSON.parse(r.json)),
      saveLead: (l) => { this.sql.exec('INSERT OR REPLACE INTO leads (id, ts, json) VALUES (?, ?, ?)', l.id, l.ts, JSON.stringify(l)); },
      deleteLead: (id) => { this.sql.exec('DELETE FROM leads WHERE id = ?', id); },
      sendMail: (m) => this.send(m),
      now: () => Date.now(),
      stamp: () => {
        const p = {};
        for (const x of new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date())) p[x.type] = x.value;
        return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
      },
      token: () => crypto.randomUUID().replace(/-/g, ''),
      schedule: () => {} // der Wecker wird nach jeder Aktion neu gestellt
    });
  }

  /* Alles nacheinander: Der E-Mail-Versand wartet auf das Netz, ohne Reihenfolge könnten sich Änderungen überschreiben */
  queue(fn) {
    const p = this.tail.then(fn);
    this.tail = p.catch(() => {});
    return p;
  }
  /* Zählt Ereignisse je Schlüssel im Zeitfenster */
  count(key, windowMs, add) {
    const now = Date.now(), list = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    if (add) list.push(now);
    if (list.length) this.hits.set(key, list); else this.hits.delete(key);
    return list.length;
  }
  async isAdmin(pw) {
    const want = this.env.ADMIN_PASSWORD || '';
    if (want.length < 10) throw new Error('ADMIN_PASSWORD fehlt oder ist kürzer als 10 Zeichen.');
    const h = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
    const [a, b] = await Promise.all([h(pw), h(want)]);
    return crypto.subtle.timingSafeEqual(a, b);
  }

  async handle(action, data, pw, ip) {
    try {
      let admin = false;
      if (ADMIN.has(action)) {
        if (this.count('login:' + ip, 900000) >= 10) throw new Error('Zu viele Fehlversuche. Bitte in 15 Minuten erneut versuchen.');
        if (!pw) throw new Error('Bitte anmelden.');
        admin = await this.isAdmin(pw);
        if (!admin) { this.count('login:' + ip, 900000, true); throw new Error('Passwort ist nicht richtig.'); }
      } else if (action === 'submit' && this.count('submit:' + ip, 3600000, true) > 8) throw new Error('Gerade gehen sehr viele Anfragen ein. Bitte rufen Sie uns an.');
      const res = await this.queue(async () => {
        const r = await this.engine.run(action, data, admin);
        await this.wake();
        return r;
      });
      return { ok: true, data: res };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  async wake() {
    const due = this.sql.exec('SELECT json FROM leads').toArray().map((r) => JSON.parse(r.json).quoteDue).filter(Boolean);
    if (due.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, Math.min(...due)));
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    await this.queue(async () => {
      try { await this.engine.tick(); } catch (e) { console.error('tick', e); }
      await this.wake();
    });
  }

  async send(m) {
    if (!this.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY fehlt.');
    const body = { from: `${m.name.replace(/[<>",\r\n]/g, ' ')} <${this.env.MAIL_FROM}>`, to: [m.to], subject: m.subject, text: m.text, reply_to: m.replyTo, attachments: [] };
    if (m.html) { body.html = m.html('cid:logo'); body.attachments.push({ filename: 'logo.jpg', content: A.LOGO.b64, content_type: 'image/jpeg', content_id: 'logo' }); }
    if (m.pdf) body.attachments.push({ filename: m.pdf.name, content: btoa(m.pdf.data), content_type: 'application/pdf' });
    const key = crypto.randomUUID(), json = JSON.stringify(body);
    for (let n = 0; ; n++) {
      const r = await fetch(this.env.RESEND_URL || 'https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + this.env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': key, 'User-Agent': 'matze-backend/1.0' }, body: json });
      if (r.ok) { await r.body?.cancel(); return; }
      const t = await r.text();
      if ((r.status === 429 || r.status >= 500) && n < 3 && !/quota/i.test(t)) { await sleep(700 * (n + 1)); continue; }
      let msg = t; try { msg = JSON.parse(t).message || t; } catch {}
      throw new Error(`Resend ${r.status}: ${msg.slice(0, 160)}`);
    }
  }
}
