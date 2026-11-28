import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyLayerCode, layerCode } from '../dist/frontend/layer-code.js';
import { tokens } from '../dist/shared/model.js';

// 模拟包含位置、显隐和样式设置的目标图层。
const layers = [
  { id: 's1', name: '底图', type: 'svg-shape', visible: true, x: 0, y: 0, scale: 1 },
  { id: 's2', name: '标题', type: 'svg-text', visible: true, x: 14, y: 8, scale: 2, text: '名称 {{名称}}',
    originalText: '名称', when: '显示', color: '#33AABB' }
];

// 验证序列化可往返，变量可重新识别，目标样式和原文字定位可保留。
test('代码往返及按编号局部更新', () => {
  assert.deepEqual(applyLayerCode(layers, layerCode(layers), 'id'), layers);
  const text = '编号 "{{SKU}}"\n第二行\t说明';
  const code = JSON.stringify(['s2', '主标题', text]);
  const changed = applyLayerCode(layers, code, 'id');
  assert.deepEqual(changed, [layers[0], { ...layers[1], name: '主标题', text }]);
  assert.deepEqual(tokens(changed[1].text), ['SKU']);
  assert.equal(layers[1].name, '标题');
});

// 验证粘贴到编号不同的目标模板时，可按同名或目标代码顺序匹配。
test('跨模板匹配并保留目标图层的编号和样式', () => {
  const target = [{ ...layers[0], id: 'art' }, { ...layers[1], id: 'text-2', x: 50, text: '旧内容' }];
  const expected = [target[0], { ...target[1], text: layers[1].text }];
  assert.deepEqual(applyLayerCode(target, layerCode(layers), 'name'), expected);
  assert.deepEqual(applyLayerCode(target, layerCode(layers), 'order'), expected);
  assert.deepEqual(applyLayerCode([...target].reverse(), layerCode(layers), 'name'), [...expected].reverse());
});

// 验证类型不符、歧义和语法错误会中止整份代码，保留之前的图层数据。
test('错误代码在保存前指出行号，不会部分应用', () => {
  assert.throws(() => applyLayerCode(layers, '["s1","新底图"]\n\n错误', 'id'), /第 3 行.*JSON/);
  assert.equal(layers[0].name, '底图');
  assert.throws(() => applyLayerCode(layers, '["s1","底图","多余文字"]', 'id'), /第 1 行.*类型不符/);
  assert.throws(() => applyLayerCode(layers, '["s2","标题","一"]\n["s2","标题","二"]', 'id'), /第 2 行.*重复/);
  assert.throws(() => applyLayerCode(layers, '["s3","标题","文字"]', 'id'), /第 1 行.*找不到/);
  assert.throws(() => applyLayerCode(layers, '["s2","标题","文字"]', 'order'), /需要 2 行/);
  assert.throws(() => applyLayerCode([layers[1], { ...layers[1], id: 's3' }], '["s2","标题","文字"]', 'name'), /第 1 行.*重名/);
});
