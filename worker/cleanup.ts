import type { Project } from '../shared/model';
import { runningFor } from './generation';
import { InputError } from './rules';
import { archiveKey, assetKey, Workspace, type Env } from './store';

const filePageSize = 100;
const projectPageSize = 8;
const templateGrace = 15 * 60_000;
const cleanupLease = 16 * 60_000;
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const templatePattern = new RegExp(`^templates/(${uuid})$`, 'i');
const partPattern = new RegExp(`^parts/(${uuid})/\\d+\\.png$`, 'i');
const archivePattern = new RegExp(`^archives/(${uuid})/${uuid}\\.zip$`, 'i');
type BatchRef = { id: string; status: string; archive_key: string | null; lease: string | null; lease_until: number | null };
type UploadRef = { key: string; upload_id: string };
type CursorColumn = 'template_cursor' | 'part_cursor' | 'archive_cursor';
type Cursors = Record<CursorColumn | 'project_cursor', string | null>;

// 同步清理已删除项目的模板、PNG 分片和所有 ZIP 版本。
export async function removeProject(env: Env, workspace: Workspace, project: Project) {
  const batches = await workspace.remove(project);
  let complete = true;
  if (project.pictures.length)
    complete = await tryCleanup(project.id, () => env.FILES.delete(project.pictures.map(picture => assetKey(picture.id))));
  for (const id of batches) {
    if (!await removeBatchFiles(env, id)) complete = false;
  }
  return complete;
}

// 先删除数据库中的批次和模板关联，再同步删除该批次的文件。
export async function removeBatch(env: Env, id: string) {
  const removed = await env.DB.prepare('DELETE FROM batches WHERE id = ? RETURNING id').bind(id).first('id');
  if (!removed) throw new InputError('生成记录不存在。', 404);
  return removeBatchFiles(env, id);
}

// 中止该批次的分片上传，再清理所有临时 PNG 和 ZIP。
async function removeBatchFiles(env: Env, id: string) {
  let complete = true;
  // 单个上传中止失败时，继续尝试清理该批次的其他文件。
  const uploadsCleared = await tryCleanup(id, async () => {
    const uploads = await env.DB.prepare('SELECT key, upload_id FROM batch_uploads WHERE batch_id = ?').bind(id).all<UploadRef>();
    for (const upload of uploads.results) {
      if (!await tryCleanup(id, () => abortUpload(env, upload))) complete = false;
    }
  });
  const partsCleared = await tryCleanup(id, () => removePrefix(env.FILES, `parts/${id}/`));
  const archivesCleared = await tryCleanup(id, () => removePrefix(env.FILES, `archives/${id}/`));
  return complete && uploadsCleared && partsCleared && archivesCleared;
}

// 每页删除后从前缀开头重新读取，直到所有关联文件都已删除。
async function removePrefix(bucket: R2Bucket, prefix: string) {
  for (;;) {
    const page = await bucket.list({ prefix, limit: 1000 });
    if (!page.objects.length) return;
    await bucket.delete(page.objects.map(file => file.key));
  }
}

// 记录可重试的清理错误，让其他资源继续清理。
async function tryCleanup(id: string, operation: () => Promise<void>) {
  try {
    await operation();
    return true;
  } catch (error) {
    console.warn('资源清理待重试', { id, error: String(error) });
    return false;
  }
}

// 在每分钟触发时按配置间隔领取任务，持有 D1 租约避免重复扫描。
export async function runCleanup(env: Env, scheduledTime: number) {
  const minutes = Number(env.CLEANUP_MINUTES);
  if (!Number.isSafeInteger(minutes) || minutes < 0) throw new Error('cleanupMinutes 必须是非负整数。');
  if (minutes === 0) return;
  const now = Date.now();
  const state = await env.DB.prepare(`UPDATE cleanup_state SET last_started = ?, lease_until = ?
    WHERE id = 1 AND last_started <= ? AND lease_until <= ? RETURNING project_cursor, template_cursor, part_cursor, archive_cursor`)
    .bind(scheduledTime, now + cleanupLease, scheduledTime - minutes * 60_000, now).first<Cursors>();
  if (!state) return;
  try {
    await cleanProjects(env, state.project_cursor);
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM batches WHERE id IN (SELECT b.id FROM batches b
        LEFT JOIN projects p ON p.id = b.project_id WHERE p.id IS NULL LIMIT 100)`),
      env.DB.prepare(`UPDATE batches SET status = 'interrupted', lease = NULL, lease_until = NULL
        WHERE id IN (SELECT id FROM batches WHERE (status = 'running' AND started < ?) OR
          (status = 'packaging' AND lease_until < ?) LIMIT 100)`).bind(scheduledTime - runningFor, scheduledTime)
    ]);
    const uploads = await env.DB.prepare(`SELECT u.key, u.upload_id FROM batch_uploads u
      WHERE NOT EXISTS (SELECT 1 FROM batches b WHERE b.id = u.batch_id AND b.status = 'packaging' AND b.lease = u.lease)
      LIMIT 10`).all<UploadRef>();
    for (const upload of uploads.results) {
      try { await abortUpload(env, upload); }
      catch (error) { console.warn('打包分片待清理', { key: upload.key, error: String(error) }); }
    }
    const unindexed = await env.DB.prepare(`SELECT 1 FROM projects p LEFT JOIN project_asset_versions v
      ON p.id = v.project_id AND p.revision = v.revision WHERE v.project_id IS NULL LIMIT 1`).first();
    // 全部旧项目建好索引之前，暂缓模板对象扫描，避免误删仍在使用的旧原图。
    if (!unindexed) await cleanFiles(env, 'template_cursor', state.template_cursor, scheduledTime);
    await cleanFiles(env, 'part_cursor', state.part_cursor, scheduledTime);
    await cleanFiles(env, 'archive_cursor', state.archive_cursor, scheduledTime);
  } finally {
    await env.DB.prepare('UPDATE cleanup_state SET lease_until = 0 WHERE id = 1 AND last_started = ?').bind(scheduledTime).run();
  }
}

// 先中止 R2 分片上传，再删除跟踪行以便失败时重试。
async function abortUpload(env: Env, upload: UploadRef) {
  try { await env.FILES.resumeMultipartUpload(upload.key, upload.upload_id).abort(); }
  catch (error) {
    // 分片可能已由 R2 生命周期规则回收，明确不存在时可移除跟踪行。
    if (!/NoSuchUpload|specified multipart upload does not exist/i.test(String(error))) throw error;
  }
  await env.DB.prepare('DELETE FROM batch_uploads WHERE key = ?').bind(upload.key).run();
}

// 分页清理无表头的遗留数据，为旧项目建立模板引用索引。
async function cleanProjects(env: Env, cursor: string | null) {
  const workspace = new Workspace(env.DB);
  const page = (await env.DB.prepare(`SELECT p.id, p.revision, v.revision AS indexed FROM projects p
    LEFT JOIN project_asset_versions v ON v.project_id = p.id WHERE p.id > ? ORDER BY p.id LIMIT ?`)
    .bind(cursor ?? '', projectPageSize).all<{ id: string; revision: number; indexed: number | null }>()).results;
  for (const item of page) {
    try {
      const project = await workspace.get(item.id);
      const columns = new Set(project.columns);
      const keys = Object.keys(project.columnOrder ?? {});
      const orphan = (key: string) => !columns.has(key);
      if (keys.some(orphan) || project.rows.some(row => Object.keys(row).some(orphan))) {
        const keep = ([key]: [string, unknown]) => columns.has(key);
        await workspace.save({ ...project, rows: project.rows.map(row => Object.fromEntries(Object.entries(row).filter(keep))),
          columnOrder: Object.fromEntries(Object.entries(project.columnOrder ?? {}).filter(keep)) });
      } else if (project.revision !== item.indexed) {
        await workspace.indexLegacy(project);
      }
    } catch (error) {
      if (!(error instanceof InputError) || (error.status !== 404 && error.status !== 409)) throw error;
      // 同事已更新或删除项目，新版本会在后续扫描重新读取。
    }
  }
  await env.DB.prepare('UPDATE cleanup_state SET project_cursor = ? WHERE id = 1')
    .bind(page.length === projectPageSize ? page.at(-1)!.id : null).run();
}

// 扫描一个 R2 分页，保护正在上传的模板和正在生成或打包的图片。
async function cleanFiles(env: Env, column: CursorColumn, cursor: string | null, now: number) {
  const target = {
    template_cursor: { prefix: 'templates/', pattern: templatePattern },
    part_cursor: { prefix: 'parts/', pattern: partPattern },
    archive_cursor: { prefix: 'archives/', pattern: archivePattern }
  }[column];
  const page = await env.FILES.list({ prefix: target.prefix, cursor: cursor ?? undefined, limit: filePageSize });
  const files = page.objects.flatMap(file => {
    const id = target.pattern.exec(file.key)?.[1];
    return id ? [{ file, id }] : [];
  });
  const ids = JSON.stringify([...new Set(files.map(item => item.id))]);
  let remove: string[] = [];
  if (files.length && column === 'template_cursor') {
    const referenced = new Set((await env.DB.prepare(`SELECT DISTINCT picture_id FROM project_assets
      WHERE picture_id IN (SELECT value FROM json_each(?))`).bind(ids).all<{ picture_id: string }>()).results.map(row => row.picture_id));
    // R2 上传先于 D1 引用提交，留出写入宽限期后再删除未索引对象。
    remove = files.filter(({ file, id }) => file.uploaded.getTime() < now - templateGrace && !referenced.has(id)).map(({ file }) => file.key);
  } else if (files.length) {
    const rows = await env.DB.prepare(`SELECT id, status, archive_key, lease, lease_until FROM batches
      WHERE id IN (SELECT value FROM json_each(?))`).bind(ids).all<BatchRef>();
    const batches = new Map(rows.results.map(batch => [batch.id, batch]));
    for (const { file, id } of files) {
      const batch = batches.get(id);
      const packing = batch?.status === 'packaging' && (batch.lease_until ?? 0) >= now;
      if (column === 'part_cursor' && (batch?.status === 'running' || packing)) continue;
      if (column === 'archive_cursor' && (batch?.archive_key === file.key ||
          (packing && batch.lease && archiveKey(id, batch.lease) === file.key))) continue;
      remove.push(file.key);
    }
  }
  if (remove.length) await env.FILES.delete(remove);
  await env.DB.prepare(`UPDATE cleanup_state SET ${column} = ? WHERE id = 1`).bind(page.truncated ? page.cursor : null).run();
}
