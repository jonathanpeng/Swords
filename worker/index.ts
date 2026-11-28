import type { Project } from '../shared/model';
import { bootstrap, changePassword, createAccount, currentUser, listAccounts, login, logout, publicAccount } from './auth';
import { removeBatch, removeProject, runCleanup } from './cleanup';
import { Generation, inspect } from './generation';
import { attachment, empty, noStore, readForm, readJson } from './http';
import { readPicture } from './pictures';
import { checkRevision, checkRows, column, entry, filename, getPicture, InputError, integer, layersFor, maxAssets,
  maxAssetBytes, maxColumnRank, maxColumns, maxTableBytes, requiredColumns, revision, text, withColumns } from './rules';
import { excelType, exportCsv, exportExcel, importSheet } from './sheets';
import { assetKey, type Env, Workspace } from './store';

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = Response.json.bind(Response);
const notFound = () => new InputError('找不到该接口。', 404);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return noStore(await route(request, env, ctx));
    } catch (error) {
      if (error instanceof InputError) return noStore(json({ message: error.message }, { status: error.status }));
      console.error('swords request failed', { method: request.method, path: new URL(request.url).pathname, error: String(error) });
      return noStore(json({ message: '服务器暂时无法完成操作，请稍后重试。' }, { status: 500 }));
    }
  },
  // 由 Cloudflare Cron 触发，使用 D1 记录间隔和扫描进度。
  async scheduled(controller: ScheduledController, env: Env) {
    await runCleanup(env, controller.scheduledTime);
  }
} satisfies ExportedHandler<Env>;

// 处理经过会话和请求来源校验的 API 请求。
async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method;
  const path = url.pathname.replace(/\/$/, '');
  if (!path.startsWith('/api/')) throw notFound();
  if (method !== 'GET' && method !== 'HEAD' && request.headers.get('X-Sword-Request') !== '1')
    throw new InputError('无效的请求来源。', 403);

  const user = await currentUser(env, request);
  if (path === '/api/session' && method === 'GET')
    return json({ user: user ? publicAccount(user) : null, configured: await bootstrap(env) });
  if (path === '/api/login' && method === 'POST') return login(env, request, await readJson(request, 4096));
  if (!user) throw new InputError('登录已失效，请重新登录。', 401);
  if (path === '/api/logout' && method === 'POST') return empty(await logout(env, request, user));
  if (path === '/api/password' && method === 'PUT')
    return empty(await changePassword(env, request, user, await readJson(request, 4096)));
  if (path === '/api/accounts' && (method === 'GET' || method === 'POST')) {
    if (!user.admin) throw new InputError('只有管理员可以管理团队账号。', 403);
    return json(method === 'GET' ? await listAccounts(env) : await createAccount(env, await readJson(request, 4096)));
  }

  const workspace = new Workspace(env.DB);
  const generation = new Generation(env);
  if (path === '/api/projects') {
    if (method === 'GET') return json({ projects: await workspace.list() });
    if (method === 'POST') return json(await workspace.create(text((await readJson(request, 4096)).name, '项目名称')));
  }
  if (path === '/api/history' && method === 'GET') return json(await generation.history(url.searchParams.get('projectId')));
  const [, , group, id, section, child, tail, extra] = path.split('/');
  if (!id || !idPattern.test(id) || extra !== undefined) throw notFound();
  if (group === 'history') {
    if (!section && method === 'DELETE') {
      return await removeBatch(env, id) ? empty()
        : json({ message: '生成记录已删除，部分文件暂未清理。' }, { status: 202 });
    }
    if (section === 'images' && child && /^\d{1,4}$/.test(child) && !tail && method === 'PUT') {
      await generation.upload(id, Number(child), user.id, request);
      return empty();
    }
    if (section === 'finish' && !child && method === 'POST') {
      const { error } = await readJson(request, 4096);
      return json(await generation.finish(id, user.id, typeof error === 'string' && error ? error.slice(0, 350) : null, ctx));
    }
    if (section === 'download' && !child && method === 'GET') return generation.download(id, request);
  }
  if (group !== 'projects') throw notFound();
  const project = await workspace.get(id);
  if (!section) {
    if (method === 'GET') return json(project);
    if (method === 'PUT') return json(await workspace.save(updateProject(project, await readJson(request))));
    if (method === 'DELETE') {
      checkRevision(project, revision(url.searchParams.get('revision')));
      return await removeProject(env, workspace, project) ? empty()
        : json({ message: '项目已删除，部分文件暂未清理。' }, { status: 202 });
    }
  }
  if (section === 'copy' && !child && method === 'POST') {
    const input = await readJson(request, 4096);
    checkRevision(project, revision(input.revision));
    return json(await workspace.duplicate(project, text(input.name, '副本名称'), env.FILES), { status: 201 });
  }
  if (section === 'pictures') {
    if (!child && method === 'POST') {
      if (project.pictures.length >= maxAssets) throw new InputError(`每个项目最多 ${maxAssets} 张模板。`);
      const { file, fields } = await readForm(request, maxAssetBytes);
      checkRevision(project, revision(fields.get('revision')));
      const name = text(file.name.split(/[\\/]/).at(-1)?.replace(/\.[^.]+$/, ''), '模板名称');
      const { picture, bytes } = await readPicture(file, name);
      project.pictures.push(picture);
      withColumns(project, project.columns);
      const key = assetKey(picture.id);
      await env.FILES.put(key, bytes);
      try {
        return json(await workspace.save(project));
      } catch (error) {
        // Only delete a template when the revision conflict proves it was never committed.
        if (error instanceof InputError && error.status === 409) await env.FILES.delete(key);
        throw error;
      }
    }
    if (child && idPattern.test(child)) {
      const picture = getPicture(project, child);
      if (!tail && method === 'DELETE') {
        checkRevision(project, revision(url.searchParams.get('revision')));
        project.pictures = project.pictures.filter(item => item.id !== child);
        const updated = await workspace.save(project, child);
        ctx.waitUntil(env.FILES.delete(assetKey(child)).catch(error => console.warn('template cleanup failed', { child, error: String(error) })));
        return json(updated);
      }
      if (tail === 'asset' && method === 'GET') {
        const file = await env.FILES.get(assetKey(child));
        if (!file) throw new InputError('模板文件不存在。', 404);
        const headers = new Headers({ 'Content-Type': picture.format === 'svg' ? 'image/svg+xml' : `image/${picture.format}`,
          'Content-Length': String(file.size), ETag: file.httpEtag });
        if (picture.format === 'svg') {
          headers.set('Content-Disposition', attachment('模板.svg'));
          headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
        }
        return new Response(file.body, { headers });
      }
    }
  }
  if (section === 'table' && !tail) {
    if (child === 'preview' && method === 'POST') {
      const { file } = await readForm(request, maxTableBytes);
      const table = await importSheet(file);
      const missing = [...new Set([...requiredColumns(project), ...(project.fileColumn ? [project.fileColumn] : [])])]
        .filter(key => !table.columns.includes(key));
      if (missing.length) throw new InputError(`表格缺少正在使用的字段「${missing.join('、')}」。`);
      return json(table);
    }
    if (method === 'GET' && (child === 'csv' || child === 'xlsx')) {
      if (!project.columns.length) throw new InputError('请先添加表格字段。');
      const csv = child === 'csv';
      return new Response(csv ? exportCsv(project) : exportExcel(project), { headers: {
        'Content-Type': csv ? 'text/csv; charset=utf-8' : excelType,
        'Content-Disposition': attachment(filename(project.name, '项目') + '参数表.' + child)
      } });
    }
  }
  if (section === 'generation' && !tail && method === 'POST') {
    if (child === 'check') return json(inspect(project, await readJson(request, 64 * 1024)));
    if (!child) return json(await generation.start(project, await readJson(request, 64 * 1024), user));
  }
  throw notFound();
}

function updateProject(project: Project, request: Record<string, unknown>): Project {
  checkRevision(project, revision(request.revision));
  if (!Array.isArray(request.pictures) || !Array.isArray(request.columns) ||
      request.pictures.length !== project.pictures.length || request.columns.length > maxColumns)
    throw new InputError('保存内容与当前项目模板不匹配。');
  const unique = new Set<string>();
  const pictures = request.pictures.map(item => {
    const update = entry(item), id = text(update.id, '模板编号', 40);
    if (unique.has(id)) throw new InputError('保存内容与当前项目模板不匹配。');
    unique.add(id);
    const picture = getPicture(project, id);
    return { ...picture, name: text(update.name, '模板名称'), layers: layersFor(picture, update.layers) };
  });
  let order = project.columnOrder;
  if (request.columnOrder != null) {
    const pairs = Object.entries(entry(request.columnOrder));
    if (pairs.length > maxColumns) throw new InputError('字段排序号数量无效。');
    order = Object.fromEntries(pairs.map(([key, value]) => [column(key), integer(value, '字段排序号', 0, maxColumnRank)]));
  }
  const updated = withColumns({ ...project, pictures, name: text(request.name, '项目名称'), columnOrder: order }, request.columns);
  updated.fileColumn = request.fileColumn == null || request.fileColumn === '' ? null : column(request.fileColumn);
  if (updated.fileColumn && !updated.columns.includes(updated.fileColumn)) throw new InputError('找不到文件名字段。');
  updated.rows = checkRows(request.rows, updated.columns);
  return updated;
}
