import { cell, clearAssets, guessColor, paint, replaceToken, tokens } from './render.js';
import { checked, columnRank, h, layerForm, login, maxColumnRank, pageSize, selected, smallTable, workspace } from './views.js';
import { applyLayerCode, layerCode } from './layer-code.js';
import type { Box, History, Layer, Picture, Project, ProjectSummary, Row, Sheet, User } from '../shared/model.js';

const root = document.querySelector<HTMLElement>('#app')!;
const dialog = document.querySelector<HTMLDialogElement>('#dialog')!;
const notice = document.querySelector<HTMLElement>('#notice')!;
const pictureFiles = document.querySelector<HTMLInputElement>('#pictures-file')!;
const tableFile = document.querySelector<HTMLInputElement>('#table-file')!;
export type EditorState = {
  user: User | null; configured: boolean; projects: ProjectSummary[]; project: Project | null;
  pictureId: string | null; tab: string; layerId: string | null; previewRow: number; page: number;
  history: History[]; dirty: boolean; mode: 'new' | 'replace' | null; language: string; busy: boolean;
};
const state: EditorState = {
  user: null, configured: true, projects: [], project: null, pictureId: null,
  tab: 'templates', layerId: null, previewRow: 0, page: 0, history: [],
  dirty: false, mode: null, language: 'auto', busy: false
};
const picture = () => state.project?.pictures.find(item => item.id === state.pictureId);
const activeLayer = () => picture()?.layers.find(item => item.id === state.layerId);
const scope = () => `/projects/${state.project.id}`;
let previewTimer: ReturnType<typeof setTimeout>;
let previewBounds = new Map<string, Box>();
let noticeTimer: ReturnType<typeof setTimeout>;
let selection: { start: { x: number; y: number } } | null;
let textSelection: [number, number] | undefined;
let importPreview: (Sheet & { columnOrder: Record<string, number> }) | null;

function columnRanks(project: Project) {
  return new Map(project.columns.map((key, index) => [key, columnRank(project, key, index)]));
}

function orderColumns(project: Project, keys: string[], ranks = columnRanks(project)) {
  let last = Math.max(0, ...keys.map(key => ranks.get(key) ?? 0));
  const order = new Map<string, number>(keys.map(key => {
    if (!ranks.has(key)) last = Math.min(last + 1, maxColumnRank);
    return [key, ranks.get(key) ?? last];
  }));
  return { columns: [...keys].sort((a, b) => order.get(a) - order.get(b)), columnOrder: Object.fromEntries(order) };
}

async function api(path: string, options: { method?: string; body?: Blob | FormData | object } = {}) {
  const headers = new Headers({ 'X-Sword-Request': '1' });
  const input = options.body;
  let body: BodyInit | undefined;
  if (input && !(input instanceof Blob || input instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(input);
  } else if (input instanceof Blob || input instanceof FormData) body = input;
  if (body instanceof Blob && body.type) headers.set('Content-Type', body.type);
  const response = await fetch('/api' + path, { method: options.method || 'GET', headers, body });
  if (response.ok) return response.status === 204 ? null : response.json();
  const data = await response.json().catch(() => ({}));
  const error = new Error(data.message || ({
    401: '登录已失效，请重新登录。', 403: '当前账号没有权限。', 429: '操作过于频繁，请稍后再试。'
  })[response.status] || '服务器暂时无法完成操作，请稍后重试。');
  throw Object.assign(error, { status: response.status });
}

const post = (path: string, body?: Blob | FormData | object) => api(path, { method: 'POST', body });
const put = (path: string, body?: Blob | FormData | object) => api(path, { method: 'PUT', body });

function announce(message: string, error = false) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.dataset.error = String(error);
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 8500 : 4000);
}

function showError(error: Error) {
  const inline = dialog.open ? dialog.querySelector<HTMLElement>('.inline-error') : null;
  if (inline) {
    inline.textContent = error.message;
    inline.hidden = false;
  } else announce(error.message, true);
}

function draw() {
  previewBounds.clear();
  root.innerHTML = state.user ? workspace(state) : login(state.configured);
  if (state.user && state.tab === 'templates') schedulePreview(0);
}

function markDirty() {
  state.dirty = true;
  const button = root.querySelector<HTMLButtonElement>('#save-button');
  if (button) button.disabled = false;
  const status = root.querySelector('#save-state');
  if (status) status.textContent = '有未保存的更改';
}

function refreshSummary(project: Project) {
  const summary = { id: project.id, name: project.name, pictures: project.pictures.length, rows: project.rows.length };
  const index = state.projects.findIndex(item => item.id === project.id);
  if (index < 0) state.projects.unshift(summary);
  else state.projects[index] = summary;
}

// 切换项目，或在删除后清空编辑状态和地址栏项目编号。
function useProject(project: Project | null) {
  state.project = project;
  state.pictureId = project?.pictures[0]?.id || null;
  state.layerId = null;
  state.previewRow = project?.rows.length ? 0 : -1;
  state.page = 0;
  state.tab = 'templates';
  state.mode = null;
  state.history = [];
  state.dirty = false;
  selection = null;
  const location = new URL(window.location.href);
  if (project) {
    refreshSummary(project);
    location.searchParams.set('project', project.id);
  } else {
    location.searchParams.delete('project');
  }
  window.history.replaceState(null, '', location);
  draw();
}

async function projectList() {
  const data = await api('/projects');
  state.projects = data.projects;
}

async function fetchHistory() {
  state.history = await api(`/history?projectId=${state.project.id}`);
}

function trackColumns() {
  const columns = new Set(state.project.columns);
  for (const image of state.project.pictures) {
    for (const layer of image.layers) {
      if (layer.when?.trim()) columns.add(columnName(layer.when));
      for (const key of tokens(layer.text)) columns.add(key);
    }
  }
  if (columns.size > 120) throw new Error('每个项目最多 120 个字段。');
  Object.assign(state.project, orderColumns(state.project, [...columns]));
}

// 保存团队项目，行号编辑可直接提交重排后的整张表。
async function save(report = true, redraw = true, rows?: Row[]) {
  if (!state.dirty && !rows) return;
  trackColumns();
  const project = state.project;
  root.inert = true;
  try {
    state.project = await put(scope(), {
      name: project.name, revision: project.revision, fileColumn: project.fileColumn,
      columns: project.columns, columnOrder: project.columnOrder, rows: rows ?? project.rows,
      pictures: project.pictures.map(({ id, name, layers }) => ({ id, name, layers }))
    });
  } finally {
    root.inert = false;
  }
  state.dirty = false;
  refreshSummary(state.project);
  if (redraw) draw();
  if (report) announce('已保存到团队项目。');
}

function modal(title, body) {
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${h(title)}</h2>
    <button type="button" class="icon-button" data-action="close" aria-label="关闭">×</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
}

// 渲染弹窗表单，设置弹窗可在底部左侧放置删除或移除按钮。
function form(name: string, content: string, label = '保存', destructive?: { action: string; label: string }) {
  const cancel = '<button class="button" type="button" data-action="close">取消</button>';
  const submit = `<button class="button ${name.startsWith('delete-') ? 'danger' : 'primary'}" type="submit">${label}</button>`;
  const leadingAction = destructive
    ? `<button class="button danger dialog-leading-action" type="button" data-action="${h(destructive.action)}">${h(destructive.label)}</button>`
    : '';
  return `<form class="dialog-body stack" data-form="${name}">${content}
      <p class="inline-error" role="alert" hidden></p>
      <div class="dialog-actions">${leadingAction}${cancel}${submit}</div></form>`;
}

function columnName(value) {
  const name = value.trim();
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,79}$/u.test(name))
    throw new Error('字段名最多 80 字，可使用文字、数字、空格、点、下划线和连字符。');
  return name;
}

function columnOptions(columns) {
  return `<datalist id="dialog-columns">${columns.map(key => `<option value="${h(key)}"></option>`).join('')}</datalist>`;
}

function schedulePreview(delay = 70) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updatePreview, delay);
}

let previewVersion = 0;
async function updatePreview() {
  const version = ++previewVersion;
  const target = root.querySelector('#art-image');
  const status = root.querySelector<HTMLElement>('#preview-status');
  const image = picture();
  if (!target || !image || !status) return;
  const current = state.project;
  try {
    const bounds = new Map();
    const result = await paint(current, image, current.rows[state.previewRow] || null, bounds);
    if (target.isConnected && version === previewVersion) {
      target.replaceChildren(result);
      previewBounds = bounds;
      status.hidden = true;
      if (!selection) showBox();
    }
  } catch (error) {
    if (target.isConnected && version === previewVersion) {
      status.textContent = error.message || '模板无法预览。';
      status.hidden = false;
    }
  }
}

function showBox(box: Box | null | undefined = activeLayer()?.frame ?? previewBounds.get(state.layerId)) {
  const marker = root.querySelector<HTMLElement>('#selection-box');
  const image = picture();
  if (!marker || !image) return;
  marker.hidden = !box || (!!state.mode && !selection);
  if (marker.hidden) return;
  Object.assign(marker.style, {
    left: `${box.x / image.width * 100}%`, top: `${box.y / image.height * 100}%`,
    width: `${box.w / image.width * 100}%`, height: `${box.h / image.height * 100}%`
  });
}

function point(event: PointerEvent, board: Element, image: Picture) {
  const rect = board.getBoundingClientRect();
  return {
    x: Math.round(image.width * Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))),
    y: Math.round(image.height * Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)))
  };
}

function boxBetween(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

function makeLayer(text: string, frame: Box, source: boolean, color: string): Layer {
  return {
    id: crypto.randomUUID?.() || 'r-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(16)).join('-'),
    name: text.slice(0, 70).replace(/\s+/g, ' ').trim() || '文字',
    type: 'raster-text', visible: true, when: null, text, frame: { ...frame },
    source: source ? { ...frame } : null, color, bold: false, x: 0, y: 0, scale: 1,
    originalText: source ? text : null, originalColor: source ? color : null, originalBold: source ? false : null
  };
}

async function addMarked(box, replace) {
  const image = picture();
  if (!image || image.layers.length >= 300) throw new Error('每张模板最多 300 个图层。');
  const color = replace ? await guessColor(state.project, image, box) : '#172423';
  if (picture() !== image) return;
  const layer = makeLayer('新文字', box, replace, color);
  if (replace) layer.originalText = null;
  image.layers.push(layer);
  state.layerId = layer.id;
  state.mode = null;
  markDirty();
  draw();
  const input = root.querySelector<HTMLTextAreaElement>('#layer-text');
  input?.focus();
  input?.select();
}

async function recognize(quiet = false) {
  const image = picture();
  const project = state.project;
  if (!image || image.format === 'svg') return;
  if (!quiet) announce('正在识别原图文字…');
  const { recognizeText } = await import('./ocr.js');
  const detected = await recognizeText(project, image, state.language);
  const candidates = [];
  for (const line of detected) {
    if (!line.text.trim() || line.w < 1 || line.h < 1 || image.layers.length + candidates.length >= 300) continue;
    const frame = { x: line.x, y: line.y, w: line.w, h: line.h };
    if ([...image.layers, ...candidates].some(layer => layer.source && overlaps(layer.source, frame))) continue;
    const color = await guessColor(project, image, frame);
    candidates.push(makeLayer(line.text.slice(0, 1500), frame, true, color));
  }
  if (picture() !== image) return;
  if (candidates.length) {
    image.layers.push(...candidates);
    state.layerId = candidates[0].id;
    markDirty();
    draw();
  }
  if (!quiet || candidates.length === 0)
    announce(candidates.length ? `已新增 ${candidates.length} 个文字图层，请核对识别结果。` : '没有发现新的文字，可手动框选。');
}

function overlaps(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && y > 0 && w * y / Math.min(a.w * a.h, b.w * b.h) > 0.6;
}

function setCell(row: Row, key: string, value: string) {
  Object.defineProperty(row, key, { value, writable: true, enumerable: true, configurable: true });
}

function updateLayer(input: HTMLInputElement) {
  const layer = activeLayer();
  if (!layer) return;
  const [key, nested] = input.dataset.layerField.split('.');
  const number = input.type === 'number';
  if (number && input.value === '' && key !== 'fontSize' || number && input.value !== '' && !input.checkValidity()) return;
  const optional = ['when', 'font', 'color', 'align', 'cover', 'fontSize', 'bold'];
  const value = input.type === 'checkbox' ? input.checked : number && input.value ? Number(input.value)
    : key === 'bold' && input.value ? input.value === 'true'
    : !input.value && optional.includes(key) ? null : input.value;
  if (nested) layer[key][nested] = value;
  else layer[key] = value;
  markDirty();
  if (key === 'name') {
    const label = [...root.querySelectorAll<HTMLElement>('[data-layer-label]')].find(item => item.dataset.layerLabel === layer.id);
    if (label) label.textContent = layer.name;
  }
  showBox();
  schedulePreview();
}

function addRow() {
  if (state.project.rows.length >= 2000) throw new Error('每张参数表最多 2000 行。');
  state.project.rows.push({});
  state.page = Math.floor((state.project.rows.length - 1) / pageSize);
  if (state.previewRow < 0) state.previewRow = 0;
  markDirty();
  draw();
  root.querySelector<HTMLElement>(`[data-row="${state.project.rows.length - 1}"][data-col="0"]`)?.focus();
}

function displayImport(table: Sheet) {
  const project = state.project;
  const keys = new Set(table.columns);
  const ordered = orderColumns(project, [...project.columns.filter(key => keys.delete(key)), ...keys]);
  table = importPreview = { ...table, ...ordered };
  const issues = [];
  if (project.fileColumn) {
    const seen = new Set();
    let empty = 0;
    let duplicates = 0;
    for (const row of table.rows) {
      const value = cell(row, project.fileColumn).trim().toLowerCase();
      if (!value) empty++;
      else if (seen.has(value)) duplicates++;
      else seen.add(value);
    }
    if (empty) issues.push(`文件名列有 ${empty} 个空值，将使用行号命名。`);
    if (duplicates) issues.push(`文件名列有 ${duplicates} 个重复值，生成前需修正。`);
  }
  const textTokens = [...new Set(project.pictures.flatMap(p => p.layers.filter(l => l.visible && !l.when).flatMap(l => tokens(l.text))))];
  for (const key of textTokens.slice(0, 10)) {
    const missing = table.rows.filter(row => !cell(row, key).trim()).length;
    if (missing) issues.push(`字段「${key}」有 ${missing} 个空值。`);
  }
  modal('确认整表替换', form('replace-table', `<p>导入文件含 <strong>${table.rows.length} 行</strong>、<strong>${table.columns.length} 列</strong>，将替换当前项目的 ${project.rows.length} 行数据。</p>
    ${issues.length ? `<ul class="review-issues">${issues.map(issue => `<li>${h(issue)}</li>`).join('')}</ul>` : ''}
    ${smallTable(table)}`, '替换并保存'));
}

// 打开项目设置并在左侧提供删除项目入口。
function settings() {
  trackColumns();
  const project = state.project;
  modal('项目设置', form('settings', `<label>项目名称<input name="name" maxlength="100" value="${h(project.name)}" required></label>
    <label>生成文件名<select name="fileColumn"><option value="">使用数据行号</option>
    ${project.columns.map(key => `<option value="${h(key)}"${selected(key === project.fileColumn)}>${h(key)}</option>`).join('')}</select></label>`,
    '保存', { action: 'confirm-delete-project', label: '删除项目' }));
}

// 以当前选中的项目为复制来源，并为新项目预填可修改的名称。
function copyProjectDialog() {
  const project = state.project;
  const name = project.name.slice(0, 97).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + ' 副本';
  modal('复制项目', form('copy-project', `<p>从「${h(project.name)}」复制模板、图层绑定和参数表。</p>
    <label>副本名称<input name="name" maxlength="100" value="${h(name)}" required autofocus></label>`, '创建副本'));
}

// 打开当前模板的图层代码，可直接编辑，也可从其他模板粘贴。
function layerCodeDialog() {
  const image = picture();
  modal('模板代码', form('layer-code', `<p class="muted">当前模板「${h(image.name)}」。每行填写图层编号、名称和文字内容。图形图层填写前两项，参数写作 <code>{{字段名}}</code>。</p>
    <label>图层代码<textarea id="layer-code" class="layer-code-input" name="code" rows="12" wrap="off" spellcheck="false" required>${h(layerCode(image.layers))}</textarea></label>
    <div class="layer-code-tools">
      <label>匹配方式<select name="match">
        <option value="id">按图层编号</option><option value="name">按相同的图层名称</option>
        <option value="order">按目标模板代码顺序</option></select></label>
      <button type="button" class="button" data-action="copy-layer-code">复制代码</button>
    </div><p class="muted" id="code-copy-status" role="status" hidden></p>`, '解析并保存'));
}

// 复制当前代码。剪贴板受限时选中文字，便于使用系统快捷键。
async function copyLayerCode() {
  const input = dialog.querySelector<HTMLTextAreaElement>('#layer-code');
  const status = dialog.querySelector<HTMLElement>('#code-copy-status');
  try {
    await navigator.clipboard.writeText(input.value);
    status.textContent = '已复制模板代码。';
  } catch {
    input.focus();
    input.select();
    status.textContent = '已选中代码，可以使用系统快捷键复制。';
  }
  status.hidden = false;
}

function columnForm(key = null) {
  const project = state.project;
  const ranks = columnRanks(project);
  const rank = key === null ? Math.min(Math.max(0, ...ranks.values()) + 1, maxColumnRank) : ranks.get(key);
  modal(key === null ? '新增字段' : '编辑字段', form('column', `
    ${key === null ? '' : `<input type="hidden" name="previous" value="${h(key)}">`}
    <label>字段名<input name="key" maxlength="80" value="${h(key)}" required autofocus></label>
    <label>排序号<input name="rank" type="number" min="0" max="${maxColumnRank}" step="1" value="${rank}" required></label>
    <p class="muted">排序号越小，字段越靠前。</p>`, key === null ? '添加字段' : '保存字段'));
}

function editColumnReferences(previous, next) {
  const project = state.project;
  const edits = project.pictures.flatMap(image => image.layers).map(layer => ({
    layer, text: layer.text == null ? layer.text : replaceToken(layer.text, previous, next),
    when: layer.when === previous ? next : layer.when
  }));
  if (edits.some(({ text }) => text?.length > 1500)) throw new Error('改名后有图层的文字会超过 1500 字。');
  for (const { layer, text, when } of edits) Object.assign(layer, { text, when });
  for (const row of project.rows) {
    if (!Object.hasOwn(row, previous)) continue;
    if (next !== null) setCell(row, next, row[previous]);
    delete row[previous];
  }
  if (project.fileColumn === previous) project.fileColumn = next;
}

function generateDialog() {
  const { project, previewRow } = state;
  if (!project.pictures.length) throw new Error('请先上传至少一张模板。');
  if (!project.rows.length) throw new Error('请先在参数表新增数据行。固定内容也可以使用一条空白行。');
  modal('批量生成 PNG', form('generate', `<fieldset class="stack slim"><legend>模板</legend>
    ${project.pictures.map(image => `<label class="toggle-line"><input type="checkbox" name="picture" value="${image.id}" checked>
    <span>${h(image.name)} <small class="muted">${image.width} × ${image.height}</small></span></label>`).join('')}</fieldset>
    <label>生成范围<select name="rows"><option value="all">所有 ${project.rows.length} 行</option>
    ${previewRow >= 0 && project.rows[previewRow] ? `<option value="current">仅第 ${previewRow + 1} 行</option>` : ''}</select></label>
    <p class="muted">每张模板保留自己的尺寸。结果会打包为 ZIP，并保存到生成记录。</p>
    <div id="generation-issues"></div>`, '生成 PNG'));
}

function png(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(file => file ? resolve(file) : reject(new Error('无法生成 PNG。')), 'image/png'));
}

async function retryServerError(operation) {
  try { return await operation(); }
  catch (error) {
    if (error.status && error.status < 500) throw error;
    return operation();
  }
}

async function generate(data) {
  const pictureIds = data.getAll('picture');
  if (!pictureIds.length) throw new Error('请至少选择一张模板。');
  await save(false, false);
  const project = state.project;
  const request = { revision: project.revision, pictureIds, rows: data.get('rows') === 'current' ? [state.previewRow] : null };
  const plan = await post(scope() + '/generation/check', request);
  if (plan.issues.length) {
    dialog.querySelector('#generation-issues').innerHTML =
      `<ul class="review-issues" role="alert">${plan.issues.map(issue => `<li>${h(issue)}</li>`).join('')}</ul>`;
    draw();
    return;
  }
  const batch = await post(scope() + '/generation', request);
  modal('正在生成 PNG', `<div class="dialog-body stack"><label for="generation-progress" id="generation-label">已完成 0 / ${batch.outputs.length}</label>
    <progress id="generation-progress" max="${batch.outputs.length}" value="0"></progress>
    <p class="muted">请保持此页面打开，图片将自动保存到生成记录。</p></div>`);
  try {
    for (const [index, output] of batch.outputs.entries()) {
      const image = project.pictures.find(p => p.id === output.pictureId);
      const canvas = await paint(project, image, project.rows[output.row]);
      const file = await png(canvas);
      canvas.width = 1;
      await retryServerError(() => put(`/history/${batch.id}/images/${index}`, file));
      dialog.querySelector<HTMLProgressElement>('#generation-progress').value = index + 1;
      dialog.querySelector('#generation-label').textContent = `已完成 ${index + 1} / ${batch.outputs.length}`;
    }
    await retryServerError(() => post(`/history/${batch.id}/finish`, {}));
  } catch (error) {
    await post(`/history/${batch.id}/finish`, { error: error.message }).catch(() => {});
    dialog.close();
    state.tab = 'history';
    await fetchHistory().catch(() => {});
    draw();
    throw error;
  }
  state.tab = 'history';
  await fetchHistory();
  draw();
  modal('图片已生成', `<div class="dialog-body stack"><p>已生成 ${batch.outputs.length} 张 PNG。团队成员可以从生成记录下载。</p>
    <div class="dialog-actions"><button type="button" class="button" data-action="close">关闭</button>
    <a class="button primary" href="/api/history/${batch.id}/download">下载 ZIP</a></div></div>`);
}

async function accounts() {
  const entries = await api('/accounts');
  modal('团队账号', form('account', `<ul class="accounts">${entries.map(entry => `<li><strong>${h(entry.name)}</strong><span>${entry.admin ? '管理员' : '成员'}</span></li>`).join('')}</ul>
    <label>新成员账号<input name="name" maxlength="40" required></label>
    <label>初始密码<input type="password" name="password" minlength="12" maxlength="256" autocomplete="new-password" required></label>`, '添加成员'));
}

const actions: Record<string, (id?: string) => unknown> = {
  close: () => dialog.close(),
  'copy-project': copyProjectDialog,
  'layer-code': layerCodeDialog,
  'copy-layer-code': copyLayerCode,
  'new-project': () => modal('新建项目', form('project',
    '<label>项目名称<input name="name" maxlength="100" placeholder="例如，产品规格图" required></label>', '创建项目')),
  'open-project': async id => {
    if (state.project?.id === id) return;
    await save(false, false);
    useProject(await api('/projects/' + id));
  },
  tab: async tab => {
    trackColumns();
    state.tab = tab;
    state.mode = null;
    if (tab === 'history') await fetchHistory();
    draw();
  },
  save: () => save(),
  settings,
  upload: () => pictureFiles.click(),
  'select-picture': id => {
    state.pictureId = id;
    state.layerId = null;
    state.mode = null;
    draw();
  },
  'select-layer': id => {
    state.layerId = id;
    state.mode = null;
    selection = null;
    root.querySelector('.selection-help')?.remove();
    root.querySelector('#artboard').classList.remove('drawing');
    const previous = root.querySelector('.layer-item.active');
    previous?.classList.remove('active');
    previous?.removeAttribute('aria-current');
    const next = root.querySelector(`.layer-item[data-id="${CSS.escape(id)}"]`);
    next.classList.add('active');
    next.setAttribute('aria-current', 'true');
    root.querySelector('#layer-properties').innerHTML = layerForm(activeLayer(), picture(), state.project.columns);
    showBox();
    for (const animation of root.querySelector('#selection-box').getAnimations()) {
      animation.currentTime = 0;
      animation.play();
    }
  },
  'new-text': () => { state.mode = 'new'; draw(); root.querySelector('#artboard')?.scrollIntoView({ block: 'nearest' }); },
  'mark-text': () => { state.mode = 'replace'; draw(); root.querySelector('#artboard')?.scrollIntoView({ block: 'nearest' }); },
  'cancel-box': () => { state.mode = null; selection = null; draw(); },
  ocr: () => recognize(),
  // 打开模板设置并在左侧提供移除模板入口。
  'picture-settings': () => modal('模板设置', form('picture-settings',
    `<label>模板名称<input name="name" maxlength="100" value="${h(picture().name)}" required></label>`,
    '保存', { action: 'confirm-remove-picture', label: '移除模板' })),
  'confirm-remove-picture': () => modal('移除模板', form('remove-picture',
    `<p>从项目移除「${h(picture().name)}」。参数表和已经生成的图片包将保留。</p>`, '移除模板')),
  // 确认删除范围，并让键盘焦点落到取消按钮。
  'confirm-delete-project': () => {
    modal('删除项目', form('delete-project',
      `<p>将永久删除「${h(state.project.name)}」及其模板、参数数据、生成记录和图片包。此操作无法撤销。</p>`, '永久删除'));
    dialog.querySelector<HTMLButtonElement>('form [data-action="close"]')?.focus();
  },
  // 让用户确认目标批次及文件删除范围。
  'confirm-delete-batch': id => {
    const run = state.history.find(item => item.id === id);
    if (!run) return;
    const started = new Date(run.started).toLocaleString('zh-CN');
    modal('删除生成记录', form('delete-batch', `
      <input type="hidden" name="id" value="${h(run.id)}">
      <p>将永久删除 ${h(run.user)} 于 ${h(started)} 创建的生成记录及其图片包和临时文件。此操作无法撤销。</p>`,
    '永久删除'));
    dialog.querySelector<HTMLButtonElement>('form [data-action="close"]')?.focus();
  },
  'add-binding': () => {
    const input = root.querySelector<HTMLTextAreaElement>('#layer-text');
    if (!input) return;
    textSelection = [input.selectionStart, input.selectionEnd];
    modal('插入参数字段', form('binding', `<label>字段名<input name="key" maxlength="80" list="dialog-columns" required></label>
      ${columnOptions(state.project.columns)}<p class="muted">已有字段可在多张模板复用。新字段会自动加入参数表。</p>`, '插入'));
  },
  'raise-layer': () => moveLayer(1),
  'lower-layer': () => moveLayer(-1),
  'remove-layer': () => {
    picture().layers = picture().layers.filter(layer => layer.id !== state.layerId);
    state.layerId = null;
    markDirty();
    draw();
  },
  'add-column': () => columnForm(),
  'edit-column': columnForm,
  'remove-column': key => {
    const project = state.project;
    const bound = project.pictures.flatMap(image => image.layers)
      .filter(layer => layer.when === key || tokens(layer.text).includes(key)).length;
    modal('删除字段', form('remove-column', `
      <input type="hidden" name="key" value="${h(key)}">
      <p>删除「${h(key)}」及该列的所有数据。</p>
      ${bound ? `<p>相关的 ${bound} 个图层会移除此字段的文字参数或显隐条件。</p>` : ''}
      ${project.fileColumn === key ? '<p>生成文件名将改用行号。</p>' : ''}`, '删除字段'));
  },
  'add-row': addRow,
  // 用整张表的行号指定这条记录的新位置。
  'edit-row': id => {
    const rowNumber = Number(id) + 1;
    const count = state.project.rows.length;
    modal(`编辑第 ${rowNumber} 行的行号`, form('row-position', `
      <input type="hidden" name="from" value="${rowNumber}">
      <label>新行号<input type="number" name="position" value="${rowNumber}" min="1" max="${count}" step="1"
        aria-describedby="row-position-help" required autofocus></label>
      <p id="row-position-help" class="muted">输入 1 到 ${count}。保存后，此行会移到新行号，其余行顺次调整。</p>`, '保存行号'));
  },
  'remove-row': id => {
    state.project.rows.splice(Number(id), 1);
    state.page = Math.min(state.page, Math.max(0, Math.ceil(state.project.rows.length / pageSize) - 1));
    state.previewRow = Math.min(state.previewRow, state.project.rows.length - 1);
    markDirty();
    draw();
  },
  'preview-row': id => { state.previewRow = Number(id); state.tab = 'templates'; draw(); },
  'previous-page': () => { state.page--; draw(); },
  'next-page': () => { state.page++; draw(); },
  'import-table': () => tableFile.click(),
  export: async format => {
    await save(false);
    const link = document.createElement('a');
    link.href = '/api' + scope() + '/table/' + format;
    link.download = '';
    link.click();
  },
  generate: generateDialog,
  'refresh-history': async () => { await fetchHistory(); draw(); },
  accounts,
  password: () => modal('修改密码', form('password', `<label>当前密码<input type="password" name="current" maxlength="256" autocomplete="current-password" required></label>
    <label>新密码<input type="password" name="password" minlength="12" maxlength="256" autocomplete="new-password" required></label>`)),
  logout: async () => {
    await save(false, false);
    await post('/logout');
    clearAssets();
    state.user = state.project = null;
    state.projects = [];
    draw();
  }
};

function moveLayer(offset) {
  const layers = picture().layers;
  const from = layers.findIndex(layer => layer.id === state.layerId);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= layers.length) return;
  [layers[from], layers[to]] = [layers[to], layers[from]];
  markDirty();
  draw();
}

const forms: Record<string, (data: FormData) => unknown> = {
  login: async data => {
    state.user = await post('/login', Object.fromEntries(data));
    await openWorkspace();
  },
  project: async data => {
    await save(false, false);
    const project = await post('/projects', { name: data.get('name') });
    dialog.close();
    useProject(project);
  },
  // 先将当前草稿存入原项目，再打开包含该版本数据的副本。
  'copy-project': async data => {
    await save(false);
    const project = await post(scope() + '/copy', { name: data.get('name'), revision: state.project.revision });
    dialog.close();
    useProject(project);
    announce('已创建项目副本。');
  },
  // 暂存解析结果，通过现有项目保存流程校验字段和版本，失败时保留之前的草稿。
  'layer-code': async data => {
    const original = state.project;
    const wasDirty = state.dirty;
    const image = picture();
    const layers = applyLayerCode(image.layers, String(data.get('code') ?? ''), String(data.get('match') ?? ''));
    state.project = { ...original, pictures: original.pictures.map(item => item.id === image.id ? { ...item, layers } : item) };
    state.dirty = true;
    try { await save(false, false); }
    catch (error) {
      state.project = original;
      state.dirty = wasDirty;
      throw error;
    }
    dialog.close();
    draw();
    announce('模板代码已保存。');
  },
  settings: data => {
    state.project.name = String(data.get('name') ?? '').trim();
    state.project.fileColumn = String(data.get('fileColumn') ?? '') || null;
    markDirty();
    dialog.close();
    draw();
  },
  'picture-settings': data => {
    picture().name = String(data.get('name') ?? '').trim();
    markDirty();
    dialog.close();
    draw();
  },
  'remove-picture': async () => {
    const id = picture().id;
    await save(false, false);
    state.project = await api(`${scope()}/pictures/${id}?revision=${state.project.revision}`, { method: 'DELETE' });
    refreshSummary(state.project);
    state.pictureId = state.project.pictures[0]?.id || null;
    state.layerId = null;
    dialog.close();
    draw();
  },
  // 删除当前项目后清空该项目的编辑状态和模板缓存。
  'delete-project': async () => {
    const { id, revision } = state.project;
    const result = await api(`${scope()}?revision=${revision}`, { method: 'DELETE' });
    state.projects = state.projects.filter(project => project.id !== id);
    clearAssets();
    dialog.close();
    useProject(null);
    announce(result?.message || '项目及其资源已删除。', Boolean(result));
  },
  // 等待服务器完成清理，再从当前项目的历史列表移除该批次。
  'delete-batch': async data => {
    const id = String(data.get('id') ?? '');
    const result = await api(`/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.history = state.history.filter(run => run.id !== id);
    dialog.close();
    draw();
    announce(result?.message || '生成记录及其文件已删除。', Boolean(result));
  },
  binding: data => {
    const field = columnName(data.get('key'));
    const layer = activeLayer();
    if (!layer) return;
    const text = layer.text || '';
    const [start, end] = textSelection || [text.length, text.length];
    const value = text.slice(0, start) + '{{' + field + '}}' + text.slice(end);
    if (value.length > 1500) throw new Error('文字内容最多 1500 字。');
    if (state.project.columns.length >= 120 && !state.project.columns.includes(field))
      throw new Error('每张参数表最多 120 列。');
    if (!state.project.columns.includes(field))
      Object.assign(state.project, orderColumns(state.project, [...state.project.columns, field]));
    layer.text = value;
    markDirty();
    dialog.close();
    draw();
    root.querySelector<HTMLElement>('#layer-text')?.focus();
  },
  column: data => {
    const project = state.project;
    const previous = data.get('previous');
    const field = columnName(data.get('key'));
    const rank = Number(data.get('rank'));
    if (!Number.isInteger(rank) || rank < 0 || rank > maxColumnRank)
      throw new Error(`排序号须为 0 到 ${maxColumnRank} 的整数。`);
    if (field !== previous && project.columns.includes(field)) throw new Error('参数表已经存在同名字段。');
    if (previous === null && project.columns.length >= 120) throw new Error('每张参数表最多 120 列。');
    const columns = previous === null ? [...project.columns, field] : project.columns.map(key => key === previous ? field : key);
    const ranks = columnRanks(project);
    ranks.set(field, rank);
    if (previous !== null && previous !== field) editColumnReferences(previous, field);
    Object.assign(project, orderColumns(project, columns, ranks));
    markDirty();
    dialog.close();
    draw();
  },
  'remove-column': data => {
    const key = data.get('key');
    editColumnReferences(key, null);
    const project = state.project;
    Object.assign(project, orderColumns(project, project.columns.filter(field => field !== key)));
    markDirty();
    dialog.close();
    draw();
  },
  // 移动整条记录，保存成功后跳到目标页，并继续预览原来选中的记录。
  'row-position': async data => {
    const { rows } = state.project;
    const from = Number(data.get('from')) - 1;
    const to = Number(data.get('position')) - 1;
    if (![from, to].every(index => Number.isInteger(index) && index >= 0 && index < rows.length))
      throw new Error(`行号须为 1 到 ${rows.length} 的整数。`);
    if (from === to) { dialog.close(); return; }

    const preview = rows[state.previewRow];
    const ordered = rows.slice();
    const [moved] = ordered.splice(from, 1);
    ordered.splice(to, 0, moved);
    // 用副本提交顺序，保存失败时原表和未保存的单元格编辑仍可继续使用。
    await save(false, false, ordered);
    state.previewRow = ordered.indexOf(preview);
    state.page = Math.floor(to / pageSize);
    dialog.close();
    draw();
    root.querySelector<HTMLElement>(`[data-action="edit-row"][data-id="${to}"]`)?.focus();
    announce(`已将第 ${from + 1} 行移到第 ${to + 1} 行并保存。`);
  },
  'replace-table': async () => {
    const project = state.project;
    const previous = { rows: project.rows, columns: project.columns, columnOrder: project.columnOrder };
    const wasDirty = state.dirty;
    project.rows = importPreview.rows;
    project.columns = importPreview.columns;
    project.columnOrder = importPreview.columnOrder;
    markDirty();
    try {
      await save(false, false);
    } catch (error) {
      Object.assign(project, previous);
      state.dirty = wasDirty;
      draw();
      throw error;
    }
    state.page = 0;
    state.previewRow = state.project.rows.length ? 0 : -1;
    importPreview = null;
    state.tab = 'table';
    dialog.close();
    draw();
    announce('已替换并保存整张参数表。');
  },
  generate,
  account: async data => {
    await post('/accounts', Object.fromEntries(data));
    await accounts();
    announce('成员已添加。');
  },
  password: async data => {
    await put('/password', Object.fromEntries(data));
    dialog.close();
    announce('密码已更新。');
  }
};

async function openWorkspace() {
  await projectList();
  const projectId = new URLSearchParams(window.location.search).get('project');
  const item = state.projects.find(project => project.id === projectId) || state.projects[0];
  if (item) useProject(await api('/projects/' + item.id));
  else draw();
}

async function useAction(fn: () => unknown, source?: HTMLElement) {
  if (state.busy) return;
  state.busy = true;
  if (source) source.setAttribute('aria-busy', 'true');
  try { await fn(); }
  catch (error) { showError(error); }
  finally {
    state.busy = false;
    source?.removeAttribute('aria-busy');
  }
}

document.addEventListener('click', event => {
  const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action]');
  const action = button && actions[button.dataset.action];
  if (action) useAction(() => action(button.dataset.id), button);
});

document.addEventListener('submit', event => {
  const element = event.target as HTMLFormElement;
  const action = forms[element.dataset.form];
  if (!action) return;
  event.preventDefault();
  const data = new FormData(element);
  element.querySelector<HTMLElement>('.inline-error').hidden = true;
  useAction(async () => {
    try { await action(data); }
    catch (error) {
      if (element.dataset.form !== 'login') throw error;
      const alert = element.querySelector<HTMLElement>('.inline-error');
      alert.textContent = error.message;
      alert.hidden = false;
    }
  }, (event as SubmitEvent).submitter as HTMLElement | null);
});

root.addEventListener('input', event => {
  const input = event.target as HTMLInputElement;
  if (input.dataset.layerField) updateLayer(input);
  if (input.dataset.row !== undefined) {
    const key = state.project.columns[Number(input.dataset.col)];
    setCell(state.project.rows[Number(input.dataset.row)], key, input.value);
    markDirty();
  }
});

root.addEventListener('change', event => {
  const input = event.target as HTMLInputElement;
  if (input.dataset.layerField === 'when') {
    try {
      const layer = activeLayer();
      layer.when = input.value.trim() || null;
      trackColumns();
    } catch (error) { showError(error); }
  }
  if (input.dataset.control === 'language') state.language = input.value;
  if (input.dataset.control === 'preview-row') {
    state.previewRow = Number(input.value);
    draw();
    root.querySelector<HTMLElement>('[data-control="preview-row"]')?.focus();
  }
});

root.addEventListener('paste', event => {
  const input = event.target as HTMLInputElement;
  if (input.dataset.row === undefined) return;
  const value = event.clipboardData.getData('text/plain');
  if (!/[\t\n]/.test(value)) return;
  event.preventDefault();
  const rows = parseClipboard(value);
  const start = Number(input.dataset.row);
  const col = Number(input.dataset.col);
  const { project } = state;
  if (start + rows.length > 2000 || rows.some(row => col + row.length > project.columns.length || row.some(value => value.length > 1500))) {
    announce('粘贴范围超出参数表列数、2000 行或单元格长度限制。', true);
    return;
  }
  rows.forEach((values, offset) => {
    const index = start + offset;
    project.rows[index] ||= {};
    values.forEach((value, i) => setCell(project.rows[index], project.columns[col + i], value));
  });
  markDirty();
  draw();
  root.querySelector<HTMLElement>(`[data-row="${start}"][data-col="${col}"]`)?.focus();
  announce(`已粘贴 ${rows.length} 行数据。`);
});

function parseClipboard(input) {
  const lines = [];
  let line = [];
  let value = '';
  let quoted = false;
  const text = input.replace(/\r\n/g, '\n');
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"' && quoted && text[index + 1] === '"') {
      value += '"';
      index++;
    } else if (char === '"' && (quoted || value.length === 0)) {
      quoted = !quoted;
    } else if (!quoted && (char === '\t' || char === '\n')) {
      line.push(value);
      value = '';
      if (char === '\n') {
        lines.push(line);
        line = [];
      }
    } else value += char;
  }
  if (line.length || value || !lines.length) lines.push([...line, value]);
  return lines;
}

root.addEventListener('pointerdown', event => {
  const board = (event.target as Element).closest('#artboard');
  if (!board || !state.mode || !event.isPrimary || event.button !== 0) return;
  board.setPointerCapture(event.pointerId);
  selection = { start: point(event, board, picture()) };
  event.preventDefault();
});

root.addEventListener('pointermove', event => {
  const board = (event.target as Element).closest('#artboard');
  if (!selection || !board || !event.isPrimary) return;
  showBox(boxBetween(selection.start, point(event, board, picture())));
});

root.addEventListener('pointerup', event => {
  const board = (event.target as Element).closest('#artboard');
  if (!selection || !board || !event.isPrimary) return;
  const box = boxBetween(selection.start, point(event, board, picture()));
  selection = null;
  if (box.w < 3 || box.h < 3) return showBox();
  useAction(() => addMarked(box, state.mode === 'replace'));
});

root.addEventListener('pointercancel', () => { selection = null; showBox(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !dialog.open && state.mode) actions['cancel-box']();
});

pictureFiles.addEventListener('change', () => {
  const files = [...pictureFiles.files];
  pictureFiles.value = '';
  if (!files.length) return;
  useAction(async () => {
    await save(false, false);
    let uploaded = 0;
    const feedback = [];
    for (const file of files) {
      const body = new FormData();
      body.set('revision', String(state.project.revision));
      body.set('file', file);
      try {
        state.project = await post(scope() + '/pictures', body);
        state.pictureId = state.project.pictures.at(-1).id;
        state.layerId = null;
        state.mode = null;
        state.tab = 'templates';
        uploaded++;
        if (picture().format !== 'svg') {
          try { await recognize(true); }
          catch (error) { feedback.push(`${file.name} · ${error.message}`); }
          await save(false, false);
        }
      } catch (error) {
        feedback.push(`${file.name} · ${error.message}`);
        if (error.status === 409 || state.dirty) break;
      }
    }
    refreshSummary(state.project);
    draw();
    announce((uploaded ? `已上传 ${uploaded} 张模板。` : '') + feedback.join(' '), feedback.length > 0);
  });
});

tableFile.addEventListener('change', () => {
  const file = tableFile.files[0];
  tableFile.value = '';
  if (!file) return;
  useAction(async () => {
    await save(false);
    const body = new FormData();
    body.set('file', file);
    displayImport(await post(scope() + '/table/preview', body));
  });
});

dialog.addEventListener('cancel', event => { if (state.busy) event.preventDefault(); });
window.addEventListener('beforeunload', event => {
  if (state.dirty || state.busy) event.preventDefault();
});

try {
  Object.assign(state, await api('/session'));
  if (state.user) await openWorkspace();
  else draw();
} catch (error) {
  root.innerHTML = `<main class="splash"><h1>Swords</h1><p>${h(error.message)}</p><a class="button" href="/">重新连接</a></main>`;
}
