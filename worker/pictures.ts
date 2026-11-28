import { DOMParser, XMLSerializer, type Element, type Node } from '@xmldom/xmldom';
import type { Layer, Picture } from '../shared/model';
import { InputError, encoder } from './rules';

const svgNamespace = 'http://www.w3.org/2000/svg';
const artwork = new Set(['text', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'image', 'use']);
const definitions = new Set(['defs', 'symbol', 'clipPath', 'mask', 'pattern', 'marker', 'filter']);
const removed = new Set(['script', 'foreignobject', 'iframe', 'audio', 'video', 'animate', 'animatecolor',
  'animatemotion', 'animatetransform', 'set', 'discard', 'handler']);
const embedded = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const png = [137, 80, 78, 71, 13, 10, 26, 10];
const endPng = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
const jpegMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export function xml(input: string) {
  if (/<!DOCTYPE/i.test(input)) throw new Error('DTD is disabled.');
  return new DOMParser({ onError: (_level, message) => { throw new Error(message); } })
    .parseFromString(input, 'application/xml');
}

export function children(parent: Node): Element[] {
  return Array.from(parent.childNodes ?? []).filter((n): n is Element => n.nodeType === 1);
}

function rotated(data: Uint8Array) {
  if (data.length < 14 || ![69, 120, 105, 102, 0, 0].every((byte, i) => data[i] === byte)) return false;
  const view = new DataView(data.buffer, data.byteOffset + 6, data.length - 6);
  const bom = view.getUint16(0), little = bom === 0x4949;
  if (!little && bom !== 0x4d4d) return false;
  const offset = view.getUint32(4, little);
  if (offset > view.byteLength - 2) return false;
  const count = Math.min(view.getUint16(offset, little), Math.floor((view.byteLength - offset - 2) / 12));
  for (let i = 0; i < count; i++) {
    const at = offset + 2 + i * 12;
    if (view.getUint16(at, little) === 0x112 && view.getUint16(at + 2, little) === 3) {
      const orientation = view.getUint16(at + 8, little);
      return orientation >= 5 && orientation <= 8;
    }
  }
  return false;
}

export function rasterSize(data: Uint8Array): Pick<Picture, 'format' | 'width' | 'height'> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length >= 33 && png.every((byte, i) => data[i] === byte) && view.getUint32(8) === 13 &&
      view.getUint32(12) === 0x49484452 && endPng.every((byte, i) => data[data.length - endPng.length + i] === byte))
    return { width: view.getUint32(16), height: view.getUint32(20), format: 'png' };
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2, flip = false;
    while (i + 3 < data.length && data[i++] === 0xff) {
      while (data[i] === 0xff) i++;
      if (i + 2 >= data.length) break;
      const marker = data[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      const size = view.getUint16(i);
      if (size < 2 || i + size > data.length) break;
      if (marker === 0xe1) flip ||= rotated(data.subarray(i + 2, i + size));
      if (size >= 8 && jpegMarkers.has(marker)) {
        const w = view.getUint16(i + 5), h = view.getUint16(i + 3);
        return { width: flip ? h : w, height: flip ? w : h, format: 'jpeg' };
      }
      i += size;
    }
  }
  throw new InputError('图片文件无法识别或已经损坏。');
}

function size(width: number, height: number) {
  if (width < 1 || width > 8192 || height < 1 || height > 8192 || width * height > 32_000_000)
    throw new InputError('图片边长须在 1 到 8192 像素内，总像素须在 3200 万以内。');
}

function pixels(value: string | undefined): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(px|pt|pc|in|cm|mm)?$/i.exec(value?.trim() ?? '');
  if (!match) return;
  const units: Record<string, number> = { pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4 };
  return Math.round(Number(match[1]) * (units[match[2]?.toLowerCase()] ?? 1));
}

const safeCss = (value: string) => value.replace(/@import[^;]+;?/gi, '').replace(/url\(\s*['"]?([^)'"]+)['"]?\s*\)/gi,
  (matched, target: string) => target.trim().startsWith('#') ? matched : 'none');

function sanitizeSvg(name: string, data: Uint8Array) {
  let root: Element | null;
  try { root = xml(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data)).documentElement; }
  catch { throw new InputError('SVG 文件无法读取。'); }
  if (!root || root.localName !== 'svg' || root.namespaceURI !== svgNamespace) throw new InputError('请选择标准 SVG 文件。');
  const viewBox = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/);
  const width = pixels(root.getAttribute('width') ?? undefined) ?? pixels(viewBox[2]) ?? 300;
  const height = pixels(root.getAttribute('height') ?? undefined) ?? pixels(viewBox[3]) ?? 150;
  size(width, height);
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));
  if (viewBox.length !== 4) root.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const layers: Layer[] = [];
  visit(root, false, 0);
  const picture: Picture = { id: crypto.randomUUID(), name, format: 'svg', width, height, layers };
  return { picture, bytes: encoder.encode(new XMLSerializer().serializeToString(root)) };

  function visit(node: Element, inDefinition: boolean, level: number) {
    if (level > 100) throw new InputError('SVG 分组嵌套太深。');
    const tag = node.localName ?? '';
    const attrs = Array.from(node.attributes);
    for (const attr of attrs) {
      const key = attr.localName ?? '';
      const value = attr.value.trim();
      if (/^on/i.test(key) || key === 'data-sword-layer' ||
          (key === 'base' && attr.namespaceURI === 'http://www.w3.org/XML/1998/namespace') ||
          (key === 'href' && !value.startsWith('#') && !(tag === 'image' && embedded.test(value))))
        node.removeAttributeNode(attr);
      else if (key === 'style' || /url\(/i.test(value)) attr.value = safeCss(attr.value);
    }
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 7 || child.nodeType === 8 ||
          (child.nodeType === 1 && ((child as Element).namespaceURI !== svgNamespace ||
            removed.has((child as Element).localName?.toLowerCase() ?? ''))))
        node.removeChild(child);
    }
    if (tag === 'style') node.textContent = safeCss(node.textContent ?? '');
    if (!inDefinition && artwork.has(tag) &&
        (tag !== 'image' || Array.from(node.attributes).some(attr => attr.localName === 'href'))) {
      if (layers.length >= 300) throw new InputError('SVG 含有超过 300 个可编辑元素。请先合并复杂底图。');
      const index = layers.length + 1, id = 's' + index;
      node.setAttribute('data-sword-layer', id);
      const content = tag === 'text' ? node.textContent ?? '' : null;
      if (content !== null && content.length > 1500) throw new InputError('SVG 中单个文字图层最多 1500 字。');
      const kind: Record<string, string> = { image: '图片', rect: '矩形', circle: '圆形', ellipse: '圆形', line: '线条', text: '文字' };
      const label = Array.from(node.attributes).find(attr => attr.localName === 'label')?.value ||
        node.getAttribute('id') || content?.trim() || `${kind[tag] ?? '图形'} ${index}`;
      layers.push({ id, name: label.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 90).toWellFormed() || `图层 ${index}`,
        type: tag === 'text' ? 'svg-text' : 'svg-shape', visible: true, text: content, originalText: content, x: 0, y: 0, scale: 1 });
    }
    for (const child of children(node)) visit(child, inDefinition || definitions.has(tag), level + 1);
  }
}

export async function readPicture(file: File, name: string) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const suffix = file.name.toLowerCase().split('.').at(-1);
  if (suffix === 'svg') return sanitizeSvg(name, bytes);
  const meta = rasterSize(bytes);
  if (!(suffix === meta.format || (suffix === 'jpg' && meta.format === 'jpeg')))
    throw new InputError('请选择有效的 PNG、JPG 或 SVG 模板。');
  size(meta.width, meta.height);
  return { picture: { id: crypto.randomUUID(), name, ...meta, layers: [] } as Picture, bytes };
}
