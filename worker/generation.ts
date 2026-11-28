import { ZipWriter } from '@zip.js/zip.js';
import { cell, tokens, visibility, type History, type Output, type Project } from '../shared/model';
import { attachment, readBytes } from './http';
import { rasterSize } from './pictures';
import { checkRevision, filename, getPicture, InputError, integer, maxOutputs, maxOutputBytes, MiB, revision } from './rules';
import { archiveKey, partKey, type Env } from './store';

// 生成批次允许上传和申请打包的时长。
export const runningFor = 30 * 60_000;
const packageFor = 15 * 60_000;
const multipartSize = 8 * MiB;
type RecordRow = {
  id: string; project_id: string; project_name: string; revision: number; owner: string; user: string;
  started: number; status: History['status']; outputs: string; count: number; error: string | null;
  lease: string | null; lease_until: number | null; archive_key: string | null;
};

export function inspect(project: Project, selection: Record<string, unknown>) {
  checkRevision(project, revision(selection.revision));
  if (!Array.isArray(selection.pictureIds) || !selection.pictureIds.length ||
      selection.pictureIds.length > 30 || selection.pictureIds.some(id => typeof id !== 'string'))
    throw new InputError('请选择至少一张模板。');
  const pictures = [...new Set<string>(selection.pictureIds)].map(id => getPicture(project, id));
  if (selection.rows != null && (!Array.isArray(selection.rows) || selection.rows.length > project.rows.length))
    throw new InputError('所选数据行不存在。');
  const rows = selection.rows == null ? project.rows.map((_, i) => i)
    : [...new Set(selection.rows.map(row => integer(row, '所选数据行', 0, project.rows.length - 1)))];
  if (!rows.length) throw new InputError('请先填写数据表，或在表中加入一行用于固定模板。');
  if (rows.length * pictures.length > maxOutputs) throw new InputError(`一次最多生成 ${maxOutputs} 张图片，请分批处理。`);
  const checks = pictures.flatMap(picture => picture.layers.filter(layer => layer.visible && (layer.when || layer.text)).map(layer =>
    ({ picture: picture.name, name: layer.name, when: layer.when, tokens: [...new Set(tokens(layer.text))] })));
  const issues = new Set<string>();
  const issue = (msg: string) => { if (issues.size < 30) issues.add(msg); };
  const used = new Map<string, number>(), names = new Map<number, string>();
  for (const index of rows) {
    const row = project.rows[index];
    const label = `第 ${index + 1} 行 · `;
    const fallback = '第' + String(index + 1).padStart(4, '0') + '行';
    const name = project.fileColumn ? filename(cell(row, project.fileColumn), fallback) : fallback;
    const key = name.toLowerCase();
    const seen = used.get(key);
    if (seen !== undefined) issue(`${label}与第 ${seen + 1} 行的文件名「${name}」重复。`);
    else used.set(key, index);
    names.set(index, name);
    for (const check of checks) {
      if (check.when) {
        const show = visibility(cell(row, check.when));
        if (show === null) issue(`${label}显隐列「${check.when}」请输入是、否、1、0 或 True、False。`);
        if (!show) continue;
      }
      for (const token of check.tokens) {
        if (!cell(row, token).trim()) issue(`${label}${check.picture}的「${check.name}」缺少字段「${token}」的值。`);
      }
    }
  }
  const outputs: Output[] = [];
  if (!issues.size) {
    const used = new Set<string>();
    for (const picture of pictures) {
      const base = filename(picture.name, '模板');
      let folder = base;
      for (let i = 2; used.has(folder.toLowerCase()); i++) folder = `${base} (${i})`;
      used.add(folder.toLowerCase());
      for (const row of rows) outputs.push({
        pictureId: picture.id, row, path: `${folder}/${names.get(row)}.png`, width: picture.width, height: picture.height
      });
    }
  }
  return { outputs, issues: [...issues] };
}

function history(row: RecordRow): History {
  const late = row.status === 'running' && row.started < Date.now() - runningFor ||
    row.status === 'packaging' && (row.lease_until ?? 0) < Date.now();
  return {
    id: row.id, projectId: row.project_id, projectName: row.project_name, user: row.user,
    started: new Date(row.started).toISOString(), status: late ? 'interrupted' : row.status, count: row.count, error: row.error
  };
}

export class Generation {
  constructor(readonly env: Env) {}

  async history(projectId: string | null) {
    const where = projectId ? 'WHERE project_id = ?' : '';
    return (await this.env.DB.prepare(`SELECT id, project_id, project_name, user, started, status, count, error, lease_until
      FROM batches ${where} ORDER BY started DESC LIMIT 200`).bind(...(projectId ? [projectId] : [])).all<RecordRow>())
      .results.map(history);
  }

  async start(project: Project, selection: Record<string, unknown>, user: { id: string; name: string }) {
    const plan = inspect(project, selection);
    if (plan.issues.length) throw new InputError(plan.issues[0], 422);
    const db = this.env.DB, id = crypto.randomUUID(), now = Date.now();
    const add = db.prepare(`INSERT INTO batches (id, project_id, project_name, revision, owner, user, started, status, outputs, count)
      SELECT ?, ?, ?, ?, ?, ?, ?, 'running', ?, ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ? AND revision = ?)
      AND (SELECT count(*) FROM batches WHERE owner = ? AND
        ((status = 'running' AND started > ?) OR (status = 'packaging' AND lease_until > ?))) < 5`)
      .bind(id, project.id, project.name, project.revision, user.id, user.name, now, JSON.stringify(plan.outputs), plan.outputs.length,
        project.id, project.revision, user.id, now - runningFor, now);
    const pictures = [...new Set(plan.outputs.map(output => output.pictureId))];
    const link = db.prepare(`INSERT INTO batch_assets SELECT ?, value FROM json_each(?) WHERE EXISTS (SELECT 1 FROM batches WHERE id = ?)`)
      .bind(id, JSON.stringify(pictures), id);
    const [inserted] = await db.batch([add, link]);
    if (inserted.meta.changes !== 1) {
      if (await db.prepare('SELECT revision FROM projects WHERE id = ?').bind(project.id).first('revision') !== project.revision)
        throw new InputError('项目已被同事更新，请重新打开项目。', 409);
      throw new InputError('当前账号还有多批图片正在生成，请稍后重试。', 429);
    }
    return { id, outputs: plan.outputs };
  }

  private async record(id: string) {
    const row = await this.env.DB.prepare('SELECT * FROM batches WHERE id = ?').bind(id).first<RecordRow>();
    if (!row) throw new InputError('生成记录不存在。', 404);
    return row;
  }

  private async owned(id: string, user: string) {
    const row = await this.record(id);
    if (row.owner !== user) throw new InputError('只有创建者可以操作本批生成。', 403);
    return row;
  }

  // 写入 PNG，并在并发删除项目或结束批次时撤销迟到的文件写入。
  async upload(id: string, index: number, user: string, request: Request) {
    const row = await this.owned(id, user);
    if (row.status !== 'running' || row.started < Date.now() - runningFor)
      throw new InputError('本批已结束。', 409);
    const output = (JSON.parse(row.outputs) as Output[])[integer(index, '图片编号', 0, row.count - 1)];
    const bytes = await readBytes(request, maxOutputBytes);
    const size = rasterSize(bytes);
    if (size.format !== 'png' || size.width !== output.width || size.height !== output.height)
      throw new InputError('PNG 尺寸与模板不一致。');
    const key = partKey(id, index);
    await this.env.FILES.put(key, bytes, { httpMetadata: { contentType: 'image/png' } });
    const status = await this.env.DB.prepare('SELECT status FROM batches WHERE id = ?').bind(id).first<string>('status');
    if (status !== 'running' && status !== 'packaging') {
      await this.env.FILES.delete(key);
      throw new InputError(status ? '本批已结束。' : '生成记录不存在。', status ? 409 : 404);
    }
  }

  // 管理打包租约和结束状态，防止迟到的 ZIP 在项目删除后留存。
  async finish(id: string, user: string, error: string | null, ctx: ExecutionContext) {
    const row = await this.owned(id, user);
    if (row.status === 'complete') return history(row);
    const db = this.env.DB;
    const parts = Array.from({ length: row.count }, (_, index) => partKey(id, index));
    // 结束后回收已提交的中间图片。
    function cleanup(env: Env) {
      ctx.waitUntil(env.FILES.delete(parts).catch(err => console.warn('batch cleanup failed', { id, error: String(err) })));
    }
    if (error !== null) {
      const result = await db.prepare(`UPDATE batches SET status = 'failed', error = ? WHERE id = ? AND status = 'running'`)
        .bind(error, id).run();
      if (result.meta.changes === 1) cleanup(this.env);
      return history(await this.record(id));
    }
    const lease = crypto.randomUUID(), now = Date.now();
    const claimed = await db.prepare(`UPDATE batches SET status = 'packaging', lease = ?, lease_until = ? WHERE id = ?
      AND ((status = 'running' AND started >= ?) OR (status = 'packaging' AND lease_until < ?))`)
      .bind(lease, now + packageFor, id, now - runningFor, now).run();
    if (claimed.meta.changes !== 1) throw new InputError('此批正在打包或已结束。', 409);
    const key = archiveKey(id, lease);
    try {
      const outputs = JSON.parse(row.outputs) as Output[];
      // 登记 R2 分片上传，项目删除及租约过期后均可主动中止。
      const track = async (uploadId: string) => {
        const tracked = await db.prepare(`INSERT INTO batch_uploads (key, batch_id, lease, upload_id)
          SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM batches WHERE id = ? AND status = 'packaging' AND lease = ?)`)
          .bind(key, id, lease, uploadId, id, lease).run();
        if (tracked.meta.changes !== 1) throw new InputError('本批已结束或被另一任务接手。', 409);
      };
      // 上传已完成或确认中止后移除跟踪行。
      const untrack = async () => { await db.prepare('DELETE FROM batch_uploads WHERE key = ?').bind(key).run(); };
      await pack(this.env.FILES, parts, outputs, key, track, untrack);
      const result = await db.prepare(`UPDATE batches SET status = 'complete', archive_key = ?, lease = NULL, lease_until = NULL
        WHERE id = ? AND lease = ?`).bind(key, id, lease).run();
      if (result.meta.changes !== 1) throw new InputError('本批已由另一打包任务接手。', 409);
    } catch (cause) {
      // D1 写入结果不确定时先确认当前引用，已经提交的 ZIP 必须保留。
      const current = await db.prepare('SELECT * FROM batches WHERE id = ?').bind(id).first<RecordRow>();
      if (current?.archive_key === key && current.status === 'complete') {
        cleanup(this.env);
        return history(current);
      }
      await this.env.FILES.delete(key);
      if (!current) throw new InputError('生成记录不存在。', 404);
      await db.prepare(`UPDATE batches SET status = 'running', lease = NULL, lease_until = NULL WHERE id = ? AND lease = ?`)
        .bind(id, lease).run();
      throw cause;
    }
    cleanup(this.env);
    return history({ ...row, status: 'complete' });
  }

  async download(id: string, request: Request) {
    const row = await this.record(id);
    if (row.status !== 'complete' || !row.archive_key) throw new InputError('图片包暂不可下载。', 404);
    const requested = request.headers.get('Range');
    const headers = new Headers({
      'Content-Type': 'application/zip', 'Accept-Ranges': 'bytes',
      'Content-Disposition': attachment(filename(row.project_name, '图片') + '-PNG.zip')
    });
    let start: number | undefined, length: number | undefined;
    if (requested) {
      const meta = await this.env.FILES.head(row.archive_key);
      if (!meta) throw new InputError('图片包暂不可下载。', 404);
      const range = /^bytes=(\d*)-(\d*)$/.exec(requested);
      if (range && (range[1] || range[2])) {
        const end = range[1] ? Math.min(range[2] ? Number(range[2]) : meta.size - 1, meta.size - 1) : meta.size - 1;
        start = range[1] ? Number(range[1]) : Math.max(0, meta.size - Number(range[2]));
        if (Number.isSafeInteger(start) && start >= 0 && start <= end) {
          length = end - start + 1;
          headers.set('Content-Range', `bytes ${start}-${end}/${meta.size}`);
        }
      }
      if (!length) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${meta.size}` } });
    }
    const file = await this.env.FILES.get(row.archive_key, length ? { range: { offset: start!, length } } : undefined);
    if (!file) throw new InputError('图片包暂不可下载。', 404);
    headers.set('Content-Length', String(length ?? file.size));
    headers.set('ETag', file.httpEtag);
    return new Response(file.body, { status: length ? 206 : 200, headers });
  }
}

// 流式生成 ZIP，并登记与中止未完成的 R2 分片上传。
async function pack(bucket: R2Bucket, keys: string[], outputs: Output[], destination: string,
  track: (id: string) => Promise<void>, untrack: () => Promise<void>) {
  const upload = await bucket.createMultipartUpload(destination, { httpMetadata: { contentType: 'application/zip' } });
  const parts: R2UploadedPart[] = [];
  const buffer = new Uint8Array(multipartSize);
  let filled = 0;
  // 将已填充的缓冲区写入一个 R2 分片。
  async function flush() {
    if (!filled) return;
    parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, filled)));
    filled = 0;
  }
  const sink = new WritableStream<Uint8Array>({
    async write(value) {
      for (let start = 0; start < value.length;) {
        const count = Math.min(buffer.length - filled, value.length - start);
        buffer.set(value.subarray(start, start + count), filled);
        filled += count;
        start += count;
        if (filled === buffer.length) await flush();
      }
    },
    close: flush
  });
  const zip = new ZipWriter(sink, { level: 0, zip64: true, useWebWorkers: false, useCompressionStream: false });
  try {
    await track(upload.uploadId);
    for (const [index, output] of outputs.entries()) {
      const file = await bucket.get(keys[index]);
      if (!file) throw new InputError(`还有图片未上传（第 ${index + 1} 张），请重试。`, 409);
      await zip.add(output.path, file.body);
    }
    await zip.close();
    await upload.complete(parts);
  } catch (error) {
    try {
      await upload.abort();
      await untrack();
    } catch (cleanupError) {
      console.warn('打包分片待清理', { key: destination, error: String(cleanupError) });
    }
    throw error;
  }
  await untrack();
}
