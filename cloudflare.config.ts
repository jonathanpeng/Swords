import { bindings, defineConfig, triggers } from 'cf/config';

// 清理间隔以分钟计，设为 0 可关闭。
const cleanupMinutes = 60;
if (!Number.isSafeInteger(cleanupMinutes) || cleanupMinutes < 0)
  throw new Error('cleanupMinutes 必须是非负整数。');

export default defineConfig({
  worker: {
    name: 'swords-api',
    entrypoint: './worker/index.ts',
    compatibilityDate: '2026-11-26',
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, traces: { enabled: true } },
    triggers: cleanupMinutes > 0 ? [triggers.scheduled({ schedule: '* * * * *' })] : [],
    env: {
      DB: bindings.d1({ name: 'swords-db', id: process.env.SWORDS_D1_DATABASE_ID }),
      FILES: bindings.r2({ name: 'swords-files' }),
      CLEANUP_MINUTES: bindings.json(cleanupMinutes),
      PASSWORD_PEPPER: bindings.secret()
    }
  }
});
