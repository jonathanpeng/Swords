import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

export async function bundle(entryPoint, footer) {
  const result = await build({ entryPoints: [entryPoint], bundle: true, write: false, platform: 'browser',
    format: 'esm', target: 'es2024', conditions: ['workerd', 'worker', 'browser'], footer: footer ? { js: footer } : undefined });
  return result.outputFiles[0].text;
}

// 启动隔离的本地 Worker，并为已有模拟数据库补齐新增迁移。
export async function localRuntime({ pages = false, port = 0, persist = false, secrets, cleanupMinutes = 60, testScheduled = false }) {
  const name = 'swords-api';
  const compatibilityDate = '2026-07-30';
  const api = { name, compatibilityDate, modules: [{ type: 'ESModule', path: 'api.mjs', contents: await bundle('worker/index.ts') }],
    bindings: { CLEANUP_MINUTES: cleanupMinutes, ...secrets }, d1Databases: { DB: 'swords-local-db' }, r2Buckets: { FILES: 'swords-local-files' } };
  const front = pages ? {
    name: 'swords-pages', compatibilityDate, serviceBindings: { SWORDS_API: name },
    assets: { directory: 'dist', binding: 'ASSETS', routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true } },
    modules: [{ type: 'ESModule', path: 'pages.mjs', contents: await bundle('functions/api/[[path]].ts', `
      export default { fetch(request, env) {
        return new URL(request.url).pathname.startsWith('/api/')
          ? onRequest({ request, env }) : env.ASSETS.fetch(request);
      } };`) }]
  } : null;
  const runtime = new Miniflare({ host: '127.0.0.1', port, workers: front ? [front, api] : [api],
    unsafeTriggerHandlers: testScheduled,
    d1Persist: persist && '.cloudflare/local-d1', r2Persist: persist && '.cloudflare/local-r2' });
  try {
    const database = await runtime.getD1Database('DB', name);
    for (const [table, file] of [['projects', '0001_workspace.sql'], ['cleanup_state', '0002_cleanup.sql']]) {
      const initialized = await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").bind(table).first();
      if (initialized) continue;
      const migration = await readFile('migrations/' + file, 'utf8');
      await database.batch(migration.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => database.prepare(sql)));
    }
    return runtime;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
