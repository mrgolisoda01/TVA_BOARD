/* Logins: admin (everything) and viewer (see only). Passwords are stored as salted scrypt hashes, the sign-in is a
   random token in an HttpOnly cookie (only its hash is stored), valid for 30 days. */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { db, now, DATA_DIR } = require('./db');

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'tva_session';
const SESSION_DAYS = 30;
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;

const q = {
  user: db.prepare('SELECT * FROM users WHERE username = ?'),
  users: db.prepare(`SELECT u.username, u.role, u.last_seen, u.updated_at,
      (SELECT COUNT(*) FROM sessions s WHERE s.username = u.username AND s.expires_at > ?) AS sessions
    FROM users u ORDER BY u.role, u.username`),
  admins: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'"),
  count: db.prepare('SELECT COUNT(*) AS n FROM users'),
  insert: db.prepare('INSERT INTO users (username, role, salt, hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
  setPass: db.prepare('UPDATE users SET salt = ?, hash = ?, updated_at = ? WHERE username = ?'),
  setRole: db.prepare('UPDATE users SET role = ? WHERE username = ?'),
  remove: db.prepare('DELETE FROM users WHERE username = ?'),
  seen: db.prepare('UPDATE users SET last_seen = ? WHERE username = ?'),
  session: db.prepare('SELECT s.username, s.expires_at, u.role, u.last_seen FROM sessions s JOIN users u ON u.username = s.username WHERE s.token_hash = ?'),
  addSession: db.prepare('INSERT INTO sessions (token_hash, username, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  dropSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  dropUserSessions: db.prepare('DELETE FROM sessions WHERE username = ?'),
  dropOtherSessions: db.prepare('DELETE FROM sessions WHERE username = ? AND token_hash <> ?'),
  purge: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
};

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
  const user = q.user.get(name);
  // An unknown login takes as long as a wrong password, so the two cannot be told apart.
  const ok = user ? await passwordMatches(password, user) : (await scrypt(String(password), 'no-such-user-0000', 64), false);
  if (!ok) { miss(name); throw new HttpError(401, 'Wrong username or password.'); }
  misses.delete(name);
  const token = crypto.randomBytes(32).toString('base64url');
  q.addSession.run(sha(token), user.username, now(), Date.now() + SESSION_DAYS * 86400000);
  q.seen.run(now(), user.username);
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
function authenticate(req, res, next) {
  const token = readCookie(req);
  if (token) {
    const s = q.session.get(sha(token));
    if (s && s.expires_at > Date.now()) {
      req.user = { username: s.username, role: s.role }; req.sessionHash = sha(token);
      if (!s.last_seen || Date.now() - new Date(s.last_seen).getTime() > 5 * 60000) q.seen.run(now(), s.username);
    }
  }
  next();
}
const requireUser = (req, res, next) => (req.user ? next() : next(new HttpError(401, 'Sign in to see the board.')));
const requireAdmin = (req, res, next) => (!req.user ? next(new HttpError(401, 'Sign in to see the board.'))
  : req.user.role !== 'admin' ? next(new HttpError(403, 'Only the admin login can do this.')) : next());

function logout(req) { if (req.sessionHash) q.dropSession.run(req.sessionHash); }

// ---- managing logins (admin) ----
const listUsers = () => q.users.all(Date.now());
function mustExist(username) {
  const u = q.user.get(String(username || ''));
  if (!u) throw new HttpError(404, 'That login does not exist.');
  return u;
}
async function addUser(username, role, password) {
  const name = String(username || '').trim();
  if (!USER_RE.test(name)) throw new HttpError(400, 'Username: 3 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
  if (role !== 'admin' && role !== 'viewer') throw new HttpError(400, 'Role must be admin or viewer.');
  checkPassword(password);
  if (q.user.get(name)) throw new HttpError(409, `The login "${name}" already exists.`);
  const { salt, hash } = await hashPassword(password);
  q.insert.run(name, role, salt, hash, now(), now());
  return { ok: true, username: name, role };
}
function removeUser(username, actor) {
  const u = mustExist(username);
  if (u.username.toLowerCase() === actor.username.toLowerCase()) throw new HttpError(400, 'You cannot remove the login you are signed in with.');
  if (u.role === 'admin' && q.admins.get().n <= 1) throw new HttpError(400, 'This is the only admin login — it cannot be removed.');
  q.dropUserSessions.run(u.username); q.remove.run(u.username);
  return { ok: true };
}
function setRole(username, role, actor) {
  const u = mustExist(username);
  if (role !== 'admin' && role !== 'viewer') throw new HttpError(400, 'Role must be admin or viewer.');
  if (u.username.toLowerCase() === actor.username.toLowerCase()) throw new HttpError(400, 'You cannot change the role of the login you are signed in with.');
  if (u.role === 'admin' && role !== 'admin' && q.admins.get().n <= 1) throw new HttpError(400, 'This is the only admin login — it must stay an admin.');
  q.setRole.run(role, u.username);
  return { ok: true, username: u.username, role };
}
async function setPassword(username, password, req) {
  const u = mustExist(username);
  checkPassword(password);
  const { salt, hash } = await hashPassword(password);
  q.setPass.run(salt, hash, now(), u.username);
  // signed out everywhere — except the device that just changed its own password
  if (req && req.user.username.toLowerCase() === u.username.toLowerCase() && req.sessionHash) q.dropOtherSessions.run(u.username, req.sessionHash);
  else q.dropUserSessions.run(u.username);
  return { ok: true };
}

// First start: there is no login yet, so make the admin one. The password comes from ADMIN_PASSWORD, or a random
// one is made and written to data/FIRST-LOGIN.txt (and printed) so the owner can sign in and change it.
async function ensureFirstAdmin() {
  if (q.count.get().n > 0) return null;
  const username = USER_RE.test(process.env.ADMIN_USER || '') ? process.env.ADMIN_USER : 'admin';
  const fromEnv = (process.env.ADMIN_PASSWORD || '').length >= 6;
  const password = fromEnv ? process.env.ADMIN_PASSWORD : crypto.randomBytes(9).toString('base64url');
  const { salt, hash } = await hashPassword(password);
  q.insert.run(username, 'admin', salt, hash, now(), now());
  if (fromEnv) return { username, password: null };
  const note = path.join(DATA_DIR, 'FIRST-LOGIN.txt');
  fs.writeFileSync(note, `Target vs Achieved Board — first sign-in\r\n\r\nUsername: ${username}\r\nPassword: ${password}\r\n\r\nSign in, open Settings > Logins & access, change this password, then delete this file.\r\n`);
  return { username, password, note };
}

const purgeSessions = () => q.purge.run(Date.now());

module.exports = { HttpError, COOKIE, login, logout, setCookie, authenticate, requireUser, requireAdmin, listUsers, addUser, removeUser, setRole, setPassword, ensureFirstAdmin, purgeSessions };
