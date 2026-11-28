import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localRuntime } from '../scripts/local.mjs';

// 验证 Worker 的定时入口、分钟间隔、旧项目索引和 R2 引用保护。
test('按分钟运行的清理回收孤立对象并保留有效资源', async t => {
  const runtime = await localRuntime({ cleanupMinutes: 5, testScheduled: true });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('DB', 'swords-api');
  const bucket = await runtime.getR2Bucket('FILES', 'swords-api');
  const now = Date.now();
  const minute = 60_000;
  const owner = crypto.randomUUID(), projectId = crypto.randomUUID(), pictureId = crypto.randomUUID();
  const project = {
    id: projectId, name: '旧项目', revision: 3, pictures: [{ id: pictureId }], columns: ['正文'],
    rows: [{ 正文: '保留有效数据', 已删除列: '待回收' }], columnOrder: { 正文: 1, 已删除列: 2 }
  };
  await db.batch([
    db.prepare('INSERT INTO accounts VALUES (?, ?, ?, 1, ?)').bind(owner, 'admin', 'admin', 'fixture'),
    db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, 1, 1, ?)')
      .bind(projectId, project.name, project.revision, crypto.randomUUID(), now),
    db.prepare('INSERT INTO project_chunks VALUES (?, 0, ?)').bind(projectId, JSON.stringify(project))
  ]);

  // 构造各生命周期的批次，模拟线上存量和中断数据。
  const addBatch = async (status, started, lease = null, leaseUntil = null) => {
    const id = crypto.randomUUID();
    const archive = status === 'complete' ? `archives/${id}/${crypto.randomUUID()}.zip` : null;
    await db.prepare(`INSERT INTO batches VALUES (?, ?, ?, 3, ?, 'admin', ?, ?, '[]', 1, NULL, ?, ?, ?)`)
      .bind(id, projectId, project.name, owner, started, status, lease, leaseUntil, archive).run();
    return { id, archive };
  };
  const complete = await addBatch('complete', now);
  const running = await addBatch('running', now);
  const stale = await addBatch('running', now - 31 * minute);
  const lease = crypto.randomUUID();
  const packing = await addBatch('packaging', now, lease, now + 25 * minute);
  const expiredLease = crypto.randomUUID();
  const expired = await addBatch('packaging', now - 31 * minute, expiredLease, now - minute);
  const validTemplate = 'templates/' + pictureId;
  const orphanTemplate = 'templates/' + crypto.randomUUID();
  const orphanPart = `parts/${crypto.randomUUID()}/0.png`;
  const oldArchive = `archives/${complete.id}/${crypto.randomUUID()}.zip`;
  const packingArchive = `archives/${packing.id}/${lease}.zip`;
  const expiredArchive = `archives/${expired.id}/${expiredLease}.zip`;
  const activeUpload = await bucket.createMultipartUpload(packingArchive);
  const staleUpload = await bucket.createMultipartUpload(expiredArchive);
  await db.batch([
    db.prepare('INSERT INTO batch_uploads VALUES (?, ?, ?, ?)').bind(packingArchive, packing.id, lease, activeUpload.uploadId),
    db.prepare('INSERT INTO batch_uploads VALUES (?, ?, ?, ?)').bind(expiredArchive, expired.id, expiredLease, staleUpload.uploadId)
  ]);
  const existing = [validTemplate, orphanTemplate, orphanPart, oldArchive, complete.archive, packingArchive, expiredArchive,
    ...[complete, running, stale, packing, expired].map(batch => `parts/${batch.id}/0.png`)];
  for (const key of existing) await bucket.put(key, 'fixture');
  await bucket.put('other/unknown.png', '外部文件');

  // 通过 Miniflare 内置端点调用真实的 scheduled handler。
  const tick = async time => {
    const url = new URL('http://localhost/cdn-cgi/handler/scheduled');
    url.searchParams.set('cron', '* * * * *');
    url.searchParams.set('time', String(time));
    const response = await runtime.dispatchFetch(url);
    assert.equal(response.ok, true, await response.text());
  };
  // 读取上次成功领取的触发时间。
  const lastRun = () => db.prepare('SELECT last_started FROM cleanup_state').first('last_started');
  await tick(now);
  assert.equal(await lastRun(), now);
  const payload = JSON.parse(await db.prepare('SELECT data FROM project_chunks WHERE project_id = ?').bind(projectId).first('data'));
  assert.deepEqual(payload.rows, [{ 正文: '保留有效数据' }]);
  assert.deepEqual(payload.columnOrder, { 正文: 1 });
  assert.equal(await db.prepare('SELECT picture_id FROM project_assets WHERE project_id = ?').bind(projectId).first('picture_id'), pictureId);
  for (const key of [orphanPart, oldArchive, expiredArchive, ...[complete, stale, expired].map(batch => `parts/${batch.id}/0.png`)])
    assert.equal(await bucket.head(key), null, key);
  for (const key of [validTemplate, orphanTemplate, complete.archive, packingArchive, `parts/${running.id}/0.png`,
    `parts/${packing.id}/0.png`, 'other/unknown.png']) assert(await bucket.head(key), key);
  assert.equal(await db.prepare('SELECT status FROM batches WHERE id = ?').bind(stale.id).first('status'), 'interrupted');
  assert.equal(await db.prepare('SELECT status FROM batches WHERE id = ?').bind(expired.id).first('status'), 'interrupted');
  await assert.rejects(staleUpload.uploadPart(1, '应已被中止'));
  await activeUpload.uploadPart(1, '活跃分片可以继续');
  await tick(now + 4 * minute);
  assert.equal(await lastRun(), now);
  await tick(now + 16 * minute);
  assert.equal(await lastRun(), now + 16 * minute);
  assert.equal(await bucket.head(orphanTemplate), null);
  assert(await bucket.head(validTemplate));
});
