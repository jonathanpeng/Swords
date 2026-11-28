import type { User } from '../shared/model';
import { InputError, encoder, text } from './rules';
import type { Env } from './store';

type Account = { id: string; name: string; admin: number; hash: string };
type Authenticated = Account & { session: string };
const loginWindow = 60_000;
const sessionDuration = 12 * 60 * 60;
const cookieName = 'Swords.Session';
const hex = (value: ArrayBuffer | Uint8Array): string => Array.from(value instanceof Uint8Array ? value : new Uint8Array(value),
  item => item.toString(16).padStart(2, '0')).join('');
const bytes = (value: string) => Uint8Array.from(value.match(/../g) ?? [], item => Number.parseInt(item, 16));
const random = (size: number) => hex(crypto.getRandomValues(new Uint8Array(size)));
const digest = async (value: string) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));

async function passwordKey(env: Env, password: string, salt: string) {
  if (!env.PASSWORD_PEPPER || env.PASSWORD_PEPPER.length < 32)
    throw new InputError('服务端尚未配置密码保护密钥。', 503);
  const input = await crypto.subtle.importKey('raw', encoder.encode(password + '\0' + env.PASSWORD_PEPPER),
    'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: bytes(salt), iterations: 100_000, hash: 'SHA-256' }, input, 256));
}

function safeEqual(left: string, right: string) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

async function verifyPassword(env: Env, account: Account | null, password: unknown) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 256) return false;
  const [salt, actual] = account?.hash.split(':') ?? ['0'.repeat(32), '0'.repeat(64)];
  const valid = safeEqual(await passwordKey(env, password, salt), actual);
  return Boolean(account && valid);
}

async function hashPassword(env: Env, password: unknown) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256)
    throw new InputError('密码长度需在 12 到 256 个字符之间。');
  const salt = random(16);
  return salt + ':' + await passwordKey(env, password, salt);
}

function nameOf(value: unknown) {
  const name = text(value, '账号', 40);
  if (!/^[\p{L}\p{N}_.-]+$/u.test(name)) throw new InputError('账号只能使用文字、数字、下划线、点和连字符。');
  return name;
}

function fromCookie(request: Request) {
  const raw = request.headers.get('Cookie')?.split(';').map(part => part.trim())
    .find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  return raw && /^[0-9a-f]{64}$/.test(raw) ? raw : undefined;
}

function cookie(request: Request, value: string, maxAge: number) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return { 'Set-Cookie': `${cookieName}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secure}` };
}

export const publicAccount = (account: Account): User => ({ name: account.name, admin: Boolean(account.admin) });

export async function bootstrap(env: Env) {
  if (await env.DB.prepare('SELECT 1 FROM accounts LIMIT 1').first()) return true;
  if (!env.ADMIN_PASSWORD) return false;
  const name = nameOf(env.ADMIN_NAME ?? 'admin');
  const hash = await hashPassword(env, env.ADMIN_PASSWORD);
  await env.DB.prepare(`INSERT INTO accounts SELECT ?, ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM accounts)`)
    .bind(crypto.randomUUID(), name.toLowerCase(), name, hash).run();
  return true;
}

export async function currentUser(env: Env, request: Request): Promise<Authenticated | null> {
  const token = fromCookie(request);
  if (!token) return null;
  return env.DB.prepare(`SELECT a.id, a.name, a.admin, a.hash, s.hash AS session FROM sessions s
    JOIN accounts a ON a.id = s.account_id WHERE s.hash = ? AND s.expires > ?`).bind(await digest(token), Date.now()).first<Authenticated>();
}

async function rateLimit(env: Env, request: Request, prefix: string) {
  const key = await digest(prefix + (request.headers.get('CF-Connecting-IP') || 'local'));
  const window = Math.floor(Date.now() / loginWindow);
  const [result] = await env.DB.batch<{ attempts: number }>([
    env.DB.prepare(`INSERT INTO login_limits VALUES(?, ?, 1)
      ON CONFLICT(key, window) DO UPDATE SET attempts = min(attempts + 1, 13) RETURNING attempts`).bind(key, window),
    env.DB.prepare('DELETE FROM login_limits WHERE window < ?').bind(window - 3)
  ]);
  if (result.results[0].attempts > 12) throw new InputError('操作过于频繁，请稍后再试。', 429);
}

async function newSession(env: Env, request: Request, account: Account) {
  const token = random(32);
  const [, inserted] = await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires <= ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessions SELECT ?, id, ? FROM accounts WHERE id = ? AND hash = ?')
      .bind(await digest(token), Date.now() + sessionDuration * 1000, account.id, account.hash)
  ]);
  if (inserted.meta.changes !== 1) throw new InputError('账号已更新，请重新登录。', 409);
  return cookie(request, token, sessionDuration);
}

export async function login(env: Env, request: Request, body: Record<string, unknown>) {
  await rateLimit(env, request, 'login:');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const account = name && name.length <= 40 ? await env.DB.prepare(
    'SELECT id, name, hash, admin FROM accounts WHERE username = ?').bind(name.toLowerCase()).first<Account>() : null;
  if (!await verifyPassword(env, account, body.password) || !account) throw new InputError('账号或密码错误。', 401);
  return Response.json(publicAccount(account), { headers: await newSession(env, request, account) });
}

export async function logout(env: Env, request: Request, user: Authenticated) {
  await env.DB.prepare('DELETE FROM sessions WHERE hash = ?').bind(user.session).run();
  return cookie(request, '', 0);
}

export async function changePassword(env: Env, request: Request, user: Authenticated, body: Record<string, unknown>) {
  await rateLimit(env, request, 'password:' + user.id);
  if (!await verifyPassword(env, user, body.current)) throw new InputError('当前密码错误。');
  const hash = await hashPassword(env, body.password);
  const [changed] = await env.DB.batch([
    env.DB.prepare('UPDATE accounts SET hash = ? WHERE id = ? AND hash = ?').bind(hash, user.id, user.hash),
    env.DB.prepare('DELETE FROM sessions WHERE account_id = ? AND changes() = 1').bind(user.id)
  ]);
  if (changed.meta.changes !== 1) throw new InputError('账号已更新，请重新登录。', 409);
  return newSession(env, request, { ...user, hash });
}

export async function createAccount(env: Env, body: Record<string, unknown>) {
  const name = nameOf(body.name);
  const hash = await hashPassword(env, body.password);
  const result = await env.DB.prepare(`INSERT INTO accounts VALUES(?, ?, ?, 0, ?) ON CONFLICT(username) DO NOTHING`)
    .bind(crypto.randomUUID(), name.toLowerCase(), name, hash).run();
  if (result.meta.changes !== 1) throw new InputError('账号名称已存在。', 409);
  return { name, admin: false };
}

export async function listAccounts(env: Env) {
  return (await env.DB.prepare('SELECT id, name, admin FROM accounts ORDER BY admin DESC, username').all<Account>())
    .results.map(publicAccount);
}
