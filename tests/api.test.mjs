import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { unzipSync, strFromU8 } from 'fflate';
import { localRuntime } from '../scripts/local.mjs';

function png(width, height, large = false) {
  const integer = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const chunk = (name, data) => {
    const content = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([integer(data.length), content, integer(crc32(content))]);
  };
  const header = Buffer.concat([integer(width), integer(height), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    ...(large ? [chunk('tEXt', Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(9 * 1024 * 1024, 65)]))] : []),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}

test('空库、账号、共享项目、不同尺寸模板、CSV/XLSX 和 R2 分片 ZIP', async t => {
  const password = 'Swords-api-test-2026';
  const runtime = await localRuntime({ pages: true,
    secrets: { PASSWORD_PEPPER: 'isolated test pepper only 123456789', ADMIN_PASSWORD: password } });
  t.after(() => runtime.dispose());
  const query = async (path, { method = 'GET', session, body, headers: extra, source = true } = {}) => {
    const headers = new Headers(extra);
    if (source) headers.set('X-Sword-Request', '1');
    if (session) headers.set('Cookie', session);
    if (body instanceof FormData) {
      const encoded = new Response(body);
      headers.set('Content-Type', encoded.headers.get('Content-Type'));
      body = new Uint8Array(await encoded.arrayBuffer());
    } else if (body && !(body instanceof Uint8Array)) {
      body = JSON.stringify(body); headers.set('Content-Type', 'application/json');
    }
    return runtime.dispatchFetch('http://localhost' + path, { method, headers, body });
  };
  const ok = async response => {
    const res = await response;
    assert.equal(res.ok, true, await res.clone().text());
    return res;
  };
  const get = async (...args) => (await ok(query(...args))).json();
  const makeSession = async (name, current = password) => {
    const login = await ok(query('/api/login', { method: 'POST', body: { name, password: current } }));
    assert.match(login.headers.get('Set-Cookie'), /HttpOnly; SameSite=Strict/);
    return login.headers.get('Set-Cookie').split(';', 1)[0];
  };
  const home = await ok(query('/'));
  assert.match(await home.text(), /Swords · 图片批量工作台/);
  assert.equal((await query('/frontend/ocr.js')).status, 200);
  assert.deepEqual(await get('/api/session'), { user: null, configured: true });
  assert.equal((await query('/api/projects')).status, 401);
  assert.equal((await query('/api/login', { method: 'POST', source: false })).status, 403);
  const session = await makeSession('admin');
  const using = (method, body) => ({ method, body, session });
  assert.deepEqual(await get('/api/projects', { session }), { projects: [] });
  assert.equal((await query('/api/projects/example', using('POST', {}))).status, 404);

  let project = await get('/api/projects', using('POST', { name: 'Team project' }));
  const path = '/api/projects/' + project.id;
  const templates = [['Template-A', 9, 6], ['Template-B', 7, 10]];
  const dimensions = templates.map(([, width, height]) => [width, height]);
  for (const [name, width, height] of templates) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><script>alert(1)</script>` +
      '<rect width="6" height="6" fill="#ffffff" onload="alert(1)"/><text id="Label">{{名称}}</text></svg>';
    const form = new FormData();
    form.set('file', new File([svg], name + '.svg'));
    form.set('revision', String(project.revision));
    project = await get(path + '/pictures', using('POST', form));
  }
  const [first, second] = project.pictures;
  assert.deepEqual(project.pictures.map(({ width, height }) => [width, height]), dimensions);
  assert.deepEqual(project.columns, ['名称']);
  const svgText = await (await ok(query(path + '/pictures/' + first.id + '/asset', { session }))).text();
  assert.doesNotMatch(svgText, /<script|onload/);
  assert.match(svgText, /data-sword-layer="s2"/);

  const csv = new FormData();
  csv.set('file', new File(['名称,编号,展示\nHello,0001,1\n,0002,0'], 'data.csv'));
  const sheet = await get(path + '/table/preview', using('POST', csv));
  project.pictures.forEach(picture => { picture.layers[1].when = '展示'; });
  const draft = { ...project, ...sheet, fileColumn: '编号', columnOrder: { 编号: 1, 名称: 2, 展示: 3 } };
  project = await get(path, using('PUT', draft));
  assert.deepEqual(project.columns, ['编号', '名称', '展示']);
  assert.equal((await query(path, using('PUT', draft))).status, 409);
  // 模拟编辑行号后的保存，验证重新读取、表格导出及生成均使用新顺序。
  project = await get(path, using('PUT', { ...project, rows: [...project.rows].reverse() }));
  assert.deepEqual(project.rows.map(row => row.编号), ['0002', '0001']);
  assert.deepEqual((await get(path, { session })).rows, project.rows);
  const xlsx = await (await ok(query(path + '/table/xlsx', { session }))).arrayBuffer();
  const xml = strFromU8(unzipSync(new Uint8Array(xlsx))['xl/worksheets/sheet1.xml']);
  assert.match(xml, /0001/);
  const imported = new FormData();
  imported.set('file', new File([xlsx], 'export.xlsx'));
  assert.deepEqual(await get(path + '/table/preview', using('POST', imported)), { columns: project.columns, rows: project.rows });

  const selection = { revision: project.revision, pictureIds: [first.id, second.id], rows: [1] };
  const run = await get(path + '/generation', using('POST', selection));
  assert.equal(run.outputs.length, 2);
  assert.deepEqual(run.outputs.map(({ width, height }) => [width, height]), dimensions);
  assert.equal((await query(path + '/pictures/' + first.id + '?revision=' + project.revision, using('DELETE'))).status, 409);
  assert.equal((await query('/api/history/' + run.id + '/finish', using('POST', {}))).status, 409);
  for (const [i, output] of run.outputs.entries()) {
    const file = png(output.width, output.height, i === 0);
    assert.equal((await ok(query('/api/history/' + run.id + '/images/' + i, using('PUT', file)))).status, 204);
  }
  const finished = await get('/api/history/' + run.id + '/finish', using('POST', {}));
  assert.equal(finished.status, 'complete');
  const archive = '/api/history/' + run.id + '/download';
  const range = await ok(query(archive, { session, headers: { Range: 'bytes=0-3' } }));
  assert.equal(range.status, 206);
  assert.equal(Buffer.from(await range.arrayBuffer()).toString('hex'), '504b0304');
  const zip = await (await ok(query(archive, { session }))).arrayBuffer();
  assert(zip.byteLength > 8 * 1024 * 1024);
  assert.deepEqual(Object.keys(unzipSync(new Uint8Array(zip))), ['Template-A/0001.png', 'Template-B/0001.png']);
  assert.equal((await get('/api/history?projectId=' + project.id, { session }))[0].status, 'complete');

  await ok(query('/api/accounts', using('POST', { name: 'member', password })));
  const member = await makeSession('member');
  assert.equal((await get(path, { session: member })).name, 'Team project');
  assert.equal((await query('/api/accounts', { session: member })).status, 403);
  assert.equal((await query(archive, { session: member, headers: { Range: 'bytes=0-3' } })).status, 206);
  const change = await ok(query('/api/password', { method: 'PUT', session: member, body: { current: password, password: password + '-new' } }));
  assert.equal((await query(path, { session: member })).status, 401);
  const renewed = change.headers.get('Set-Cookie').split(';', 1)[0];
  assert.equal((await query(path, { session: renewed })).status, 200);

  // 建立另一个活跃批次，验证它与单条记录删除互相隔离。
  const active = await get(path + '/generation', using('POST', selection));
  assert.equal((await query('/api/history/' + active.id + '/images/0', using('PUT', png(...dimensions[0])))).status, 204);
  const bucket = await runtime.getR2Bucket('FILES', 'swords-api');
  const db = await runtime.getD1Database('DB', 'swords-api');
  // 使用成员账号复制有历史记录的项目，检查副本的元数据、图层绑定和独立原图。
  const copyBody = { name: 'Team project copy', revision: project.revision };
  const copyPath = path + '/copy';
  assert.equal((await query(copyPath, { method: 'POST', body: copyBody })).status, 401);
  assert.equal((await query(copyPath, { ...using('POST', copyBody), source: false })).status, 403);
  assert.equal((await query(copyPath, using('POST', { ...copyBody, revision: project.revision - 1 }))).status, 409);
  const copyResponse = await ok(query(copyPath, { method: 'POST', body: copyBody, session: renewed }));
  assert.equal(copyResponse.status, 201);
  const copied = await copyResponse.json();
  const copiedPath = '/api/projects/' + copied.id;
  assert.notEqual(copied.id, project.id);
  assert.deepEqual(copied, { ...project, ...copyBody, revision: 0, id: copied.id, pictures: project.pictures.map((picture, index) =>
    ({ ...picture, id: copied.pictures[index].id })) });
  assert.deepEqual(await get(copiedPath, { session }), copied);
  assert.deepEqual(await get('/api/history?projectId=' + copied.id, { session }), []);
  assert.deepEqual((await get('/api/projects', { session })).projects.find(item => item.id === copied.id),
    { id: copied.id, name: copyBody.name, pictures: 2, rows: 2 });
  for (const [index, picture] of copied.pictures.entries()) {
    const original = project.pictures[index];
    assert.notEqual(picture.id, original.id);
    assert.equal(await (await ok(query(copiedPath + '/pictures/' + picture.id + '/asset', { session }))).text(),
      await (await ok(query(path + '/pictures/' + original.id + '/asset', { session }))).text());
    assert.equal(await db.prepare('SELECT project_id FROM project_assets WHERE picture_id = ?').bind(picture.id).first('project_id'), copied.id);
  }
  copied.rows[0].名称 = 'Changed in copy';
  const savedCopy = await get(copiedPath, using('PUT', copied));
  assert.deepEqual(await get(path, { session }), project);

  // 模拟第二张原图丢失，第一张已复制的原图应回收，团队列表不得出现残缺项目。
  const missingKey = 'templates/' + project.pictures[1].id;
  const originalBytes = await (await bucket.get(missingKey)).arrayBuffer();
  const objectsBefore = (await bucket.list({ prefix: 'templates/' })).objects.length;
  const projectsBefore = (await get('/api/projects', { session })).projects.length;
  await bucket.delete(missingKey);
  try {
    assert.equal((await query(copyPath, using('POST', copyBody))).status, 409);
    assert.equal((await get('/api/projects', { session })).projects.length, projectsBefore);
    assert.equal((await bucket.list({ prefix: 'templates/' })).objects.length, objectsBefore - 1);
  } finally {
    await bucket.put(missingKey, originalBytes);
  }
  await bucket.put(`archives/${run.id}/${crypto.randomUUID()}.zip`, '未提交的旧包');
  const lease = crypto.randomUUID();
  const multipart = await bucket.createMultipartUpload(`archives/${active.id}/${lease}.zip`);
  await multipart.uploadPart(1, '正在打包的分片');
  await db.batch([
    db.prepare("UPDATE batches SET status = 'packaging', lease = ?, lease_until = ? WHERE id = ?")
      .bind(lease, Date.now() + 60_000, active.id),
    db.prepare('INSERT INTO batch_uploads VALUES (?, ?, ?, ?)').bind(multipart.key, active.id, lease, multipart.uploadId)
  ]);

  // 删除单条已完成记录时，同时清除 ZIP、遗留 PNG 和登记的分片上传。
  const single = await get(path + '/generation', using('POST', { ...selection, pictureIds: [first.id] }));
  const item = '/api/history/' + single.id;
  await ok(query(item + '/images/0', using('PUT', png(...dimensions[0]))));
  assert.equal((await get(item + '/finish', using('POST', {}))).status, 'complete');
  const latePart = `parts/${single.id}/1.png`;
  await bucket.put(latePart, '遗留 PNG');
  const staleLease = crypto.randomUUID();
  const staleUpload = await bucket.createMultipartUpload(`archives/${single.id}/${staleLease}.zip`);
  await staleUpload.uploadPart(1, '遗留打包分片');
  await db.prepare('INSERT INTO batch_uploads VALUES (?, ?, ?, ?)').bind(staleUpload.key, single.id, staleLease, staleUpload.uploadId).run();
  assert.equal((await query(item, { method: 'DELETE' })).status, 401);
  assert.equal((await query(item, { ...using('DELETE'), source: false })).status, 403);
  assert.equal((await query(item, { method: 'DELETE', session: renewed })).status, 204);
  assert.equal((await query(item, using('DELETE'))).status, 404);
  assert.equal((await query(item + '/download', { session })).status, 404);
  assert.equal((await bucket.list({ prefix: `archives/${single.id}/` })).objects.length, 0);
  assert.equal(await bucket.head(latePart), null);
  await assert.rejects(staleUpload.uploadPart(2, '已删除的生成记录不能继续上传'));
  assert.equal(await db.prepare('SELECT batch_id FROM batch_assets WHERE batch_id = ?').bind(single.id).first('batch_id'), null);
  assert.equal(await db.prepare('SELECT key FROM batch_uploads WHERE batch_id = ?').bind(single.id).first('key'), null);
  assert.deepEqual(await get(path, { session }), project);
  assert.deepEqual(new Set((await get('/api/history?projectId=' + project.id, { session })).map(batch => batch.id)),
    new Set([run.id, active.id]));
  assert.equal((await query(archive, { session, headers: { Range: 'bytes=0-3' } })).status, 206);

  // 验证从 Pages 删除项目时，剩余的 D1 数据和 R2 实体均在返回前清理。
  const other = await get('/api/projects', using('POST', { name: 'Keep project' }));
  assert.equal((await query(path + '?revision=' + project.revision, { ...using('DELETE'), source: false })).status, 403);
  assert.equal((await query(path + '?revision=' + (project.revision - 1), using('DELETE'))).status, 409);
  assert.equal((await query(path + '?revision=' + project.revision, using('DELETE'))).status, 204);
  assert.equal((await query(path, { session })).status, 404);
  assert.equal((await query(archive, { session })).status, 404);
  assert.deepEqual(await get('/api/history?projectId=' + project.id, { session }), []);
  assert.equal((await get('/api/projects/' + other.id, { session })).name, 'Keep project');
  for (const picture of project.pictures) assert.equal(await bucket.head('templates/' + picture.id), null);
  assert.deepEqual(await get(copiedPath, { session }), savedCopy);
  for (const picture of copied.pictures)
    assert.equal((await query(copiedPath + '/pictures/' + picture.id + '/asset', { session })).status, 200);
  for (const output of [run, active]) {
    for (const prefix of ['parts', 'archives']) {
      assert.equal((await bucket.list({ prefix: `${prefix}/${output.id}/` })).objects.length, 0);
    }
  }
  assert.equal(await db.prepare('SELECT count(*) AS count FROM project_chunks WHERE project_id = ?')
    .bind(project.id).first('count'), 0);
  assert.equal(await db.prepare('SELECT count(*) AS count FROM batch_assets WHERE batch_id IN (?, ?)')
    .bind(run.id, active.id).first('count'), 0);
  await assert.rejects(multipart.uploadPart(2, '正在删除的项目不能继续上传'));
  assert.equal(await db.prepare('SELECT key FROM batch_uploads WHERE batch_id = ?').bind(active.id).first('key'), null);
});
