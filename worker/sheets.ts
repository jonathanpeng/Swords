import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Element } from '@xmldom/xmldom';
import { cell, type Sheet } from '../shared/model';
import { children, xml } from './pictures';
import { checkRows, column, encoder, InputError, maxColumns, maxRows, MiB } from './rules';

export const excelType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const types = 'http://schemas.openxmlformats.org/package/2006/content-types';
const strings = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function formulaLike(value: string) {
  return /^[\t\r\n]/.test(value) || /^[=+\-@＝＋－＠]/u.test(value.trimStart());
}

function csvRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], value = '', quoted = false, closed = false, hasCell = false;
  function pushCell() {
    row.push(value.startsWith("'") && (value.startsWith("''") || formulaLike(value.slice(1))) ? value.slice(1) : value);
    if (row.length > maxColumns) throw new InputError(`最多支持 ${maxColumns} 列。`);
    value = '';
    hasCell = false;
    closed = false;
  }
  function pushRow() {
    if (hasCell || row.length) {
      pushCell();
      rows.push(row);
    }
    if (rows.length > maxRows + 1) throw new InputError(`最多导入 ${maxRows} 行数据。`);
    row = [];
  }
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { value += '"'; i++; }
      else if (ch === '"') { quoted = false; closed = true; }
      else value += ch;
    } else if (ch === ',') pushCell();
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      pushRow();
    } else if (ch === '"' && !hasCell) { hasCell = true; quoted = true; }
    else {
      if (closed || ch === '"') throw new InputError('CSV 的引号格式无效。');
      hasCell = true;
      value += ch;
    }
    if (value.length > 1501) throw new InputError('CSV 单元格超过 1500 字。');
  }
  if (quoted) throw new InputError('CSV 包含未闭合的引号。');
  pushRow();
  return rows;
}

function headerRows(lines: string[][]): Sheet {
  if (!lines[0]?.length) throw new InputError('表格缺少首行表头。');
  const columns = lines[0].map(column);
  if (columns.length > maxColumns || new Set(columns).size !== columns.length)
    throw new InputError(`表头必须唯一，且最多 ${maxColumns} 列。`);
  const rows = lines.slice(1).map((values, index) => {
    if (values.slice(columns.length).some(Boolean)) throw new InputError(`第 ${index + 2} 行有数据缺少对应列名。`);
    return Object.fromEntries(columns.map((key, i) => [key, values[i] ?? '']));
  });
  return { columns, rows: checkRows(rows, columns) };
}

const named = (node: Element, name: string) => children(node).filter(child => child.localName === name);
const child = (node: Element, name: string) => named(node, name)[0];
const descendants = (node: Element, name: string) => Array.from(node.getElementsByTagNameNS('*', name));

function stringCell(node: Element): string {
  return descendants(node, 't').filter(item => item.parentNode?.nodeName !== 'rPh' &&
    !(item.parentNode?.nodeName?.endsWith(':rPh'))).map(item => item.textContent ?? '').join('');
}

function relationPath(element: Element) {
  if (element.getAttribute('TargetMode') === 'External') throw new Error('External XLSX part.');
  const url = new URL(element.getAttribute('Target') ?? '', 'https://workbook.invalid/xl/workbook.xml');
  if (url.origin !== 'https://workbook.invalid') throw new Error('Invalid XLSX part.');
  return decodeURIComponent(url.pathname.slice(1));
}

function indexOfColumn(ref: string): number {
  const letters = /^[A-Za-z]+/.exec(ref)?.[0].toUpperCase();
  if (!letters) throw new Error('Invalid cell reference.');
  let index = 0;
  for (const char of letters) {
    index = index * 26 + char.charCodeAt(0) - 64;
    if (index > maxColumns) return maxColumns;
  }
  return index - 1;
}

function excelRows(input: Uint8Array): string[][] {
  let declared = 0;
  const zip = unzipSync(input, { filter: file => {
    if (!file.name.startsWith('xl/') || !file.name.endsWith('.xml') && !file.name.endsWith('.rels')) return false;
    if ((declared += file.originalSize) > 16 * MiB) throw new InputError('XLSX 解压后的数据超过 16 MiB。', 413);
    return true;
  } });
  function part(path: string): Element {
    if (!Object.hasOwn(zip, path)) throw new Error('Missing XLSX part.');
    const node = xml(strings.decode(zip[path])).documentElement;
    if (!node) throw new Error('Empty XLSX part.');
    return node;
  }
  const workbook = part('xl/workbook.xml');
  const first = descendants(workbook, 'sheet')[0];
  if (!first) throw new InputError('XLSX 文件没有工作表。');
  const ref = Array.from(first.attributes).find(attr => attr.localName === 'id')?.value;
  const relations = children(part('xl/_rels/workbook.xml.rels'));
  const relation = (kind: string, id?: string) => relations.find(element =>
    element.getAttribute('Type')?.endsWith('/' + kind) && (id === undefined || element.getAttribute('Id') === id));
  const sheetReference = ref && relation('worksheet', ref);
  if (!sheetReference) throw new InputError('无法读取 XLSX 的第一个工作表。');
  const sheet = part(relationPath(sheetReference));
  const shared = relation('sharedStrings'), styles = relation('styles');
  const sharedText = shared ? named(part(relationPath(shared)), 'si').map(stringCell) : [];
  const styleRoot = styles ? part(relationPath(styles)) : null;
  const formats = new Map(styleRoot ? descendants(styleRoot, 'numFmt').map(element =>
    [element.getAttribute('numFmtId'), element.getAttribute('formatCode')]) : []);
  const cellStyles = styleRoot ? descendants(styleRoot, 'cellXfs').flatMap(children).map(element =>
    formats.get(element.getAttribute('numFmtId'))) : [];
  const rows: string[][] = [];
  for (const element of descendants(sheet, 'row')) {
    const cells = named(element, 'c');
    if (rows.length && !cells.some(c => child(c, 'v') || child(c, 'is') || child(c, 'f'))) continue;
    const values: string[] = [];
    for (const node of cells) {
      const address = node.getAttribute('r'), type = node.getAttribute('t');
      const position = address ? indexOfColumn(address) : values.length;
      let value = child(node, 'v')?.textContent ?? '';
      if (type === 'inlineStr') value = stringCell(node);
      if (type === 's') {
        if (!/^\d+$/.test(value) || sharedText[Number(value)] === undefined) throw new Error('Invalid shared string.');
        value = sharedText[Number(value)];
      }
      if (type === 'e' || (!value && child(node, 'f')))
        throw new InputError(`单元格 ${address ?? ''} 有计算错误或没有计算结果，请先在 Excel 中确认并另存。`);
      const format = cellStyles[Number(node.getAttribute('s') || 0)];
      if ((!type || type === 'n') && format && /^0{2,50}$/.test(format) && /^\d+$/.test(value))
        value = value.padStart(format.length, '0');
      if (position >= maxColumns) {
        if (value) throw new InputError(`最多支持 ${maxColumns} 列。`);
      } else {
        while (values.length <= position) values.push('');
        values[position] = value;
      }
    }
    if (!rows.length) while (values.length && !values.at(-1)) values.pop();
    rows.push(values);
    if (rows.length > maxRows + 1) throw new InputError(`最多导入 ${maxRows} 行数据。`);
  }
  return rows;
}

export async function importSheet(file: File): Promise<Sheet> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const extension = file.name.toLowerCase().split('.').at(-1);
    if (extension === 'csv') {
      const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
      return headerRows(csvRows((utf16 ? new TextDecoder(utf16, { fatal: true, ignoreBOM: false }) : strings).decode(bytes)));
    }
    if (extension === 'xlsx') return headerRows(excelRows(bytes));
    throw new InputError('请选择 CSV 或 XLSX 文件。');
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('表格无法读取，请检查格式、编码和文件内容。');
  }
}

function* lines(sheet: Sheet) {
  yield sheet.columns;
  for (const row of sheet.rows) yield sheet.columns.map(key => cell(row, key));
}

export function exportCsv(sheet: Sheet): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode('\uFEFF' + Array.from(lines(sheet), row => row.map(value =>
    '"' + (formulaLike(value) || value.startsWith("'") ? "'" : '') + value.replaceAll('"', '""') + '"').join(',')).join('\r\n') + '\r\n'));
}

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
const xmlHead = '<?xml version="1.0" encoding="UTF-8"?>';
const relationship = (type: string, target: string) => `${xmlHead}<Relationships xmlns="${packageRel}"><Relationship Id="rId1" Type="${office}/${type}" Target="${target}"/></Relationships>`;
const columnName = (index: number): string => (index >= 26 ? columnName(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + index % 26);

export function exportExcel(sheet: Sheet): Uint8Array<ArrayBuffer> {
  const rows = Array.from(lines(sheet), (row, i) => `<row r="${i + 1}">${row.map((value, col) =>
    value || col === 0 ? `<c r="${columnName(col)}${i + 1}" t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>` : '').join('')}</row>`).join('');
  const parts = {
    '[Content_Types].xml': `${xmlHead}<Types xmlns="${types}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels': relationship('officeDocument', 'xl/workbook.xml'),
    'xl/_rels/workbook.xml.rels': relationship('worksheet', 'worksheets/sheet1.xml'),
    'xl/workbook.xml': `${xmlHead}<workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="参数表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/worksheets/sheet1.xml': `${xmlHead}<worksheet xmlns="${main}"><sheetData>${rows}</sheetData></worksheet>`
  };
  return new Uint8Array(zipSync(Object.fromEntries(Object.entries(parts).map(([path, contents]) => [path, strToU8(contents)])), { level: 1 }));
}
