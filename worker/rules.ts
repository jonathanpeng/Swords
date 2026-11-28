import { columnPattern, tokens, type Layer, type Picture, type Project, type Row } from '../shared/model';

export class InputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export const MiB = 1024 * 1024;
export const maxRows = 2000;
export const maxColumns = 120;
export const maxColumnRank = 999999;
export const maxAssets = 30;
export const maxOutputs = 1000;
export const maxAssetBytes = 32 * MiB;
export const maxOutputBytes = 24 * MiB;
export const maxTableBytes = 12 * MiB;
export const maxProjectBytes = 12 * MiB;
export const encoder = new TextEncoder();

export function entry(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('请求内容无效。');
  return value as Record<string, unknown>;
}

export function text(value: unknown, label: string, max = 100): string {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result || result.length > max || /\p{Cc}/u.test(result)) throw new InputError(`${label}需填写，且最多 ${max} 个字符。`);
  return result;
}

export function column(value: unknown): string {
  const key = text(value, '字段名', 80);
  if (!columnPattern.test(key)) throw new InputError(`字段「${key}」只能使用文字、数字、空格、点、下划线和连字符。`);
  return key;
}

export function integer(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new InputError(`${label}无效。`);
  return value;
}

export function revision(value: unknown): number {
  return integer(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value, '项目版本');
}

export function checkRevision(project: Project, current: number) {
  if (project.revision !== current) throw new InputError('项目已被同事更新。请复制需要保留的改动，再重新打开项目。', 409);
}

export function filename(input: string, fallback: string): string {
  const original = input.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/^[. ]+|[. ]+$/g, '');
  const name = original.slice(0, 95).replace(/[. \uD800-\uDBFF]+$/g, '') || fallback;
  return /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])$/i.test(name.split('.')[0]) ? '_' + name : name;
}

export function layerColumns(layers: Layer[]): string[] {
  return layers.flatMap(layer => [...(layer.when ? [column(layer.when)] : []), ...tokens(layer.text)]);
}

export function requiredColumns(project: Project): string[] {
  return layerColumns(project.pictures.flatMap(picture => picture.layers));
}

export function withColumns(project: Project, requested: unknown[]) {
  const columns = [...new Set([...requested.map(column), ...requiredColumns(project)])];
  if (columns.length > maxColumns) throw new InputError(`最多支持 ${maxColumns} 列。`);
  const order = new Map<string, number>();
  let last = Math.max(0, ...columns.map(key => Object.hasOwn(project.columnOrder, key) ? project.columnOrder[key] : 0));
  for (const key of columns) {
    if (!Object.hasOwn(project.columnOrder, key)) last = Math.min(maxColumnRank, last + 1);
    order.set(key, Object.hasOwn(project.columnOrder, key) ? project.columnOrder[key] : last);
  }
  project.columns = columns.sort((a, b) => order.get(a)! - order.get(b)!);
  project.columnOrder = Object.fromEntries(order);
  return project;
}

export function checkRows(value: unknown, columns: string[]): Row[] {
  if (!Array.isArray(value) || value.length > maxRows) throw new InputError(`最多支持 ${maxRows} 行数据。`);
  const allowed = new Set(columns);
  return value.map((item, i) => {
    const row = entry(item);
    for (const [key, val] of Object.entries(row)) {
      if (!allowed.has(key) || typeof val !== 'string' || val.length > 1500 ||
          /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffe\uffff]|\p{Cs}/u.test(val))
        throw new InputError(`第 ${i + 1} 条数据包含未知列、无效字符或超过 1500 字的单元格。`);
    }
    return row as Row;
  });
}

function geometry(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new InputError('图层位置或字号超出范围。');
  return value;
}

function box(value: unknown) {
  if (value == null) return null;
  const { x, y, w, h } = entry(value);
  return { x: geometry(x, -32768, 32768), y: geometry(y, -32768, 32768), w: geometry(w, 1, 8192), h: geometry(h, 1, 8192) };
}

function layerText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 1500) throw new InputError('图层文字最多 1500 字。');
  return value;
}

function color(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new InputError('请输入有效的十六进制颜色。');
  return value;
}

function optionalBool(value: unknown): boolean | null {
  if (value == null) return null;
  if (typeof value !== 'boolean') throw new InputError('图层显示设置无效。');
  return value;
}

export function layersFor(picture: Picture, value: unknown): Layer[] {
  if (!Array.isArray(value) || value.length > 300) throw new InputError('每张模板最多 300 个图层。');
  const original = new Map(picture.layers.filter(layer => layer.type.startsWith('svg-')).map(layer => [layer.id, layer]));
  const unique = new Set<string>();
  const normalized = value.map((item): Layer => {
    const layer = entry(item);
    const id = text(layer.id, '图层编号', 80);
    if (unique.has(id)) throw new InputError('图层编号必须唯一。');
    unique.add(id);
    const initial = original.get(id);
    const type = layer.type;
    const frame = box(layer.frame), source = box(layer.source);
    const content = layerText(layer.text);
    const align = layer.align;
    if (type !== 'svg-text' && type !== 'svg-shape' && type !== 'raster-text' ||
        (type === 'raster-text' ? initial || !frame || (picture.format === 'svg' && source) : type !== initial?.type) ||
        (type === 'svg-shape' && content !== null))
      throw new InputError('图层类型与模板不匹配。');
    if (align != null && align !== 'left' && align !== 'center' && align !== 'right')
      throw new InputError('文字对齐方式无效。');
    return {
      id, type, frame, source, name: text(layer.name, '图层名称'), visible: optionalBool(layer.visible) ?? true,
      when: layer.when == null || layer.when === '' ? null : column(layer.when), text: content,
      x: geometry(layer.x ?? 0, -32768, 32768), y: geometry(layer.y ?? 0, -32768, 32768),
      scale: geometry(layer.scale ?? 1, 0.05, 20), font: layer.font == null ? null : text(layer.font, '字体', 80),
      fontSize: layer.fontSize == null ? null : geometry(layer.fontSize, 1, 4096),
      color: color(layer.color), bold: optionalBool(layer.bold), align: align ?? null, cover: color(layer.cover),
      originalText: initial ? initial.originalText : layerText(layer.originalText),
      originalColor: color(layer.originalColor), originalBold: optionalBool(layer.originalBold)
    };
  });
  if (Array.from(original.keys()).some(id => !unique.has(id))) throw new InputError('SVG 原图层可以隐藏。');
  return normalized;
}

export function getPicture(project: Project, id: string): Picture {
  const picture = project.pictures.find(p => p.id === id);
  if (!picture) throw new InputError('模板不存在。', 404);
  return picture;
}
