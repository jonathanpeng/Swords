import type { Project, ProjectSummary } from '../shared/model';
import type { InferEnv, UnwrapConfig } from 'cf/config';
import { InputError, encoder, maxProjectBytes } from './rules';

type WorkerConfig = UnwrapConfig<UnwrapConfig<typeof import('../cloudflare.config').default>['worker']>;
export type Env = Omit<InferEnv<WorkerConfig>, 'PASSWORD_PEPPER'> & {
  PASSWORD_PEPPER?: string;
  ADMIN_NAME?: string;
  ADMIN_PASSWORD?: string;
};

function chunks(project: Project) {
  const serialized = JSON.stringify(project);
  if (encoder.encode(serialized).length > maxProjectBytes) throw new InputError('项目参数和图层数据超过 12 MiB，请拆分项目。', 413);
  const output: string[] = [];
  for (let start = 0; start < serialized.length;) {
    let end = Math.min(start + 400_000, serialized.length);
    if (end < serialized.length && /[\uD800-\uDBFF]/.test(serialized[end - 1])) end--;
    output.push(serialized.slice(start, end));
    start = end;
  }
  return output;
}

export class Workspace {
  constructor(readonly db: D1Database) {}

  async list() {
    return (await this.db.prepare(`SELECT id, name, picture_count AS pictures, row_count AS rows
      FROM projects ORDER BY created DESC, id DESC`).all<ProjectSummary>()).results;
  }

  async get(id: string): Promise<Project> {
    const result = await this.db.prepare(`SELECT data FROM project_chunks WHERE project_id = ?
      ORDER BY position`).bind(id).all<{ data: string }>();
    if (!result.results.length) throw new InputError('项目不存在。', 404);
    return JSON.parse(result.results.map(row => row.data).join('')) as Project;
  }

  // 创建一个可独立编辑的空团队项目。
  async create(name: string): Promise<Project> {
    return this.insert({ id: crypto.randomUUID(), name, revision: 0, columns: [], rows: [], pictures: [], fileColumn: null, columnOrder: {} });
  }

  // 复制已读取的项目数据，并为每张模板保存独立的原图。
  async duplicate(source: Project, name: string, files: R2Bucket): Promise<Project> {
    const copy: Project = { ...source, id: crypto.randomUUID(), name, revision: 0,
      pictures: source.pictures.map(picture => ({ ...picture, id: crypto.randomUUID() })) };
    const parts = chunks(copy);
    const written: string[] = [];
    try {
      for (const [index, original] of source.pictures.entries()) {
        const file = await files.get(assetKey(original.id));
        if (!file) throw new InputError(`模板「${original.name}」的原图不存在，请重新上传后再复制。`, 409);
        const key = assetKey(copy.pictures[index].id);
        written.push(key);
        // 逐张传输 R2 数据流，避免同时缓存大图。
        await files.put(key, file.body);
      }
    } catch (error) {
      if (written.length) {
        try { await files.delete(written); }
        catch (cleanupError) { console.warn('project copy cleanup failed', { id: copy.id, error: String(cleanupError) }); }
      }
      throw error;
    }
    // 入库响应异常时交由定期清理核对引用，避免误删已提交副本的文件。
    return this.insert(copy, parts);
  }

  // 事务写入项目、数据分片及模板引用，复制成功前团队列表不会看到半成品。
  private async insert(project: Project, parts = chunks(project)): Promise<Project> {
    const add = this.db.prepare('INSERT INTO project_chunks VALUES (?, ?, ?)');
    await this.db.batch([
      this.db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?)').bind(project.id, project.name,
        project.revision, crypto.randomUUID(), project.pictures.length, project.rows.length, Date.now()),
      ...parts.map((data, index) => add.bind(project.id, index, data)),
      this.db.prepare('INSERT INTO project_assets SELECT ?, value FROM json_each(?)')
        .bind(project.id, JSON.stringify(project.pictures.map(picture => picture.id))),
      this.db.prepare('INSERT INTO project_asset_versions VALUES (?, ?)').bind(project.id, project.revision)
    ]);
    return project;
  }

  // 保存项目及其模板引用，版本检查和更新在同一个事务内完成。
  async save(project: Project, removedPicture?: string): Promise<Project> {
    const updated = { ...project, revision: project.revision + 1 };
    const token = crypto.randomUUID();
    const matching = 'EXISTS (SELECT 1 FROM projects WHERE id = ? AND write_token = ?)';
    const protect = ` AND NOT EXISTS (SELECT 1 FROM batch_assets a JOIN batches b ON a.batch_id = b.id
      WHERE a.picture_id = ? AND ((b.status = 'running' AND b.started > ?) OR
        (b.status = 'packaging' AND b.lease_until > ?)))`;
    const write = this.db.prepare(`UPDATE projects SET name = ?, revision = ?, write_token = ?, picture_count = ?, row_count = ?
      WHERE id = ? AND revision = ?${removedPicture ? protect : ''}`).bind(updated.name, updated.revision, token, updated.pictures.length,
        updated.rows.length, updated.id, project.revision, ...(removedPicture ? [removedPicture, Date.now() - 1_800_000, Date.now()] : []));
    const erase = this.db.prepare(`DELETE FROM project_chunks WHERE project_id = ? AND ${matching}`).bind(updated.id, updated.id, token);
    const add = this.db.prepare(`INSERT INTO project_chunks SELECT ?, ?, ? WHERE ${matching}`);
    const parts = chunks(updated).map((data, index) => add.bind(updated.id, index, data, updated.id, token));
    const [result] = await this.db.batch([write, erase, ...parts, ...this.assetIndex(updated, matching, token)]);
    if (result.meta.changes !== 1) {
      if (removedPicture && await this.db.prepare('SELECT revision FROM projects WHERE id = ?').bind(updated.id).first('revision') === project.revision)
        throw new InputError('此模板正在生成图片，完成后可移除。', 409);
      throw new InputError('项目已被同事更新。请复制需要保留的改动，再重新打开项目。', 409);
    }
    return updated;
  }

  // 对旧版项目建立索引，保留项目的原版本号。
  async indexLegacy(project: Project) {
    const matching = 'EXISTS (SELECT 1 FROM projects WHERE id = ? AND revision = ?)';
    await this.db.batch(this.assetIndex(project, matching, project.revision));
  }

  // 生成受版本条件保护的模板引用更新语句。
  private assetIndex(project: Project, matching: string, version: string | number) {
    const ids = JSON.stringify(project.pictures.map(picture => picture.id));
    return [
      this.db.prepare(`DELETE FROM project_assets WHERE project_id = ? AND ${matching}`).bind(project.id, project.id, version),
      this.db.prepare(`INSERT INTO project_assets SELECT ?, value FROM json_each(?) WHERE ${matching}`)
        .bind(project.id, ids, project.id, version),
      this.db.prepare(`INSERT OR REPLACE INTO project_asset_versions SELECT ?, ? WHERE ${matching}`)
        .bind(project.id, project.revision, project.id, version)
    ];
  }

  // 按版本事务删除项目和生成记录，返回待清理的批次编号。
  async remove(project: Project) {
    const matching = 'EXISTS (SELECT 1 FROM projects WHERE id = ? AND revision = ?)';
    const [batches, removed] = await this.db.batch<{ id: string }>([
      this.db.prepare(`DELETE FROM batches WHERE project_id = ? AND ${matching} RETURNING id`)
        .bind(project.id, project.id, project.revision),
      this.db.prepare('DELETE FROM projects WHERE id = ? AND revision = ? RETURNING id').bind(project.id, project.revision)
    ]);
    if (removed.results.length !== 1) throw new InputError('项目已被同事更新，请重新打开项目。', 409);
    return batches.results.map(batch => batch.id);
  }
}

export const assetKey = (id: string) => `templates/${id}`;
export const archiveKey = (id: string, attempt: string) => `archives/${id}/${attempt}.zip`;
export const partKey = (id: string, index: number) => `parts/${id}/${index}.png`;
