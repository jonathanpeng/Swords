import type { Layer } from '../shared/model.js';

// 一行一个 JSON 数组，引号、制表符和换行由 JSON 转义。
export function layerCode(layers: Layer[]) {
  return layers.map(layer => JSON.stringify(layer.type === 'svg-shape'
    ? [layer.id, layer.name] : [layer.id, layer.name, layer.text ?? ''])).join('\n');
}

// 将代码匹配到目标图层，仅更新名称和文字，整份代码通过校验后才返回结果。
export function applyLayerCode(layers: Layer[], code: string, match: string): Layer[] {
  if (!['id', 'name', 'order'].includes(match)) throw new Error('请选择图层匹配方式。');
  if (code.length > 3_000_000) throw new Error('模板代码过长，请缩短文字内容。');
  const lines = code.split(/\r?\n/).flatMap((line, index) => line.trim() ? [{ line, number: index + 1 }] : []);
  if (!lines.length) throw new Error('请输入至少一行图层代码。');
  if (match === 'order' && layers.length !== lines.length)
    throw new Error(`按顺序匹配需要 ${layers.length} 行代码，请对齐目标图层数量，或切换匹配方式。`);
  if (lines.length > layers.length) throw new Error(`目标模板只有 ${layers.length} 个图层，请移除多余的代码行。`);

  const updated = new Map<string, Layer>();
  for (const [index, { line, number }] of lines.entries()) {
    // 带上原始行号，便于粘贴大段代码时定位错误。
    const issue = (message: string) => new Error(`第 ${number} 行 · ${message}`);
    let fields: unknown;
    try { fields = JSON.parse(line.trim()); }
    catch { throw issue('请输入有效的 JSON 数组，使用双引号。'); }
    if (!Array.isArray(fields) || (fields.length !== 2 && fields.length !== 3))
      throw issue('每行需要图层编号、图层名称及可选的文字内容。');
    const [id, name, text] = fields as unknown[];
    if (typeof id !== 'string' || !id.trim() || id.length > 80 || /\p{Cc}/u.test(id))
      throw issue('图层编号须为有效文字，最多 80 个字符。');
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /\p{Cc}/u.test(name))
      throw issue('请输入有效的图层名称，最多 100 个字符。');

    // 同名匹配只接受唯一命中，避免批量修改重名图层。
    const matches = match === 'order' ? [layers[index]] : layers.filter(layer =>
      match === 'id' ? layer.id === id : layer.name === name.trim());
    if (!matches.length) throw issue(`找不到图层「${match === 'name' ? name.trim() : id}」，请检查匹配方式。`);
    if (matches.length > 1) throw issue(`图层「${name.trim()}」有重名，请改用编号或顺序匹配。`);
    const layer = matches[0];
    if (updated.has(layer.id)) throw issue(`图层「${layer.name}」已匹配，请删除重复行。`);
    if (layer.type === 'svg-shape' ? fields.length !== 2 : fields.length !== 3)
      throw issue(`目标图层「${layer.name}」的类型不符，文字图层需要第三项，图形图层需要两项。`);
    if (fields.length === 3 && (typeof text !== 'string' || text.length > 1500))
      throw issue('文字内容须用双引号，最多 1500 个字符。');

    updated.set(layer.id, fields.length === 2
      ? { ...layer, name: name.trim() }
      : { ...layer, name: name.trim(), text: text as string });
  }
  return layers.map(layer => updated.get(layer.id) ?? layer);
}
