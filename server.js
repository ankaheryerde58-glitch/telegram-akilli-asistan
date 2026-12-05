const express = require('express');
const rateLimit = require('express-rate-limit');
const OpenAI = require('openai');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '.data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const CONFIG_FILE = path.join(DATA_DIR, 'config.enc');
const SESSION_FILE = path.join(DATA_DIR, 'telegram-session.enc');

function key() {
  const value = process.env.ENCRYPTION_KEY || '';
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('ENCRYPTION_KEY 64 karakterlik hex olmalı.');
  return Buffer.from(value, 'hex');
}
function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}
function decrypt(value) {
  const raw = Buffer.from(value, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}
function readSecret(file) {
  try { return decrypt(fs.readFileSync(file, 'utf8')); } catch { return ''; }
}
function writeSecret(file, value) {
  fs.writeFileSync(file, encrypt(value), { mode: 0o600 });
}
function readConfig() {
  try { return JSON.parse(readSecret(CONFIG_FILE) || '{}'); } catch { return {}; }
}
function writeConfig(value) {
  writeSecret(CONFIG_FILE, JSON.stringify(value));
}

const dashboardPassword = process.env.DASHBOARD_PASSWORD;
if (!dashboardPassword) console.warn('DASHBOARD_PASSWORD tanımlanmamış.');
const auth = (req, res, next) => {
  if (!dashboardPassword || req.get('authorization') !== 'Bearer ' + dashboardPassword) {
    return res.status(401).json({ error: 'Panel şifresi hatalı veya tanımlanmamış.' });
  }
  next();
};
app.post('/api/unlock', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }), (req, res) => {
  if (!dashboardPassword || req.body.password !== dashboardPassword) return res.status(401).json({ error: 'Şifre yanlış.' });
  res.json({ ok: true });
});
app.use('/api', auth);

let client = null;
let connected = false;
let enabled = false;
let pending = null;
const lastReply = new Map();

async function connectTelegram(cfg, sessionString) {
  const apiId = Number(cfg.apiId);
  if (!apiId || !cfg.apiHash) throw new Error('Telegram API ID ve API Hash gerekli.');
  const session = new StringSession(sessionString || '');
  const tg = new TelegramClient(session, apiId, cfg.apiHash, {
    connectionRetries: 5,
    autoReconnect: true
  });
  await tg.connect();
  return tg;
}

app.get('/api/status', (req, res) => {
  res.json({
    connected,
    enabled,
    phone: readConfig().phone || '',
    configured: Boolean(readConfig().apiId && readConfig().apiHash && readConfig().openaiKey),
    persistentStorage: Boolean(process.env.DATA_DIR)
  });
});

app.post('/api/settings', (req, res) => {
  try {
    const old = readConfig();
    const { apiId, apiHash, openaiKey, systemPrompt } = req.body || {};
    const next = {
      ...old,
      apiId: String(apiId || old.apiId || ''),
      apiHash: String(apiHash || old.apiHash || ''),
      openaiKey: String(openaiKey || old.openaiKey || ''),
      systemPrompt: String(systemPrompt || old.systemPrompt || 'Kısa, nazik ve doğal Türkçe cevaplar ver. Emin olmadığın konularda kesin konuşma.')
    };
    if (next.apiId && !/^\d+$/.test(next.apiId)) return res.status(400).json({ error: 'API ID sadece rakamlardan oluşmalı.' });
    if (next.apiHash && !/^[a-f0-9]{32}$/i.test(next.apiHash)) return res.status(400).json({ error: 'API Hash 32 karakter olmalı.' });
    if (next.openaiKey && !next.openaiKey.startsWith('sk-')) return res.status(400).json({ error: 'OpenAI API anahtarı geçerli görünmüyor.' });
    writeConfig(next);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/login/start', async (req, res) => {
  try {
    const cfg = readConfig();
    const phone = String(req.body.phone || '').trim();
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return res.status(400).json({ error: 'Telefonu +905xxxxxxxxx biçiminde yaz.' });
    if (!cfg.apiId || !cfg.apiHash) return res.status(400).json({ error: 'Önce Telegram API bilgilerini kaydet.' });
    if (client) { try { await client.disconnect(); } catch {} client = null; }
    const tg = await connectTelegram(cfg, '');
    const sent = await tg.sendCode({ apiId: Number(cfg.apiId), apiHash: cfg.apiHash }, phone);
    pending = { tg, phone, phoneCodeHash: sent.phoneCodeHash };
    res.json({ ok: true, message: 'Telegram doğrulama kodu gönderildi.' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/login/verify', async (req, res) => {
  try {
    if (!pending) return res.status(400).json({ error: 'Önce telefon numarasıyla giriş başlat.' });
    const code = String(req.body.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Telegram kodunu gir.' });
    const { tg, phone, phoneCodeHash } = pending;
    const { Api } = require('telegram');
    try {
      await tg.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }));
    } catch (e) {
      if (String(e.errorMessage || e.message).includes('SESSION_PASSWORD_NEEDED')) {
        return res.status(409).json({ needsPassword: true, error: 'Telegram iki aşamalı doğrulama şifreni gir.' });
      }
      throw e;
    }
    await finishLogin(tg, phone);
    pending = null;
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/login/password', async (req, res) => {
  try {
    if (!pending) return res.status(400).json({ error: 'Bekleyen giriş bulunamadı.' });
    const password = String(req.body.password || '');
    if (!password) return res.status(400).json({ error: 'İki aşamalı doğrulama şifresini gir.' });
    const { tg, phone } = pending;
    const { computeCheck } = require('telegram/Password');
    const passwordInfo = await tg.invoke(new (require('telegram').Api.account.GetPassword)());
    await tg.invoke(new (require('telegram').Api.auth.CheckPassword)({ password: await computeCheck(passwordInfo, password) }));
    await finishLogin(tg, phone);
    pending = null;
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

async function finishLogin(tg, phone) {
  const cfg = readConfig();
  writeSecret(SESSION_FILE, tg.session.save());
  cfg.phone = phone;
  writeConfig(cfg);
  client = tg;
  connected = true;
  attachMessageHandler(tg);
}

function attachMessageHandler(tg) {
  tg.addEventHandler(async (event) => {
    try {
      if (!enabled || !event.isPrivate) return;
      const msg = event.message;
      if (!msg || msg.out || !msg.message || !msg.senderId) return;
      const chatId = String(msg.senderId);
      const now = Date.now();
      if (now - (lastReply.get(chatId) || 0) < 30000) return;
      lastReply.set(chatId, now);
      const cfg = readConfig();
      if (!cfg.openaiKey) return;
      const ai = new OpenAI({ apiKey: cfg.openaiKey });
      const answer = await ai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: cfg.systemPrompt || 'Kısa ve doğal Türkçe cevaplar ver.' },
          { role: 'user', content: String(msg.message).slice(0, 4000) }
        ],
        max_tokens: 220
      });
      const reply = answer.choices?.[0]?.message?.content?.trim();
      if (reply) await tg.sendMessage(msg.peerId, { message: reply.slice(0, 3500), replyTo: msg.id });
    } catch (e) { console.error('Otomatik yanıt hatası:', e.message); }
  }, new NewMessage({}));
}

app.post('/api/toggle', (req, res) => {
  enabled = Boolean(req.body.enabled) && connected;
  res.json({ enabled });
});

app.post('/api/reconnect', async (req, res) => {
  try {
    const session = readSecret(SESSION_FILE);
    const cfg = readConfig();
    if (!session) return res.status(400).json({ error: 'Kayıtlı Telegram oturumu bulunamadı. Yeniden giriş yap.' });
    if (client) { try { await client.disconnect(); } catch {} }
    client = await connectTelegram(cfg, session);
    connected = await client.checkAuthorization();
    if (connected) attachMessageHandler(client);
    res.json({ connected });
  } catch (e) { connected = false; res.status(400).json({ error: e.message }); }
});

app.post('/api/logout', async (req, res) => {
  enabled = false;
  if (client) { try { await client.disconnect(); } catch {} }
  client = null;
  connected = false;
  pending = null;
  try { fs.unlinkSync(SESSION_FILE); } catch {}
  res.json({ ok: true });
});

app.get('/health', (req, res) => res.json({ ok: true }));
app.listen(PORT, '0.0.0.0', async () => {
  console.log('Telegram Akıllı Asistan listening on ' + PORT);
  if (process.env.ENCRYPTION_KEY && fs.existsSync(SESSION_FILE)) {
    try {
      const cfg = readConfig();
      client = await connectTelegram(cfg, readSecret(SESSION_FILE));
      connected = await client.checkAuthorization();
      if (connected) attachMessageHandler(client);
    } catch (e) { console.error('Telegram yeniden bağlanamadı:', e.message); }
  }
});
