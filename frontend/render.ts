import { cell, tokens, tokenPattern, visibility, type Box, type Layer, type Picture, type Project, type Row } from '../shared/model.js';
export { cell, tokens };
type Raster = { base: HTMLCanvasElement; source: CanvasRenderingContext2D; patches: Map<string, ImageData> };
type Asset = { svg?: Document } & Partial<Raster>;
const assets = new Map<string, Promise<Asset>>();
const serializer = new XMLSerializer();

export function replaceToken(text: string, field: string, replacement: string | null) {
  return text.replace(tokenPattern, (token, key) => key === field ? (replacement ? '{{' + replacement + '}}' : '') : token);
}

export function visible(layer: Layer, row: Row | null) {
  return layer.visible && (!layer.when || (row ? visibility(cell(row, layer.when)) === true : true));
}

function substitute(text: string, row: Row | null) {
  if (!row) return text;
  return text.replace(tokenPattern, (_, key) => cell(row, key));
}

function canvas(width: number, height: number) {
  const value = document.createElement('canvas');
  value.width = width;
  value.height = height;
  return value;
}

async function imageFrom(blob: Blob) {
  const url = URL.createObjectURL(blob);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function loadAsset(project: Project, picture: Picture): Promise<Asset> {
  if (assets.has(picture.id)) return assets.get(picture.id);
  const promise = (async () => {
    const response = await fetch(`/api/projects/${project.id}/pictures/${picture.id}/asset`);
    if (!response.ok) throw new Error('无法获取原始模板，请重新打开项目。');
    if (picture.format === 'svg') {
      const svg = new DOMParser().parseFromString(await response.text(), 'image/svg+xml');
      if (svg.documentElement.localName !== 'svg') throw new Error('SVG 模板无法打开。');
      return { svg };
    }
    const image = await imageFrom(await response.blob());
    const base = canvas(picture.width, picture.height);
    const source = base.getContext('2d', { willReadFrequently: true });
    source.drawImage(image, 0, 0, base.width, base.height);
    return { base, source, patches: new Map() };
  })();
  if (assets.size >= 3) assets.delete(assets.keys().next().value);
  assets.set(picture.id, promise);
  try {
    return await promise;
  } catch (error) {
    assets.delete(picture.id);
    throw error;
  }
}

export function clearAssets() {
  assets.clear();
}

function reorder(document: Document, layers: Layer[]) {
  const parents = new Map<ParentNode, SVGElement[]>();
  for (const node of document.querySelectorAll<SVGElement>('[data-sword-layer]')) {
    const parent = node.parentNode;
    if (!parents.has(parent)) parents.set(parent, []);
    parents.get(parent).push(node);
  }
  const positions = new Map(layers.map((layer, i) => [layer.id, i]));
  for (const siblings of parents.values()) {
    const reordered = [...siblings].sort((a, b) => positions.get(a.getAttribute('data-sword-layer')) - positions.get(b.getAttribute('data-sword-layer')));
    if (siblings.every((node, i) => node === reordered[i])) continue;
    const markers = siblings.map(node => {
      const marker = document.createComment('');
      node.replaceWith(marker);
      return marker;
    });
    markers.forEach((marker, i) => marker.replaceWith(reordered[i]));
  }
}

function drawVectorText(node: SVGElement, layer: Layer, row: Row | null, context: CanvasRenderingContext2D) {
  const text = substitute(layer.text || '', row);
  const max = Number(node.getAttribute('data-sword-max-width'));
  if (text !== layer.originalText) {
    // shortcut: edits to rich SVG text keep the first run's placement and styling, extend when mixed inline styles need editing.
    const firstRun = node.querySelector('tspan');
    if (firstRun) {
      const keep = firstRun.cloneNode(false);
      keep.textContent = text;
      node.replaceChildren(keep);
    } else {
      node.textContent = text;
    }
  }
  if (layer.color) node.style.fill = layer.color;
  if (layer.font) node.style.fontFamily = layer.font;
  if (layer.bold !== null && layer.bold !== undefined) node.style.fontWeight = layer.bold ? '700' : '400';
  if (layer.align) node.style.textAnchor = { left: 'start', center: 'middle', right: 'end' }[layer.align];
  const size = layer.fontSize || (max && Number(node.getAttribute('font-size')));
  if (size) {
    const font = layer.font || 'Arial';
    context.font = `${layer.bold === false ? '400' : '700'} ${size}px ${font}`;
    const measured = context.measureText(text).width;
    const fitted = max && measured > max ? Math.max(1, Math.floor(size * max / measured)) : size;
    node.style.fontSize = `${fitted}px`;
  }
}

async function measureSvg(svg: Document, picture: Picture, boxes: Map<string, Box>) {
  const frame = document.createElement('iframe');
  // Keep uploaded SVG out of the editor document and disable scripts and external loads during measurement.
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.width = String(picture.width);
  frame.height = String(picture.height);
  frame.style.cssText = 'position:fixed;left:-10000px;top:0;border:0;visibility:hidden;pointer-events:none';
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><body style="margin:0;overflow:hidden">`;
  const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
  document.body.append(frame);
  try {
    await loaded;
    const doc = frame.contentDocument;
    if (!doc?.body) return;
    const drawing = doc.importNode(svg.documentElement, true);
    doc.body.append(drawing);
    const board = drawing.getBoundingClientRect();
    if (!board.width || !board.height) return;
    const sx = picture.width / board.width;
    const sy = picture.height / board.height;
    for (const node of drawing.querySelectorAll('[data-sword-layer]')) {
      const rect = node.getBoundingClientRect();
      if (rect.width || rect.height) boxes.set(node.getAttribute('data-sword-layer'), {
        x: (rect.left - board.left) * sx, y: (rect.top - board.top) * sy,
        w: Math.max(1, rect.width * sx), h: Math.max(1, rect.height * sy)
      });
    }
  } finally {
    frame.remove();
  }
}

async function drawSvg(context: CanvasRenderingContext2D, svgDocument: Document, picture: Picture, row: Row | null, boxes?: Map<string, Box>) {
  const svg = svgDocument.cloneNode(true) as Document;
  const edits = new Map(picture.layers.map(layer => [layer.id, layer]));
  const hidden: SVGElement[] = [];
  reorder(svg, picture.layers);
  for (const node of svg.querySelectorAll<SVGElement>('[data-sword-layer]')) {
    const layer = edits.get(node.getAttribute('data-sword-layer'));
    if (!layer) continue;
    if (!visible(layer, row)) {
      hidden.push(node);
      if (!boxes) continue;
    }
    if (layer.x || layer.y || layer.scale !== 1) {
      const original = node.getAttribute('transform') || '';
      node.setAttribute('transform', `translate(${layer.x || 0} ${layer.y || 0}) ${original} scale(${layer.scale || 1})`);
    }
    if (layer.type === 'svg-text') drawVectorText(node, layer, row, context);
  }
  if (boxes) await measureSvg(svg, picture, boxes);
  for (const node of hidden) node.style.setProperty('display', 'none', 'important');
  const image = await imageFrom(new Blob([serializer.serializeToString(svg)], { type: 'image/svg+xml' }));
  context.drawImage(image, 0, 0, context.canvas.width, context.canvas.height);
}

function bounds(box: Box, picture: Picture, pad = 0) {
  const x = Math.max(0, Math.floor(box.x) - pad);
  const y = Math.max(0, Math.floor(box.y) - pad);
  const right = Math.min(picture.width, Math.ceil(box.x + box.w) + pad);
  const bottom = Math.min(picture.height, Math.ceil(box.y + box.h) + pad);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

function cover(context: CanvasRenderingContext2D, asset: Asset, layer: Layer, picture: Picture) {
  const rect = bounds(layer.source, picture, 2);
  const { x, y, w, h } = rect;
  if (!w || !h) return;
  if (layer.cover) {
    context.fillStyle = layer.cover;
    context.fillRect(x, y, w, h);
    return;
  }
  const key = `${x},${y},${w},${h}`;
  let patch = asset.patches.get(key);
  if (!patch) {
    // shortcut: sample around the text box for flat or gently changing backgrounds, use a manual fill on complex artwork.
    const left = Math.max(0, x - 1);
    const top = Math.max(0, y - 1);
    const right = Math.min(picture.width - 1, x + w);
    const bottom = Math.min(picture.height - 1, y + h);
    const horizontalStart = asset.source.getImageData(left, y, 1, h).data;
    const horizontalEnd = asset.source.getImageData(right, y, 1, h).data;
    const verticalStart = asset.source.getImageData(x, top, w, 1).data;
    const verticalEnd = asset.source.getImageData(x, bottom, w, 1).data;
    patch = context.createImageData(w, h);
    for (let j = 0; j < h; j++) {
      const v = (j + 1) / (h + 1);
      for (let i = 0; i < w; i++) {
        const u = (i + 1) / (w + 1);
        const horizontalWeight = (Math.min(i + 1, w - i) || 1) ** -1;
        const verticalWeight = (Math.min(j + 1, h - j) || 1) ** -1;
        const mix = horizontalWeight / (horizontalWeight + verticalWeight);
        for (let c = 0; c < 4; c++) {
          const horizontal = (1 - u) * horizontalStart[j * 4 + c] + u * horizontalEnd[j * 4 + c];
          const vertical = (1 - v) * verticalStart[i * 4 + c] + v * verticalEnd[i * 4 + c];
          patch.data[(j * w + i) * 4 + c] = horizontal * mix + vertical * (1 - mix);
        }
      }
    }
    if (asset.patches.size >= 40) asset.patches.delete(asset.patches.keys().next().value);
    asset.patches.set(key, patch);
  }
  context.putImageData(patch, x, y);
}

function unchanged(layer, text) {
  return layer.source && text === layer.originalText && layer.color === layer.originalColor &&
    layer.bold === layer.originalBold && !layer.fontSize && !layer.font && !layer.align && !layer.cover &&
    ['x', 'y', 'w', 'h'].every(key => layer.frame[key] === layer.source[key]);
}

function drawRasterText(context, layer, text) {
  if (!text) return;
  const { x, y, w, h } = layer.frame;
  const lines = text.split(/\r?\n/);
  const family = layer.font || 'Arial, sans-serif';
  const weight = layer.bold ? '700' : '400';
  const size = layer.fontSize || Math.max(1, Math.round(h * 1.19 / lines.length));
  for (const [index, line] of lines.entries()) {
    context.font = `${weight} ${size}px ${family}`;
    const measurement = context.measureText(line);
    const limit = Math.max(1, h / lines.length);
    const glyphHeight = measurement.actualBoundingBoxAscent + measurement.actualBoundingBoxDescent;
    const fit = Math.min(1, w / Math.max(1, measurement.width), limit / Math.max(1, glyphHeight));
    context.font = `${weight} ${Math.max(1, size * fit)}px ${family}`;
    const fitted = context.measureText(line);
    const align = layer.align || 'left';
    context.fillStyle = layer.color || '#172423';
    context.textBaseline = 'alphabetic';
    context.textAlign = align;
    const baseline = y + (index + 0.5) * limit + (fitted.actualBoundingBoxAscent - fitted.actualBoundingBoxDescent) / 2;
    context.fillText(line, align === 'center' ? x + w / 2 : align === 'right' ? x + w : x, baseline);
  }
}

export async function paint(project: Project, picture: Picture, inputRow: Row | null, boxes?: Map<string, Box>) {
  const asset = await loadAsset(project, picture);
  const row = inputRow;
  const output = canvas(picture.width, picture.height);
  const context = output.getContext('2d');
  if (asset.svg) await drawSvg(context, asset.svg, picture, row, boxes);
  else context.drawImage(asset.base, 0, 0);
  const textLayers = picture.layers.filter(layer => layer.type === 'raster-text').map(layer => {
    const show = visible(layer, row);
    const text = substitute(layer.text || '', row);
    return { layer, show, text, changed: !show || !unchanged(layer, text) };
  });
  for (const { layer, changed } of textLayers)
    if (asset.base && layer.source && changed) cover(context, asset, layer, picture);
  for (const { layer, show, text, changed } of textLayers)
    if (show && changed) drawRasterText(context, layer, text);
  return output;
}

export async function guessColor(project: Project, picture: Picture, frame: Box) {
  const asset = await loadAsset(project, picture);
  if (!asset.source) return '#172423';
  const { x, y, w, h } = bounds(frame, picture);
  if (!w || !h) return '#172423';
  const region = asset.source.getImageData(x, y, w, h).data;
  const step = Math.max(1, Math.floor(region.length / 4 / 1800)) * 4;
  const background = asset.source.getImageData(Math.max(0, x - 2), Math.max(0, y - 2), 1, 1).data;
  const pixels = [];
  for (let i = 0; i < region.length; i += step) {
    if (region[i + 3] < 96) continue;
    const channels = [region[i], region[i + 1], region[i + 2]];
    const distance = channels.reduce((sum, value, j) => sum + (value - background[j]) ** 2, 0);
    pixels.push({ channels, distance });
  }
  if (!pixels.length) return '#172423';
  pixels.sort((a, b) => b.distance - a.distance);
  return '#' + pixels[Math.min(pixels.length - 1, Math.floor(pixels.length * 0.04))].channels
    .map(value => value.toString(16).padStart(2, '0')).join('');
}
