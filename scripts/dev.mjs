import { parseEnv } from 'node:util';
import { readFile } from 'node:fs/promises';
import { localRuntime } from './local.mjs';

const settings = await readFile('.dev.vars', 'utf8').then(parseEnv, error => {
  if (error.code !== 'ENOENT') throw error;
  return {};
});
const admin = process.env.ADMIN_PASSWORD || settings.ADMIN_PASSWORD;
const pepper = process.env.PASSWORD_PEPPER || settings.PASSWORD_PEPPER;
if (!admin || admin.length < 12 || !pepper || pepper.length < 32)
  throw new Error('请在 .dev.vars 配置至少 12 字符的 ADMIN_PASSWORD 和至少 32 字符的 PASSWORD_PEPPER。');
const runtime = await localRuntime({ pages: true, port: Number(process.env.PORT ?? 5190), persist: true,
  secrets: { ADMIN_PASSWORD: admin, PASSWORD_PEPPER: pepper, ADMIN_NAME: process.env.ADMIN_NAME || settings.ADMIN_NAME || 'admin' } });
console.log(`Swords · ${await runtime.ready}`);
const stop = () => { void runtime.dispose(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
