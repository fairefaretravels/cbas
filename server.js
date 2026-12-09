// AI callback system: missed call -> instant text-back -> AI qualifies the lead -> owner gets a summary.
import express from 'express';
import twilio from 'twilio';
import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs';

const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, ANTHROPIC_API_KEY, ADMIN_TOKEN,
  PORT = 3000, MODEL = 'claude-sonnet-5-5', SKIP_VALIDATION } = process.env;

const sms = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
const ai = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const BIZ = JSON.parse(fs.readFileSync('businesses.json', 'utf8')); // keyed by the Twilio number
fs.mkdirSync('data', { recursive: true });
const DB = 'data/leads.json';
const load = () => (fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : {});
const save = (d) => fs.writeFileSync(DB, JSON.stringify(d, null, 2));
const STOP = /^\s*(stop|stopall|unsubscribe|cancel|end|quit)\s*$/i;
const MAX_CALLER_TURNS = 8;

// one-at-a-time processing per lead so rapid texts don't race
const chains = new Map();
const serial = (k, fn) => {
  const p = (chains.get(k) || Promise.resolve()).then(fn).catch((e) => console.error(k, e));
  chains.set(k, p);
  return p;
};

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
const validate = SKIP_VALIDATION === '1' ? (_q, _s, n) => n() : twilio.webhook({ protocol: 'https' });
const xml = (res, t) => res.type('text/xml').send(t.toString());

// 1) Incoming call: ring the owner first
app.post('/voice/incoming', validate, (req, res) => {
  const biz = BIZ[req.body.To];
  const vr = new twilio.twiml.VoiceResponse();
  if (!biz) { vr.say('Sorry, this number is not in service.'); return xml(res, vr); }
  const dial = vr.dial({ timeout: biz.ringSeconds || 20, action: '/voice/after', method: 'POST', callerId: req.body.To });
  dial.number(biz.ownerPhone);
  xml(res, vr);
});

// 2) Owner didn't pick up -> text the caller right away
app.post('/voice/after', validate, (req, res) => {
  const { To: to, From: from, DialCallStatus: status } = req.body;
  const vr = new twilio.twiml.VoiceResponse();
  if (['no-answer', 'busy', 'failed', 'canceled'].includes(status) && BIZ[to]) {
    vr.say('Sorry we missed you. We are sending you a text right now.');
    serial(`${to}:${from}`, () => textBack(to, from));
  }
  vr.hangup();
  xml(res, vr);
});

async function textBack(bizNum, caller) {
  const biz = BIZ[bizNum];
  const db = load();
  const key = `${bizNum}:${caller}`;
  const lead = db[key];
  if (lead?.status === 'opted_out') return;
  if (lead && Date.now() - lead.updated < 10 * 60 * 1000) return; // already texting them
  const opener = `Hi, this is ${biz.name}. Sorry we missed your call! What can we help you with? Reply STOP to opt out.`;
  db[key] = { id: key, business: biz.name, phone: caller, status: 'texting', created: Date.now(), updated: Date.now(),
    messages: [{ from: 'ai', text: opener }], info: {} };
  save(db);
  await sms.messages.create({ from: bizNum, to: caller, body: opener });
}

// 3) Caller replies by text -> AI conversation
app.post('/sms/incoming', validate, (req, res) => {
  res.type('text/xml').send('<Response/>'); // answer Twilio fast; reply goes out via REST
  const { To: to, From: from, Body: body } = req.body;
  if (BIZ[to]) serial(`${to}:${from}`, () => handleText(to, from, body || ''));
});

async function handleText(bizNum, caller, text) {
  const biz = BIZ[bizNum];
  const db = load();
  const key = `${bizNum}:${caller}`;
  const lead = (db[key] ||= { id: key, business: biz.name, phone: caller, status: 'texting', created: Date.now(), messages: [], info: {} });

  if (STOP.test(text)) { lead.status = 'opted_out'; lead.updated = Date.now(); return save(db); }
  if (lead.status === 'opted_out') return;

  lead.messages.push({ from: 'caller', text });
  lead.updated = Date.now();

  if (lead.status !== 'texting') { // already qualified: just pass new texts to the owner
    save(db);
    return sms.messages.create({ from: bizNum, to: biz.ownerPhone, body: `New text from ${caller}: ${text}`.slice(0, 600) });
  }

  const out = await aiTurn(biz, lead);
  lead.info = { ...lead.info, ...out.info };
  const callerTurns = lead.messages.filter((m) => m.from === 'caller').length;
  const done = out.done || callerTurns >= MAX_CALLER_TURNS;
  lead.messages.push({ from: 'ai', text: out.reply });
  if (done) lead.status = 'qualified';
  save(db);

  await sms.messages.create({ from: bizNum, to: caller, body: out.reply });
  if (done) {
    const i = lead.info;
    const summary = `CALLBACK LEAD (${i.urgency || 'normal'})\n${i.name || 'Unknown'} ${caller}\nNeed: ${i.need || '?'}\nWhere: ${i.location || '?'}\nBest time: ${i.callback_time || 'ASAP'}`;
    await sms.messages.create({ from: bizNum, to: biz.ownerPhone, body: summary });
  }
}

async function aiTurn(biz, lead) {
  const system = `You are the automated text assistant for ${biz.name}. A customer called and the owner missed it. Your job is to find out what they need and set up a callback, in a short friendly text conversation.
Business: services: ${biz.services}. Service area: ${biz.serviceArea}. Hours: ${biz.hours}. ${biz.notes || ''}
Collect: name, what they need, location (address or ZIP), urgency (emergency / soon / flexible), best time for a callback.
Rules: one question at a time; replies under 300 characters; plain text, no emojis. Never quote prices or promise arrival times. If it sounds like a danger (gas smell, fire, flooding, medical), tell them to call 911 first and mark urgency "emergency". If asked, say you are ${biz.name}'s automated assistant. If outside our services or area, politely say so and set done=true. Once you have enough, confirm that someone from ${biz.name} will call them back and set done=true.
Return ONLY JSON: {"reply": string, "info": {"name": string|null, "need": string|null, "location": string|null, "urgency": string|null, "callback_time": string|null}, "done": boolean}`;

  // API needs the first turn to be "user", so fold the opener into a context message
  const msgs = [{ role: 'user', content: `[Context: we texted the customer: "${lead.messages[0]?.text}"] Their replies follow.` }];
  for (const m of lead.messages.slice(1)) {
    const role = m.from === 'caller' ? 'user' : 'assistant';
    const last = msgs[msgs.length - 1];
    if (last.role === role) last.content += `\n${m.text}`; else msgs.push({ role, content: m.text });
  }
  try {
    const r = await ai.messages.create({ model: MODEL, max_tokens: 500, system, messages: msgs });
    const raw = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('').replace(/```json|```/g, '').trim();
    const j = JSON.parse(raw);
    return { reply: String(j.reply).slice(0, 320), info: j.info || {}, done: !!j.done };
  } catch (e) {
    console.error('AI error', e.message);
    return { reply: `Thanks! We'll have someone from ${biz.name} call you back shortly.`, info: {}, done: true }; // fail safe: hand off to a human
  }
}

// Simple lead feed for you: GET /api/leads with header "Authorization: Bearer <ADMIN_TOKEN>"
app.get('/api/leads', (req, res) => {
  if (!ADMIN_TOKEN || req.get('authorization') !== `Bearer ${ADMIN_TOKEN}`) return res.status(401).end();
  res.json(Object.values(load()).sort((a, b) => b.updated - a.updated));
});

app.listen(PORT, () => console.log(`Callback system on :${PORT}`));
