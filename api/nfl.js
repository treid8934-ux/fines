// NFL Chat Fines API (fines only, no MVP votes) — one Vercel serverless function, data stored in Upstash Redis.
// No npm packages needed.
const crypto = require('crypto');

// ---- Settings you can change -------------------------------------------
// Starting admin code. Once the admin changes the code from the Admin screen, the new code
// is stored (scrambled) in the database and this one stops working.
// While this is blank, the ADMIN_PIN setting in Vercel is used instead (if there is one).
const ADMIN_CODE = '';
// Only used the very first time the site runs. After that, manage players from the Admin screen.
const STARTING_PLAYERS = Array.from({ length: 12 }, (_, i) => 'Player ' + (i + 1));   // rename these from the Admin screen
const MAX_FINE = 500;      // biggest single fine allowed, in dollars
const VOTES_NEEDED = 6;   // agree votes to pass a fine (or disagree votes to throw it out), whatever the group size
const SETUP_LINK_DAYS = 7;   // how long a setup link made on the Admin screen works for
const EMAIL_LINK_HOURS = 24; // how long an emailed link works for
const SITE_URL = process.env.SITE_URL || 'https://fines-mu.vercel.app';   // emailed links always point here
// Email is sent through the account in these Vercel settings: SMTP_USER (the address) and SMTP_PASS
// (its app password). SMTP_HOST / SMTP_PORT are only needed for a non-Gmail account.
// Fines have no time limit: they stay open until the team decides, or the admin closes voting.
// -------------------------------------------------------------------------

const DB_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const DB_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
// Uses the same database as the Richmond Royals site, but every key starts with nfl: so the data is completely separate.
const K = {
  players: 'nfl:players', pins: 'nfl:pins', fines: 'nfl:fines', votes: 'nfl:votes', fail: 'nfl:fail:', admin: 'nfl:admin',
  invites: 'nfl:invites',   // setup link code -> { player, exp, email? }
  emails: 'nfl:emails',     // player -> confirmed email
  mail: 'nfl:mail:',        // emails sent per player / overall in the last hour
  push: 'nfl:push',         // phone endpoint -> { player, sub } for notifications
  told: 'nfl:told:',        // marks a fine whose 'approved' notification has gone out
};
const startingAdminCode = () => String(ADMIN_CODE || process.env.ADMIN_PIN || '7303');

function err(status, message) { const e = new Error(message); e.status = status; return e; }

async function redis(commands) {
  const r = await fetch(DB_URL.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + DB_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!r.ok) throw err(502, 'Database error (' + r.status + ')');
  return (await r.json()).map((x) => { if (x.error) throw err(502, x.error); return x.result; });
}

function toObj(flat) {
  const o = {};
  if (Array.isArray(flat)) for (let i = 0; i < flat.length; i += 2) o[flat[i]] = flat[i + 1];
  else if (flat && typeof flat === 'object') Object.assign(o, flat);
  return o;
}
const parse = (x) => (typeof x === 'string' ? JSON.parse(x) : x);
const parseAll = (raw) => Object.values(toObj(raw)).map(parse);
const newId = (prefix) => prefix + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

// ---- Players (stored in the database so the admin can edit them) ---------
async function getPlayers() {
  const [raw] = await redis([['HGETALL', K.players]]);
  let list = parseAll(raw);
  if (!list.length) {
    list = STARTING_PLAYERS.map((name, i) => ({ id: name, name, order: i }));
    await redis(list.map((p) => ['HSET', K.players, p.id, JSON.stringify(p)]));
  }
  return list.sort((a, b) => a.order - b.order);
}
const savePlayer = (p) => redis([['HSET', K.players, p.id, JSON.stringify(p)]]);
const activeOf = (players) => players.filter((p) => !p.removed);
// Majority of everyone except the fined player: 5 of 9 for a team of ten.
const needFor = () => VOTES_NEEDED;

function cleanName(value, players, exceptId) {
  const name = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 30);
  if (!name) throw err(400, 'Enter a name.');
  if (activeOf(players).some((p) => p.id !== exceptId && p.name.toLowerCase() === name.toLowerCase())) throw err(409, 'There is already a player called ' + name + '.');
  return name;
}
function findPlayer(players, id) {
  const p = players.find((x) => x.id === id);
  if (!p) throw err(400, 'Pick a player.');
  return p;
}

// ---- PINs and admin ------------------------------------------------------
function hashPin(pin) {
  const salt = crypto.randomBytes(8).toString('hex');
  return salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex');
}
function verifyPin(pin, stored) {
  const [salt, hash] = String(stored).split(':');
  const a = Buffer.from(hash || '', 'hex');
  const b = crypto.scryptSync(pin, salt || '', 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// 5 wrong PINs locks that name for an hour.
async function throttle(who) {
  const [n] = await redis([['GET', K.fail + who]]);
  if (Number(n) >= 5) throw err(429, 'Too many wrong PINs. This name is locked for an hour. The admin can unlock it with a new setup link.');
}
async function recordFail(who) {
  const [n] = await redis([['INCR', K.fail + who]]);
  if (n === 1) await redis([['EXPIRE', K.fail + who, 3600]]);
}

// Checks a player's PIN. Players can no longer claim a name by signing in:
// a PIN can only be set from the personal setup link the admin sends them.
async function signIn(players, id, pin) {
  const player = activeOf(players).find((p) => p.id === id);
  if (!player) throw err(400, 'Pick your name first.');
  pin = String(pin || '');
  if (!/^\d{4}$/.test(pin)) throw err(400, 'PIN must be 4 digits.');
  await throttle(id);
  const [stored] = await redis([['HGET', K.pins, id]]);
  if (!stored) throw err(401, player.name + " isn't set up. Ask the admin for your personal setup link.");
  if (!verifyPin(pin, stored)) { await recordFail(id); throw err(401, 'Wrong PIN for ' + player.name + '.'); }
}

// ---- Setup links ---------------------------------------------------------
// Making a link wipes that player's PIN straight away (so whoever had it is locked out)
// and cancels any earlier link for them. The link works once.
// Emailed links (wipe: false) leave the current PIN working until the link is used,
// so asking for a reset email can't lock anyone out.
async function makeInvite(players, id, { wipe = true, email = null } = {}) {
  findPlayer(players, id);
  const [raw] = await redis([['HGETALL', K.invites]]);
  const old = Object.entries(toObj(raw)).filter(([, v]) => parse(v).player === id).map(([k]) => k);
  const code = crypto.randomBytes(12).toString('base64url');
  const inv = { player: id, exp: Date.now() + (email ? EMAIL_LINK_HOURS * 3600000 : SETUP_LINK_DAYS * 86400000) };
  if (email) inv.email = email;
  const cmds = [['HSET', K.invites, code, JSON.stringify(inv)]];
  if (wipe) cmds.push(['HDEL', K.pins, id], ['DEL', K.fail + id]);
  if (old.length) cmds.push(['HDEL', K.invites, ...old]);
  await redis(cmds);
  return code;
}

// ---- Notifications ----------------------------------------------------------
// Keys live in Vercel settings VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY.
const pushReady = () => !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
let webpush;
// Sends to every subscribed phone except the players in skip. Never throws: a failed
// notification must not stop a fine or vote from going through.
async function notify(players, skip, title, body) {
  try {
    if (!pushReady()) return;
    if (!webpush) {
      webpush = require('web-push');
      webpush.setVapidDetails(SITE_URL, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    }
    const [raw] = await redis([['HGETALL', K.push]]);
    const activeIds = new Set(activeOf(players).map((p) => p.id));
    const subs = Object.entries(toObj(raw)).map(([endpoint, v]) => ({ endpoint, ...parse(v) }))
      .filter((s) => (activeIds.has(s.player) || s.player === '~admin') && !skip.includes(s.player));
    const payload = JSON.stringify({ title, body, url: '/nfl/' });
    const dead = [];
    await Promise.all(subs.map((s) => webpush.sendNotification(s.sub, payload, { TTL: 86400, timeout: 5000 })
      .catch((e) => { if (e.statusCode === 404 || e.statusCode === 410) dead.push(s.endpoint); else console.error('Push failed:', e.statusCode || e.message); })));
    if (dead.length) await redis([['HDEL', K.push, ...dead]]);
  } catch (e) { console.error('Notify error:', e.message); }
}
async function saveSub(who, sub) {
  sub = sub || {};
  if (typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw err(400, "Couldn't turn on notifications on this phone.");
  await redis([['HSET', K.push, sub.endpoint, JSON.stringify({ player: who, sub: { endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } } })]]);
}
const nameIn = (players, id) => (players.find((p) => p.id === id) || { name: 'Someone' }).name;
const moneyStr = (n) => '$' + (n % 1 ? n.toFixed(2) : String(n));
// Called after anything that might have decided a fine. Only the first caller sends.
async function notifyIfPassed(players, fine) {
  const [votesRaw] = await redis([['HGETALL', K.votes]]);
  if (statusOf(fine, votesFor(fine, toObj(votesRaw), players), Date.now()) !== 'passed') return;
  const [first] = await redis([['SET', K.told + fine.id, '1', 'NX', 'EX', 60 * 86400]]);
  if (first !== 'OK') return;
  await notify(players, [], nameIn(players, fine.target) + ' fined ' + moneyStr(fine.amount), fine.reason);
}

// ---- Email -----------------------------------------------------------------
const mailReady = () => !!(process.env.SMTP_USER && process.env.SMTP_PASS);
function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) throw err(400, 'Enter a proper email address.');
  return email;
}
async function mailLimit(id) {
  if (!mailReady()) throw err(503, "Email isn't switched on yet. Ask the admin for a setup link.");
  const [n, all] = await redis([['INCR', K.mail + id], ['INCR', K.mail + '~all']]);
  if (n === 1) await redis([['EXPIRE', K.mail + id, 3600]]);
  if (all === 1) await redis([['EXPIRE', K.mail + '~all', 3600]]);
  if (n > 3) throw err(429, 'Too many emails for this name. Try again in an hour.');
  if (all > 60) throw err(429, 'The site has sent a lot of emails this hour. Try again later.');
}
let transport;
async function sendMail(to, subject, text, html) {
  if (!mailReady()) throw err(503, "Email isn't switched on yet. Ask the admin for a setup link.");
  if (!transport) {
    const nodemailer = require('nodemailer');
    const port = Number(process.env.SMTP_PORT || 465);
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com', port, secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  try {
    await transport.sendMail({ from: { name: 'NFL Chat Fines', address: process.env.SMTP_USER }, to, subject, text, html });
  } catch (e) {
    console.error('Email failed:', e.message);
    throw err(502, "The email couldn't be sent. Try again, or ask the admin for a setup link.");
  }
}
async function emailLink(players, id, email) {
  const name = findPlayer(players, id).name;
  const url = SITE_URL + '/nfl/#setup=' + await makeInvite(players, id, { wipe: false, email });
  await sendMail(email, 'Your NFL Chat Fines link',
    'Hi ' + name + ',\n\nTap this link to set your PIN for the NFL Chat Fines Ladder:\n' + url +
    '\n\nIt works once and expires in ' + EMAIL_LINK_HOURS + ' hours. If you didn\'t ask for this, ignore this email and nothing changes.',
    '<div style="font-family:Arial,sans-serif;font-size:16px;color:#111A2E;max-width:480px">' +
    '<p>Hi ' + name.replace(/[<>&"]/g, '') + ',</p><p>Tap the button to set your PIN for the NFL Chat Fines Ladder.</p>' +
    '<p><a href="' + url + '" style="display:inline-block;background:#13274F;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Set my PIN</a></p>' +
    '<p style="color:#56607A;font-size:13px">It works once and expires in ' + EMAIL_LINK_HOURS + " hours. If you didn't ask for this, ignore this email and nothing changes.</p></div>");
}
async function getInvite(players, code) {
  code = String(code || '');
  const [raw] = code ? await redis([['HGET', K.invites, code]]) : [null];
  const inv = raw && parse(raw);
  if (!inv || inv.exp < Date.now() || !activeOf(players).some((p) => p.id === inv.player)) throw err(404, "That setup link doesn't work. It may have been used already or expired. Ask the admin for a new one.");
  return inv;
}
// Admin-only: the links still waiting to be used.
async function listInvites(players) {
  const [raw] = await redis([['HGETALL', K.invites]]);
  const now = Date.now(), out = [], dead = [];
  for (const [code, v] of Object.entries(toObj(raw))) {
    const inv = parse(v);
    if (inv.exp < now || !activeOf(players).some((p) => p.id === inv.player)) dead.push(code);
    else out.push({ player: inv.player, code, exp: inv.exp });
  }
  if (dead.length) await redis([['HDEL', K.invites, ...dead]]);
  return out;
}

// Uses the code saved from the Admin screen if there is one, otherwise the starting code above.
async function requireAdmin(code) {
  await throttle('~admin');
  const [stored] = await redis([['GET', K.admin]]);
  let ok;
  if (stored) ok = verifyPin(String(code || ''), stored);
  else {
    const a = crypto.createHash('sha256').update(String(code || '')).digest();
    const b = crypto.createHash('sha256').update(startingAdminCode()).digest();
    ok = crypto.timingSafeEqual(a, b);
  }
  if (!ok) { await recordFail('~admin'); throw err(401, 'Wrong admin code.'); }
}
function cleanAdminCode(value) {
  const code = String(value || '').trim();
  if (!/^\d{4}$/.test(code)) throw err(400, 'The admin code must be 4 numbers.');
  return code;
}

// ---- Fines ---------------------------------------------------------------
function statusOf(fine, votes, now) {
  const need = VOTES_NEEDED;   // applies to every fine, including ones written before this change
  let yes = 0, no = 0;
  for (const v of Object.values(votes)) v === 'yes' ? yes++ : no++;
  if (yes >= need) return 'passed';
  if (no >= need) return 'failed';
  if (fine.closed) return fine.closed;   // closed by the admin, or lapsed under the old time limit
  if (fine.deadline && now > fine.deadline) return 'lapsed';   // old fines only; settled by settleOldFines
  return 'open';
}

// Fines written before the time limit was removed still carry a deadline. The first time the
// new version sees one, it either locks it in as lapsed (deadline already passed) or drops the
// deadline so it stays open until the team decides.
async function settleOldFines(fines, allVotes, players, now) {
  const cmds = [];
  for (const f of fines) {
    if (!f.deadline) continue;
    if (statusOf(f, votesFor(f, allVotes, players), now) === 'lapsed') f.closed = 'lapsed';
    delete f.deadline;
    cmds.push(['HSET', K.fines, f.id, JSON.stringify(f)]);
  }
  if (cmds.length) await redis(cmds);
}
function votesFor(fine, allVotes, players) {
  const votes = {};
  for (const p of players) { const v = allVotes[fine.id + '|' + p.id]; if (v) votes[p.id] = v; }
  return votes;
}
function cleanAmount(value) {
  const amount = Math.round(Number(value) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) throw err(400, 'Enter a dollar amount above $0.');
  if (amount > MAX_FINE) throw err(400, 'Fines are capped at $' + MAX_FINE + '.');
  return amount;
}
async function getFine(id) {
  const [raw] = await redis([['HGET', K.fines, String(id)]]);
  if (!raw) throw err(404, 'That fine no longer exists.');
  return parse(raw);
}

// ---- What the public page is allowed to see ------------------------------
async function getState(players) {
  const [pins, finesRaw, votesRaw, emailsRaw] = await redis([['HGETALL', K.pins], ['HGETALL', K.fines], ['HGETALL', K.votes], ['HGETALL', K.emails]]);
  const emailMap = toObj(emailsRaw);
  const pinMap = toObj(pins), allVotes = toObj(votesRaw), now = Date.now();
  const list = parseAll(finesRaw);
  await settleOldFines(list, allVotes, players, now);
  const fines = list.map((f) => {
    f.votes = votesFor(f, allVotes, players);
    f.need = VOTES_NEEDED;
    f.status = statusOf(f, f.votes, now);
    return f;
  }).sort((a, b) => b.createdAt - a.createdAt);
  return {
    players: players.map((p) => ({ id: p.id, name: p.name, removed: !!p.removed, hasPin: !!pinMap[p.id], hasEmail: !!emailMap[p.id] })),
    fines,
    config: { votesNeeded: needFor(players), maxFine: MAX_FINE, email: mailReady(), pushKey: pushReady() ? process.env.VAPID_PUBLIC_KEY : null, version: process.env.VERCEL_GIT_COMMIT_SHA || '' },
  };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!DB_URL || !DB_TOKEN) throw err(500, 'Database not connected yet. Add Upstash Redis to this Vercel project (see README).');
    let players = await getPlayers();
    if (req.method === 'GET') return res.status(200).json(await getState(players));
    if (req.method !== 'POST') throw err(405, 'Method not allowed');

    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = String(b.action || ''), extra = {};
    if (action.startsWith('admin_')) await requireAdmin(b.adminPin);

    switch (action) {
      case 'login':
        await signIn(players, b.player, b.pin);
        break;

      // Sign-in screen: "First time or forgot your PIN?"
      case 'request_link': {
        const p = activeOf(players).find((x) => x.id === b.player);
        if (!p) throw err(400, 'Pick your name first.');
        const email = cleanEmail(b.email);
        const [onFile, pin] = await redis([['HGET', K.emails, p.id], ['HGET', K.pins, p.id]]);
        if (onFile) {
          // Only ever emails the address on file. The reply is the same either way, so nobody can test addresses.
          if (onFile === email) { await mailLimit(p.id); await emailLink(players, p.id, email); }
          extra.message = "If that's the email on file for " + p.name + ', a link is on its way. Check your junk folder too.';
        } else if (pin) {
          throw err(409, p.name + ' already has a PIN but no email yet. Sign in with your PIN and add your email, or ask the admin.');
        } else {
          await mailLimit(p.id);
          await emailLink(players, p.id, email);
          extra.message = 'Link sent to ' + email + '. Check your junk folder too.';
        }
        break;
      }

      case 'add_email': {   // a signed-in player with no email yet; confirmed when they use the emailed link
        await signIn(players, b.player, b.pin);
        const [onFile] = await redis([['HGET', K.emails, b.player]]);
        if (onFile) throw err(409, 'You already have an email on file. Ask the admin to change it.');
        const email = cleanEmail(b.email);
        await mailLimit(b.player);
        await emailLink(players, b.player, email);
        extra.message = 'Link sent to ' + email + '. Tap it and set your PIN (it can be the same one) to confirm your email.';
        break;
      }

      case 'push_subscribe':   // this phone wants notifications for this player
        await signIn(players, b.player, b.pin);
        await saveSub(b.player, b.sub);
        break;

      case 'push_unsubscribe':   // the endpoint is a long secret only this phone knows
        if (b.endpoint) await redis([['HDEL', K.push, String(b.endpoint)]]);
        break;

      case 'setup_check':   // who is this setup link for?
        extra.player = (await getInvite(players, b.code)).player;
        break;

      case 'setup': {
        const inv = await getInvite(players, b.code);
        const pin = String(b.newPin || '');
        if (!/^\d{4}$/.test(pin)) throw err(400, 'PIN must be 4 digits.');
        if (/^(\d)\1{3}$/.test(pin) || ['1234', '4321', '0123', '9876'].includes(pin)) throw err(400, 'Too easy to guess. Pick a different PIN.');
        // HDEL returns 1 only for the first request to use the link, so it can't be used twice.
        const [used] = await redis([['HDEL', K.invites, String(b.code)]]);
        if (used !== 1) throw err(404, 'That setup link has already been used.');
        const cmds = [['HSET', K.pins, inv.player, hashPin(pin)], ['DEL', K.fail + inv.player]];
        if (inv.email) cmds.push(['HSET', K.emails, inv.player, inv.email]);   // email confirmed by using the link
        await redis(cmds);
        extra.player = inv.player;
        break;
      }

      case 'create': {
        await signIn(players, b.player, b.pin);
        if (!activeOf(players).some((p) => p.id === b.target)) throw err(400, 'Pick who is being fined.');
        const reason = String(b.reason || '').trim().slice(0, 200);
        if (!reason) throw err(400, 'Say what they did.');
        const now = Date.now();
        const fine = {
          id: newId(''), by: b.player, target: b.target, reason, amount: cleanAmount(b.amount),
          createdAt: now, need: needFor(players),
        };
        const cmds = [['HSET', K.fines, fine.id, JSON.stringify(fine)]];
        // The person who writes the fine automatically agrees with it.
        if (fine.by !== fine.target) cmds.push(['HSET', K.votes, fine.id + '|' + fine.by, 'yes']);
        await redis(cmds);
        await notify(players, [fine.by], 'New fine: ' + nameIn(players, fine.target) + ' ' + moneyStr(fine.amount), fine.reason + ' (from ' + nameIn(players, fine.by) + '). Get voting.');
        break;
      }

      case 'vote': {
        await signIn(players, b.player, b.pin);
        if (b.vote !== 'yes' && b.vote !== 'no') throw err(400, 'Vote must be agree or disagree.');
        const fine = await getFine(b.id);
        if (fine.target === b.player) throw err(403, "You can't vote on your own fine.");
        const [votesRaw] = await redis([['HGETALL', K.votes]]);
        if (statusOf(fine, votesFor(fine, toObj(votesRaw), players), Date.now()) !== 'open') throw err(409, 'Voting on that fine has closed.');
        // HSETNX only writes if this player has no vote yet — this is the one-vote check.
        const [set] = await redis([['HSETNX', K.votes, fine.id + '|' + b.player, b.vote]]);
        if (set !== 1) throw err(409, "You've already voted on that fine.");
        if (b.vote === 'yes') await notifyIfPassed(players, fine);
        break;
      }

      // ---- Admin only (the admin code was checked above) ----
      case 'admin_check':
        break;

      case 'admin_delete':
        await redis([['HDEL', K.fines, String(b.id)], ['HDEL', K.votes, ...players.map((p) => b.id + '|' + p.id)]]);
        break;

      case 'admin_close_fine': {   // ends voting now; decided on the votes cast so far
        const fine = await getFine(b.id);
        const [votesRaw] = await redis([['HGETALL', K.votes]]);
        const votes = votesFor(fine, toObj(votesRaw), players);
        if (statusOf(fine, votes, Date.now()) !== 'open') throw err(409, 'Voting on that fine has already finished.');
        let yes = 0, no = 0;
        for (const v of Object.values(votes)) v === 'yes' ? yes++ : no++;
        fine.closed = yes > no ? 'passed' : 'failed';
        fine.closedAt = Date.now();
        await redis([['HSET', K.fines, fine.id, JSON.stringify(fine)]]);
        if (fine.closed === 'passed') await notifyIfPassed(players, fine);
        break;
      }

      case 'admin_change_code':
        await redis([['SET', K.admin, hashPin(cleanAdminCode(b.newCode))]]);
        break;

      case 'admin_edit_fine': {
        const fine = await getFine(b.id);
        fine.amount = cleanAmount(b.amount);
        await redis([['HSET', K.fines, fine.id, JSON.stringify(fine)]]);
        break;
      }

      case 'admin_player_add': {
        const name = cleanName(b.playerName, players);
        await savePlayer({ id: newId('p'), name, order: Math.max(-1, ...players.map((p) => p.order)) + 1 });
        break;
      }

      case 'admin_player_rename': {
        const p = findPlayer(players, b.player);
        p.name = cleanName(b.playerName, players, p.id);
        await savePlayer(p);
        break;
      }

      case 'admin_player_remove': {   // removes, or restores a removed player
        const p = findPlayer(players, b.player);
        if (p.removed) { cleanName(p.name, players, p.id); delete p.removed; }
        else p.removed = true;
        await savePlayer(p);
        break;
      }

      case 'admin_reset_pin':   // wipes their PIN and makes a new setup link
        await makeInvite(players, b.player);
        break;

      case 'admin_push_subscribe':   // the admin's phone gets every notification too
        await saveSub('~admin', b.sub);
        break;

      case 'admin_set_email': {   // blank clears it
        const p = findPlayer(players, b.player);
        const raw = String(b.email || '').trim();
        await redis([raw ? ['HSET', K.emails, p.id, cleanEmail(raw)] : ['HDEL', K.emails, p.id]]);
        break;
      }

      case 'admin_email_link': {   // emails a link to the address on file; their PIN keeps working until it's used
        const p = findPlayer(players, b.player);
        const [email] = await redis([['HGET', K.emails, p.id]]);
        if (!email) throw err(400, p.name + " doesn't have an email yet.");
        await emailLink(players, p.id, email);
        break;
      }

      case 'admin_test_email': {
        const to = cleanEmail(b.email);
        await sendMail(to, 'NFL Chat Fines test email', 'Email is working for the NFL Chat Fines Ladder.', '<p>Email is working for the NFL Chat Fines Ladder.</p>');
        break;
      }

      case 'admin_reset_all_pins':   // everyone gets a new setup link; every current PIN stops working
        for (const p of activeOf(players)) await makeInvite(players, p.id);
        break;

      case 'admin_remove_vote': {   // removes one vote; the fine is then re-decided on what's left
        const fine = await getFine(b.id);
        findPlayer(players, b.voter);
        await redis([['HDEL', K.votes, fine.id + '|' + b.voter]]);
        break;
      }

      case 'admin_reset_season':   // clears fines; players and PINs stay
        await redis([['DEL', K.fines, K.votes]]);
        break;

      default:
        throw err(400, 'Unknown action.');
    }

    players = await getPlayers();
    if (action.startsWith('admin_')) {
      extra.invites = await listInvites(players);
      const [em] = await redis([['HGETALL', K.emails]]);
      extra.emails = toObj(em);   // admin only
      extra.mailReady = mailReady();
      // Admin only: how many phones each player has notifications on for.
      const [subs] = await redis([['HGETALL', K.push]]);
      extra.pushOn = {};
      for (const v of Object.values(toObj(subs))) { const who = parse(v).player; extra.pushOn[who] = (extra.pushOn[who] || 0) + 1; }
    }
    return res.status(200).json({ ok: true, ...extra, state: await getState(players) });
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message || 'Something went wrong.' });
  }
};
