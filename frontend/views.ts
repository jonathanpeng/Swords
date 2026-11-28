import { cell, tokens, visible } from './render.js';
import type { Layer, Picture, Project, Row, Sheet } from '../shared/model.js';
import type { EditorState } from './app.js';

export const pageSize = 25;
export const maxColumnRank = 999999;
export const columnRank = (project: Project, key: string, index: number) => project.columnOrder && Object.hasOwn(project.columnOrder, key)
  ? project.columnOrder[key] : index + 1;
export const h = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
export const selected = condition => condition ? ' selected' : '';
export const checked = condition => condition ? ' checked' : '';
export const disabled = condition => condition ? ' disabled' : '';

const identity = `<span class="mark" aria-hidden="true"></span><span>Swords</span>`;
const button = (title, action, className = 'button') => `<button type="button" class="${className}" data-action="${action}">${title}</button>`;
const editTableIcon = '<path d="m4 16-.8 4 4-.8L19 7.4a2 2 0 0 0-2.8-2.8L4 16Zm10.5-9.5 2.8 2.8"/>';
const tableIcons = {
  'edit-column': editTableIcon,
  'edit-row': editTableIcon,
  'remove-column': '<path d="M4 7h16m-10 0V4h4v3M6 7l1 13h10l1-13m-8 4v5m4-5v5"/>',
  'preview-row': '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/>'
};
const tableIcon = (action, id, label, unavailable = false) => `<button type="button" class="table-icon${action === 'remove-column' ? ' danger' : ''}"
  data-action="${action}" data-id="${h(id)}" aria-label="${h(label)}" title="${h(label)}"${disabled(unavailable)}>
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round">${tableIcons[action]}</svg></button>`;
const formatLabel = { svg: 'SVG', png: 'PNG', jpeg: 'JPG' };
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });

export function login(configured: boolean) {
  return `<main class="entry">
    <section class="entry-identity">
      <div class="brand">${identity}</div>
      <div class="entry-copy">
        <p>图片批量工作台</p>
        <h1>一套数据，<br>多张成图。</h1>
        <p>管理图片模板、共享参数表和团队生成记录。</p>
      </div>
      <div class="entry-graphic" aria-hidden="true">
        <div class="sheet sheet-back"><i></i><i></i><i></i></div>
        <div class="sheet sheet-front"><i></i><i></i><i></i></div>
      </div>
    </section>
    <section class="entry-form">
      <h2>登录工作区</h2>
      <p class="muted">${configured ? '请使用团队管理员分配的账号。' : '请先由管理员完成服务器的初次配置。'}</p>
      <form data-form="login" class="stack">
        <label>账号<input name="name" maxlength="40" autocomplete="username" required${disabled(!configured)}></label>
        <label>密码<input name="password" type="password" autocomplete="current-password" maxlength="256" required${disabled(!configured)}></label>
        <p class="inline-error" role="alert" hidden></p>
        <button class="button primary" type="submit"${disabled(!configured)}>登录</button>
      </form>
    </section>
  </main>`;
}

function sidebar(state: EditorState) {
  return `<aside class="sidebar">
    <div class="section-heading"><h2>团队项目</h2><button class="icon-button" type="button" data-action="new-project" aria-label="新建项目" title="新建项目">+</button></div>
    <nav aria-label="团队项目" class="project-list">${state.projects.length ? state.projects.map(project => `
      <button type="button" class="project-link${state.project?.id === project.id ? ' current' : ''}" data-action="open-project" data-id="${project.id}"
        ${state.project?.id === project.id ? 'aria-current="page"' : ''}>
        <span class="project-glyph" aria-hidden="true"></span>
        <span><strong>${h(project.name)}</strong><small>${project.pictures} 张模板 · ${project.rows} 行数据</small></span>
      </button>`).join('') : '<p class="muted sidebar-empty">还没有团队项目。</p>'}</nav>
  </aside>`;
}

// 渲染当前团队项目的编辑视图和项目级操作。
function projectMain(state: EditorState) {
  const { project, tab, dirty } = state;
  if (!project) return `<main class="home-empty">
    <span class="large-glyph" aria-hidden="true"></span>
    <h1>新建图片项目</h1>
    <p class="muted">将多张模板放在一个项目中，共用一张参数表。</p>
    ${button('新建项目', 'new-project', 'button primary')}
  </main>`;
  const tabs = [['templates', '模板编辑'], ['table', '参数表'], ['history', '生成记录']];
  return `<main class="project">
    <div class="project-head">
      <div class="title-block"><h1>${h(project.name)}</h1>
        <div class="actions wrap">
          ${button('复制项目', 'copy-project', 'button subtle compact')}
          ${button('项目设置', 'settings', 'button subtle compact')}
        </div>
      </div>
      <div class="actions">
        <span id="save-state" class="muted save-state">${dirty ? '有未保存的更改' : '已保存'}</span>
        <button class="button" data-action="save" id="save-button" type="button"${disabled(!dirty)}>保存更改</button>
        ${button('批量生成 PNG', 'generate', 'button primary')}
      </div>
    </div>
    <nav class="tabs" aria-label="项目视图">
      ${tabs.map(([key, title]) => `<button type="button" data-action="tab" data-id="${key}" ${tab === key ? 'aria-current="page" class="active"' : ''}>${title}</button>`).join('')}
    </nav>
    ${tab === 'templates' ? editor(state) : tab === 'table' ? dataTable(state) : history(state)}
  </main>`;
}

export function workspace(state: EditorState) {
  return `<header class="topbar">
    <div class="brand">${identity}<span class="brand-divider"></span><span class="brand-label">图片批量工作台</span></div>
    <div class="topbar-actions">
      <span class="user-name">${h(state.user.name)}</span>
      ${state.user.admin ? button('团队账号', 'accounts', 'button top-action') : ''}
      ${button('修改密码', 'password', 'button top-action')}
      ${button('退出', 'logout', 'button top-action')}
    </div>
  </header>
  <div class="workspace">${sidebar(state)}${projectMain(state)}</div>`;
}

// 渲染模板切换、代码入口、图层列表和当前模板预览。
function editor(state: EditorState) {
  const { project, mode, previewRow, layerId, language } = state;
  const picture = project.pictures.find(p => p.id === state.pictureId);
  const layer = picture?.layers.find(l => l.id === layerId);
  const row = project.rows[previewRow] || null;
  const order = new Map(project.columns.map((field, index) => [field, index]));
  const layers = picture ? [...picture.layers].reverse().map(layer => ({
    layer, order: Math.min(project.columns.length + 1, ...layerFields(layer).map(key => order.get(key) ?? project.columns.length))
  })).sort((a, b) => a.order - b.order) : [];
  return `<div class="template-bar">
    <div class="template-list" aria-label="项目模板">${project.pictures.map(p => `
      <button type="button" class="template-chip${p.id === picture?.id ? ' active' : ''}" data-action="select-picture" data-id="${p.id}"
      ${p.id === picture?.id ? 'aria-current="true"' : ''}>
        ${h(p.name)}
      </button>`).join('')}</div>
    <div class="actions wrap">
      ${picture?.layers.length ? button('模板代码', 'layer-code') : ''}
      ${button('+ 上传模板', 'upload')}
    </div>
  </div>
  ${picture ? `<div class="editor">
    <section class="layer-pane" aria-label="图层">
      <div class="pane-header"><h2>图层</h2>${button('+ 文字', 'new-text', 'button subtle compact')}</div>
      ${picture.format !== 'svg' ? `<div class="ocr-tools">
        <label class="sr-only" for="ocr-language">识别语言</label>
        <select id="ocr-language" data-control="language">
          ${[['auto', '自动识别语言'], ['zh-Hans-CN', '简体中文'], ['en-US', '英语'], ['pt-BR', '巴西葡语']].map(([id, name]) =>
            `<option value="${id}"${selected(id === language)}>${name}</option>`).join('')}
        </select>
        ${button('识别文字', 'ocr', 'button compact')}${button('框选原字', 'mark-text', 'button compact')}
      </div>` : ''}
      <div class="layer-list">
        ${layers.length ? layers.map(({ layer }) => layerButton(layer, layer.id === layerId, row)).join('')
          : '<p class="muted empty-layers">识别图片文字，或手动框选要修改的区域。</p>'}
      </div>
    </section>
    <section class="preview-pane" aria-label="模板预览">
      <div class="pane-header preview-header">
        <h2>预览</h2>
        <label class="preview-row">数据行<select data-control="preview-row" aria-label="预览数据行">
          <option value="-1"${selected(previewRow === -1)}>模板</option>
          ${project.rows.map((data, index) => `<option value="${index}"${selected(index === previewRow)}>第 ${index + 1} 行${project.fileColumn && cell(data, project.fileColumn) ? ' · ' + h(cell(data, project.fileColumn)) : ''}</option>`).join('')}
        </select></label>
      </div>
      ${mode ? `<div class="selection-help" role="status">${mode === 'replace' ? '拖动框住原图上的文字。' : '拖动标记新文字的位置。'} ${button('取消', 'cancel-box', 'button subtle compact')}</div>` : ''}
      <div class="preview-board">
        <div id="artboard" class="artboard${mode ? ' drawing' : ''}" style="--ratio:${picture.width / picture.height};--preview-width:${Math.min(630, 525 * picture.width / picture.height)}px">
          <div id="art-image" aria-label="${h(picture.name)}预览"></div>
          <div id="selection-box" hidden></div>
        </div>
        <p id="preview-status" class="muted" role="status">正在准备预览…</p>
      </div>
      <div class="preview-footer">
        <span>${picture.width} × ${picture.height} px · ${formatLabel[picture.format]}</span>
        ${button('模板设置', 'picture-settings', 'button subtle compact')}
      </div>
    </section>
    <section class="properties" aria-label="图层属性">
      <div class="pane-header"><h2>图层属性</h2></div>
      <div id="layer-properties">${layer ? layerForm(layer, picture, project.columns) : '<p class="muted empty-layers">选择一个图层，编辑样式、绑定参数或设置显隐条件。</p>'}</div>
    </section>
  </div>` : `<section class="blank-panel">
    <span class="large-glyph" aria-hidden="true"></span>
    <h2>上传第一张模板</h2>
    <p class="muted">支持 PNG、JPG 和 SVG。同一项目中的模板共用参数表。</p>
    ${button('选择模板文件', 'upload', 'button primary')}
  </section>`}`;
}

function layerFields(layer: Layer) {
  return [...new Set([...tokens(layer.text), ...(layer.when ? [layer.when] : [])])];
}

function layerButton(layer: Layer, active: boolean, row: Row | null) {
  const name = layer.type === 'svg-shape' ? '图形' : '文字';
  return `<button type="button" class="layer-item${active ? ' active' : ''}${visible(layer, row) ? '' : ' is-hidden'}"
    data-action="select-layer" data-id="${h(layer.id)}"${active ? ' aria-current="true"' : ''}>
    <span class="layer-icon" aria-hidden="true">${layer.type === 'svg-shape' ? '◇' : 'T'}</span>
    <span class="layer-meta"><strong data-layer-label="${h(layer.id)}">${h(layer.name)}</strong>
    <small>${name}${layer.when ? ' · 条件显隐' : ''}${layerFields(layer).length ? ' · 参数' : ''}</small></span>
    <span class="layer-visibility">${visible(layer, row) ? '' : '隐藏'}</span>
  </button>`;
}

export function layerForm(layer: Layer | null, picture: Picture, columns: string[]) {
  const text = layer.type !== 'svg-shape';
  const raster = layer.type === 'raster-text';
  const field = (label, key, type, value, extra = '') => `<label>${label}<input type="${type}" data-layer-field="${key}" value="${h(value)}" ${extra}></label>`;
  const choices = (label, key, value, options) => `<label>${label}<select data-layer-field="${key}">${options.map(([id, name]) =>
    `<option value="${h(id)}"${selected(id === (value ?? ''))}>${h(name)}</option>`).join('')}</select></label>`;
  const coordinates = (prefix, box) => `<div class="form-grid">
    ${field('X', prefix + '.x', 'number', Math.round(box.x * 100) / 100, 'step="any"')}
    ${field('Y', prefix + '.y', 'number', Math.round(box.y * 100) / 100, 'step="any"')}
    ${field('宽度', prefix + '.w', 'number', Math.round(box.w * 100) / 100, 'min="1" step="any"')}
    ${field('高度', prefix + '.h', 'number', Math.round(box.h * 100) / 100, 'min="1" step="any"')}
  </div>`;
  return `<div class="property-body stack">
    ${field('图层名称', 'name', 'text', layer.name, 'maxlength="100"')}
    <label class="toggle-line"><input type="checkbox" data-layer-field="visible"${checked(layer.visible)}> 启用图层</label>
    <div class="stack slim">
      <label>显隐条件列<input data-layer-field="when" list="column-options" placeholder="选择或输入字段名" maxlength="80" value="${h(layer.when)}"></label>
      ${layer.when ? '<small class="muted">是、1 或 True 时显示，空值时隐藏。</small>' : ''}
    </div>
    <datalist id="column-options">${columns.map(key => `<option value="${h(key)}"></option>`).join('')}</datalist>
    ${text ? `
      <label>文字内容<textarea id="layer-text" data-layer-field="text" rows="3" maxlength="1500">${h(layer.text)}</textarea></label>
      ${button('插入参数字段', 'add-binding', 'button compact')}
      <div class="form-grid">
        ${field('字号', 'fontSize', 'number', layer.fontSize, 'min="1" max="4096" step="any" placeholder="自动"')}
        ${field('文字颜色', 'color', 'text', layer.color, 'maxlength="7" placeholder="#RRGGBB"')}
        ${choices('粗细', 'bold', layer.bold == null ? '' : String(layer.bold), [['', '默认'], ['false', '常规'], ['true', '加粗']])}
        ${choices('对齐', 'align', layer.align, [['', '默认'], ['left', '左'], ['center', '中'], ['right', '右']])}
      </div>
      ${field('字体', 'font', 'text', layer.font, 'maxlength="80" placeholder="默认字体"')}
      ` : ''}
    ${raster ? `<details open><summary>文字位置</summary>${coordinates('frame', layer.frame)}</details>
      ${layer.source ? `<details><summary>原字范围和底色</summary>${coordinates('source', layer.source)}
        ${field('覆盖底色', 'cover', 'text', layer.cover, 'maxlength="7" placeholder="自动取样"')}</details>` : ''}`
      : `<details><summary>位置与缩放</summary><div class="form-grid">
        ${field('水平偏移', 'x', 'number', layer.x, 'step="any"')}${field('垂直偏移', 'y', 'number', layer.y, 'step="any"')}
        ${field('缩放倍数', 'scale', 'number', layer.scale, 'min="0.05" max="20" step="0.05"')}
      </div></details>`}
    <div class="layer-actions">
      ${button('上移', 'raise-layer', 'button compact')}${button('下移', 'lower-layer', 'button compact')}
      ${raster ? button('移除', 'remove-layer', 'button subtle danger compact') : ''}
    </div>
    <small class="muted">上移和下移调整画面叠放层级。图层列表按参数表字段顺序显示。</small>
    ${!raster && picture.format === 'svg' ? '<small class="muted">SVG 元素在原分组内调整层级。</small>' : ''}
  </div>`;
}

// 渲染可编辑行号、分页和数据单元格。
function dataTable(state: EditorState) {
  const { project, page } = state;
  const pages = Math.max(1, Math.ceil(project.rows.length / pageSize));
  const start = page * pageSize;
  return `<section class="table-section">
    <div class="table-toolbar">
      <div><h2>项目参数表</h2><p class="muted">${project.rows.length} 行 · ${project.columns.length} 列 · 所有模板共用</p></div>
      <div class="actions wrap">
        ${button('+ 字段', 'add-column')}${button('+ 数据行', 'add-row')}
        ${button('导入 CSV / XLSX', 'import-table')}
        <button class="button" data-action="export" data-id="csv" type="button"${disabled(!project.columns.length)}>导出 CSV</button>
        <button class="button" data-action="export" data-id="xlsx" type="button"${disabled(!project.columns.length)}>导出 XLSX</button>
      </div>
    </div>
    ${project.columns.length || project.rows.length ? `
      <div class="table-scroll" tabindex="0" aria-label="在线参数表">
        <table class="param-table">
          <thead><tr><th scope="col" class="row-number">行号</th>${project.columns.map((key, index) =>
            `<th scope="col" aria-label="${h(key)}"><div class="field-heading">
              <span>${h(key)}${project.fileColumn === key ? '<small>文件名</small>' : ''}</span>
              <small title="排序号">${columnRank(project, key, index)}</small>
              <span class="field-actions">${tableIcon('edit-column', key, `编辑字段 ${key}`)}
                ${tableIcon('remove-column', key, `删除字段 ${key}`)}</span>
            </div></th>`).join('')}
            <th scope="col" class="row-actions">操作</th></tr></thead>
          <tbody>${project.rows.slice(start, start + pageSize).map((row, i) => {
            const index = start + i;
            return `<tr><th scope="row" class="row-number"><div class="row-number-content">${index + 1}
              ${tableIcon('edit-row', index, `编辑第 ${index + 1} 行的行号`)}
              ${tableIcon('preview-row', index, `预览第 ${index + 1} 行`, !project.pictures.length)}</div></th>${project.columns.map((key, col) =>
              `<td><input data-row="${index}" data-col="${col}" maxlength="1500" aria-label="第 ${index + 1} 行 ${h(key)}" value="${h(cell(row, key).replace(/[\r\n]+/g, ' '))}"></td>`).join('')}
              <td class="row-actions"><button type="button" class="button subtle danger compact" data-action="remove-row" data-id="${index}" aria-label="移除第 ${index + 1} 行">移除</button></td></tr>`;
          }).join('')}</tbody>
        </table>
        ${project.rows.length ? '' : '<p class="table-empty muted">添加数据行，或导入已有表格。</p>'}
      </div>
      <div class="table-footer">
        <p class="muted">可以从 Excel 复制多个单元格，粘贴到起始单元格。</p>
        <div class="pagination">
          <button class="button compact" type="button" data-action="previous-page"${disabled(page === 0)}>上一页</button>
          <span>${page + 1} / ${pages}</span>
          <button class="button compact" type="button" data-action="next-page"${disabled(page >= pages - 1)}>下一页</button>
        </div>
      </div>` : `<div class="blank-panel">
        <h3>还没有参数字段</h3>
        <p class="muted">绑定文字参数或显隐条件会自动建立表头。也可以直接新增字段或导入表格。</p>
      </div>`}
  </section>`;
}

export function smallTable(table: Sheet) {
  if (!table.rows.length) return '';
  return `<div class="table-scroll mini"><table>
    <thead><tr>${table.columns.map(key => `<th scope="col">${h(key)}</th>`).join('')}</tr></thead>
    <tbody>${table.rows.slice(0, 5).map(row => `<tr>${table.columns.map(key => `<td>${h(cell(row, key))}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}

// 列出当前项目的生成记录，并提供下载和删除操作。
function history(state: EditorState) {
  return `<section class="table-section">
    <div class="table-toolbar"><div><h2>生成记录</h2><p class="muted">团队成员可下载已完成的 PNG 图片包。</p></div>
    ${button('刷新记录', 'refresh-history')}</div>
    ${state.history.length ? `<div class="table-scroll"><table class="history-table">
      <thead><tr><th scope="col">开始时间</th><th scope="col">创建者</th><th scope="col">图片数</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
      <tbody>${state.history.map(run => `<tr>
        <td>${dateFormat.format(new Date(run.started))}</td><td>${h(run.user)}</td><td>${run.count}</td>
        <td><span class="run-status ${h(run.status)}">${({ running: '生成中', packaging: '打包中', complete: '已完成', failed: '失败', interrupted: '已中断' })[run.status]}</span>
          ${run.error ? `<small class="muted run-error">${h(run.error)}</small>` : ''}</td>
        <td><div class="history-actions">
          ${run.status === 'complete' ? `<a class="button compact" href="/api/history/${run.id}/download">下载 ZIP</a>` : ''}
          <button type="button" class="button compact danger" data-action="confirm-delete-batch" data-id="${h(run.id)}">删除记录</button>
        </div></td>
      </tr>`).join('')}</tbody>
    </table></div>` : '<div class="blank-panel"><h3>还没有生成记录</h3><p class="muted">运行一次批量生成后，图片包会出现在这里。</p></div>'}
  </section>`;
}
