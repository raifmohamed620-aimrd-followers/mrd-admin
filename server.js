'use strict';
const http = require('http');
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const PHONE = (process.env.ADMIN_PHONE || '').replace(/\D/g, '');
const PASS_HASH = (process.env.ADMIN_PASS_HASH || '').trim();
const SECRET = process.env.SESSION_SECRET || '';
const GH_TOKEN = (process.env.GH_TOKEN || '').trim();
const GH_REPO = process.env.GH_REPO || 'raifmohamed620-aimrd-followers/M.-R.-D';
const GH_PATH = process.env.GH_PATH || 'prices.json';
const GH_BRANCH = process.env.GH_BRANCH || 'main';
const COOKIE = 'mrd_admin';
const STATIC_ADMIN = process.env.STATIC_ADMIN || 'https://raifmohamed620-aimrd-followers.github.io/M.-R.-D/admin/';

const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sign = (p) => crypto.createHmac('sha256', SECRET).update(p).digest('hex');

function makeSession() {
  const s = b64url(JSON.stringify({ e: Date.now() + 30 * 24 * 3600 * 1000 }));
  return s + '.' + sign(s);
}
function validSession(tok) {
  if (!tok || !SECRET) return false;
  const parts = String(tok).split('.');
  if (parts.length !== 2) return false;
  const [s, sig] = parts;
  const good = sign(s);
  if (good.length !== sig.length) return false;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return false;
    const o = JSON.parse(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    return o && o.e > Date.now();
  } catch (e) { return false; }
}
function checkPass(pw) {
  if (!PASS_HASH || PASS_HASH.indexOf(':') < 0) return false;
  const parts = PASS_HASH.split(':');
  const salt = Buffer.from(parts[0], 'hex');
  const want = Buffer.from(parts[1], 'hex');
  let got;
  try { got = crypto.scryptSync(String(pw), salt, want.length); } catch (e) { return false; }
  if (got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(got, want); } catch (e) { return false; }
}
function cookieOf(req) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
const ALLOWED_ORIGINS = [
  'https://raifmohamed620-aimrd-followers.github.io',
  'https://mrd-admin.onrender.com',
  'http://localhost:10000',
  'http://127.0.0.1:10000'
];
function cors(req, res) {
  const o = req.headers.origin || '';
  if (ALLOWED_ORIGINS.indexOf(o) >= 0) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}
function basicOk(req, ip) {
  const h = req.headers.authorization || '';
  if (!h.toLowerCase().startsWith('basic ')) return false;
  let raw = '';
  try { raw = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8'); } catch (e) { return false; }
  const i = raw.indexOf(':');
  if (i < 0) return false;
  const phone = raw.slice(0, i).replace(/\D/g, '');
  const pw = raw.slice(i + 1);
  if (!PHONE || !PASS_HASH) return false;
  if (phone !== PHONE) return false;
  if (rateLimited(ip)) return false;
  return checkPass(pw);
}
const auth = (req) => validSession(cookieOf(req));

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  hits.set(ip, rec);
  return rec.n > 12;
}

function gh(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {
      'User-Agent': 'mrd-prices-admin',
      'Accept': 'application/vnd.github+json',
      'Authorization': 'Bearer ' + GH_TOKEN
    };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = https.request({ hostname: 'api.github.com', path: apiPath, method, headers }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch (e) { j = null; }
        resolve({ status: res.statusCode, body: j, raw: b });
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('github timeout')));
    if (data) req.write(data);
    req.end();
  });
}

async function readPrices() {
  const r = await gh('GET', '/repos/' + GH_REPO + '/contents/' + encodeURIComponent(GH_PATH) + '?ref=' + encodeURIComponent(GH_BRANCH));
  if (r.status !== 200 || !r.body) return { ok: false, status: r.status, error: (r.body && r.body.message) || 'github ' + r.status };
  const text = Buffer.from(r.body.content || '', 'base64').toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  return { ok: true, sha: r.body.sha, json, text };
}

function cleanPrices(input) {
  if (!input || typeof input !== 'object' || !input.platforms || typeof input.platforms !== 'object') throw new Error('شكل البيانات غلط');
  const out = { updated: new Date().toISOString(), platforms: {} };
  const names = Object.keys(input.platforms);
  if (!names.length) throw new Error('مفيش منصات');
  for (const pn of names) {
    const list = input.platforms[pn];
    if (!Array.isArray(list) || !list.length) throw new Error('منصة فاضية: ' + pn);
    out.platforms[pn] = list.map((s) => {
      const o = Object.assign({}, s);
      o.n = String(o.n || '').trim().slice(0, 120);
      if (!o.n) throw new Error('خدمة من غير اسم في ' + pn);
      if (o.p !== null && o.p !== undefined && o.p !== '') {
        const p = Number(o.p);
        if (!isFinite(p) || p < 0 || p > 1000000) throw new Error('سعر غلط: ' + o.n);
        o.p = p;
      } else { o.p = null; }
      if (o.min !== undefined) o.min = Math.max(1, Math.round(Number(o.min) || 1));
      if (o.max !== undefined) o.max = Math.max(o.min || 1, Math.round(Number(o.max) || 1));
      if (o.t !== undefined) o.t = String(o.t || '').slice(0, 80);
      if (o.tag !== undefined) o.tag = String(o.tag || '').slice(0, 40);
      if (o.u !== undefined) o.u = String(o.u || '').slice(0, 60);
      if (o.sd !== undefined) o.sd = String(o.sd || '').slice(0, 400);
      return o;
    });
  }
  return out;
}

function send(res, code, type, body, extra) {
  const headers = Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store' }, extra || {});
  res.writeHead(code, headers);
  res.end(body);
}
const json = (res, code, obj, extra) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj), extra);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2000000) { reject(new Error('too big')); req.destroy(); } });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

  try {
    cors(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (p === '/health') return send(res, 200, 'text/plain; charset=utf-8', 'ok');
    if (p === '/' || p === '/admin' || p === '/admin/' || p === '/index.html') {
      res.writeHead(302, { Location: STATIC_ADMIN, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (p === '/api/login' && req.method === 'POST') {
      if (rateLimited(ip)) return json(res, 429, { ok: false, error: 'محاولات كتير، استنى شوية' });
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
      const phone = String(body.phone || '').replace(/\D/g, '');
      const pw = String(body.password || '');
      if (!PHONE || !PASS_HASH) return json(res, 500, { ok: false, error: 'الإعدادات ناقصة على السيرفر' });
      if (phone !== PHONE || !checkPass(pw)) return json(res, 401, { ok: false, error: 'الرقم أو كلمة السر غلط' });
      const tok = makeSession();
      res.setHeader('Set-Cookie', COOKIE + '=' + tok + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + (30 * 24 * 3600));
      return json(res, 200, { ok: true });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/public-prices' && req.method === 'GET') {
      const r0 = await readPrices();
      if (!r0.ok) return json(res, 502, { ok: false, error: 'مش قادر أقرا الأسعار: ' + r0.error });
      return json(res, 200, { ok: true, prices: r0.json });
    }
    if (p === '/api/prices' && req.method === 'GET') {
      if (!auth(req) && !basicOk(req, ip)) return json(res, 401, { ok: false, error: 'مش مسجل دخول' });
      const r = await readPrices();
      if (!r.ok) return json(res, 502, { ok: false, error: 'مش قادر أقرا الأسعار: ' + r.error });
      return json(res, 200, { ok: true, prices: r.json, sha: r.sha });
    }
    if (p === '/api/prices' && req.method === 'POST') {
      if (!auth(req) && !basicOk(req, ip)) return json(res, 401, { ok: false, error: 'الرقم أو كلمة السر غلط' });
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'بيانات غلط' }); }
      let clean;
      try { clean = cleanPrices(body.prices); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      let last = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const cur = await readPrices();
        if (!cur.ok) return json(res, 502, { ok: false, error: 'مش قادر أقرا النسخة الحالية: ' + cur.error });
        const text = JSON.stringify(clean, null, 2) + '\n';
        const r = await gh('PUT', '/repos/' + GH_REPO + '/contents/' + encodeURIComponent(GH_PATH), {
          message: 'تحديث الأسعار من لوحة التحكم',
          content: Buffer.from(text, 'utf8').toString('base64'),
          sha: cur.sha,
          branch: GH_BRANCH
        });
        last = r;
        if (r.status === 200 || r.status === 201) return json(res, 200, { ok: true, commit: r.body && r.body.commit && r.body.commit.sha });
        if (r.status !== 409 && r.status !== 422) break;
      }
      return json(res, 502, { ok: false, error: 'فشل الحفظ: ' + ((last && last.body && last.body.message) || (last && last.status)) });
    }
    if (p === '/api/session' && req.method === 'GET') {
      return json(res, 200, { ok: true, signedIn: auth(req) });
    }
    return json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return json(res, 500, { ok: false, error: 'سيرفر: ' + (e && e.message) });
  }
});
server.listen(PORT, () => console.log('mrd admin on ' + PORT));
