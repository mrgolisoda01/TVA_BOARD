/* Logins: admin (everything) and viewer (see only). Passwords are stored as salted scrypt hashes, the sign-in is a
   random token in an HttpOnly cookie (only its hash is stored), valid for 30 days. */
'use strict';

const crypto = require('crypto');
const { promisify } = require('util');
const { S, all, one, run, now } = require('./db');

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'tva_session';
const SESSION_DAYS = 30;
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;

// Usernames are matched without regard to capitals.
const findUser = (name) => one(`SELECT * FROM ${S}.users WHERE lower(username) = lower($1)`, [String(name || '')]);
const adminCount = async () => (await one(`SELECT COUNT(*) AS n FROM ${S}.users WHERE role = 'admin'`)).n;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: (await scrypt(String(password), salt, 64)).toString('hex') };
}
async function passwordMatches(password, user) {
  const got = await scrypt(String(password), user.salt, 64), want = Buffer.from(user.hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function checkPassword(password) {
  if (typeof password !== 'string' || password.length < 6) throw new HttpError(400, 'Use a password of at least 6 characters.');
  if (password.length > 200) throw new HttpError(400, 'That password is too long.');
}

// ---- wrong-password pause: 5 misses on a login pause it for a minute ----
const misses = new Map(); // username (lower) -> { n, until }
function throttle(name) {
  const m = misses.get(name);
  if (m && m.until > Date.now()) throw new HttpError(429, `Too many wrong attempts — this login is paused for ${Math.ceil((m.until - Date.now()) / 1000)} seconds.`);
}
function miss(name) {
  const m = misses.get(name) || { n: 0, until: 0 };
  m.n += 1;
  if (m.n >= 5) { m.n = 0; m.until = Date.now() + 60000; }
  misses.set(name, m);
  if (misses.size > 5000) misses.clear();
}

async function login(username, password) {
  const name = String(username || '').trim().toLowerCase();
  if (!name || !password) throw new HttpError(400, 'Enter your username and password.');
  throttle(name);
  const user = await findUser(name);
  // An unknown login takes as long as a wrong password, so the two cannot be told apart.
  const ok = user ? await passwordMatches(password, user) : (await scrypt(String(password), 'no-such-user-0000', 64), false);
  if (!ok) { miss(name); throw new HttpError(401, 'Wrong username or password.'); }
  misses.delete(name);
  const token = crypto.randomBytes(32).toString('base64url');
  await run(`INSERT INTO ${S}.sessions (token_hash, username, created_at, expires_at) VALUES ($1, $2, $3, $4)`, [sha(token), user.username, now(), Date.now() + SESSION_DAYS * 86400000]);
  await run(`UPDATE ${S}.users SET last_seen = $1 WHERE username = $2`, [now(), user.username]);
  return { token, username: user.username, role: user.role };
}

function readCookie(req) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
function setCookie(req, res, token) {
  const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const life = token ? SESSION_DAYS * 86400 : 0;
  res.setHeader('Set-Cookie', `${COOKIE}=${token || ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${life}${secure ? '; Secure' : ''}`);
}

// Attaches req.user = { username, role } when the cookie is a live sign-in.
async function identify(req) {
  const token = readCookie(req);
  if (!token) return;
  const s = await one(`SELECT s.username, s.expires_at, u.role, u.last_seen FROM ${S}.sessions s JOIN ${S}.users u ON u.username = s.username WHERE s.token_hash = $1`, [sha(token)]);
  if (!s || s.expires_at <= Date.now()) return;
  req.user = { username: s.username, role: s.role }; req.sessionHash = sha(token);
  if (!s.last_seen || Date.now() - new Date(s.last_seen).getTime() > 5 * 60000) await run(`UPDATE ${S}.users SET last_seen = $1 WHERE username = $2`, [now(), s.username]);
}
const authenticate = (req, res, next) => { identify(req).then(() => next(), next); };
const requireUser = (req, res, next) => (req.user ? next() : next(new HttpError(401, 'Sign in to see the board.')));
const requireAdmin = (req, res, next) => (!req.user ? next(new HttpError(401, 'Sign in to see the board.'))
  : req.user.role !== 'admin' ? next(new HttpError(403, 'Only the admin login can do this.')) : next());

async function logout(req) { if (req.sessionHash) await run(`DELETE FROM ${S}.sessions WHERE token_hash = $1`, [req.sessionHash]); }

// ---- managing logins (admin) ----
const listUsers = () => all(`SELECT u.username, u.role, u.last_seen, u.updated_at,
    (SELECT COUNT(*) FROM ${S}.sessions s WHERE s.username = u.username AND s.expires_at > $1) AS sessions
  FROM ${S}.users u ORDER BY u.role, u.username`, [Date.now()]);
async function mustExist(username) {
  const u = await findUser(username);
  if (!u) throw new HttpError(404, 'That login does not exist.');
  return u;
}
async function insertUser(name, role, password) {
  const { salt, hash } = await hashPassword(password);
  await run(`INSERT INTO ${S}.users (username, role, salt, hash, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)`, [name, role, salt, hash, now()]);
}
async function addUser(username, role, password) {
  const name = String(username || '').trim();
  if (!USER_RE.test(name)) throw new HttpError(400, 'Username: 3 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
  if (role !== 'admin' && role !== 'viewer') throw new HttpError(400, 'Role must be admin or viewer.');
  checkPassword(password);
  if (await findUser(name)) throw new HttpError(409, `The login "${name}" already exists.`);
  await insertUser(name, role, password);
  return { ok: true, username: name, role };
}
async function removeUser(username, actor) {
  const u = await mustExist(username);
  if (u.username.toLowerCase() === actor.username.toLowerCase()) throw new HttpError(400, 'You cannot remove the login you are signed in with.');
  if (u.role === 'admin' && await adminCount() <= 1) throw new HttpError(400, 'This is the only admin login — it cannot be removed.');
  await run(`DELETE FROM ${S}.sessions WHERE username = $1`, [u.username]);
  await run(`DELETE FROM ${S}.users WHERE username = $1`, [u.username]);
  return { ok: true };
}
async function setRole(username, role, actor) {
  const u = await mustExist(username);
  if (role !== 'admin' && role !== 'viewer') throw new HttpError(400, 'Role must be admin or viewer.');
  if (u.username.toLowerCase() === actor.username.toLowerCase()) throw new HttpError(400, 'You cannot change the role of the login you are signed in with.');
  if (u.role === 'admin' && role !== 'admin' && await adminCount() <= 1) throw new HttpError(400, 'This is the only admin login — it must stay an admin.');
  await run(`UPDATE ${S}.users SET role = $1 WHERE username = $2`, [role, u.username]);
  return { ok: true, username: u.username, role };
}
async function setPassword(username, password, req) {
  const u = await mustExist(username);
  checkPassword(password);
  const { salt, hash } = await hashPassword(password);
  await run(`UPDATE ${S}.users SET salt = $1, hash = $2, updated_at = $3 WHERE username = $4`, [salt, hash, now(), u.username]);
  // signed out everywhere — except the device that just changed its own password
  if (req && req.user.username.toLowerCase() === u.username.toLowerCase() && req.sessionHash) await run(`DELETE FROM ${S}.sessions WHERE username = $1 AND token_hash <> $2`, [u.username, req.sessionHash]);
  else await run(`DELETE FROM ${S}.sessions WHERE username = $1`, [u.username]);
  return { ok: true };
}

// First use: there is no login yet, so make the admin one. The password comes from ADMIN_PASSWORD, or a random one
// is made and handed back so it can be shown once to the owner.
async function ensureFirstAdmin() {
  if ((await one(`SELECT COUNT(*) AS n FROM ${S}.users`)).n > 0) return null;
  const username = USER_RE.test(process.env.ADMIN_USER || '') ? process.env.ADMIN_USER : 'admin';
  const fromEnv = (process.env.ADMIN_PASSWORD || '').length >= 6;
  const password = fromEnv ? process.env.ADMIN_PASSWORD : crypto.randomBytes(9).toString('base64url');
  await insertUser(username, 'admin', password);
  return { username, password: fromEnv ? null : password };
}

const purgeSessions = () => run(`DELETE FROM ${S}.sessions WHERE expires_at <= $1`, [Date.now()]);

module.exports = { HttpError, COOKIE, login, logout, setCookie, authenticate, requireUser, requireAdmin, listUsers, addUser, removeUser, setRole, setPassword, ensureFirstAdmin, purgeSessions };
