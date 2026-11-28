export type Box = { x: number; y: number; w: number; h: number };
export type Layer = {
  id: string; name: string; type: 'svg-text' | 'svg-shape' | 'raster-text'; visible: boolean;
  when?: string | null; text?: string | null; source?: Box | null; frame?: Box | null;
  x: number; y: number; scale: number; fontSize?: number | null; font?: string | null;
  color?: string | null; bold?: boolean | null; align?: 'left' | 'center' | 'right' | null;
  cover?: string | null; originalText?: string | null; originalColor?: string | null; originalBold?: boolean | null;
};
export type Picture = {
  id: string; name: string; format: 'png' | 'jpeg' | 'svg'; width: number; height: number; layers: Layer[];
};
export type Row = Record<string, string>;
export type Sheet = { columns: string[]; rows: Row[] };
export type Project = Sheet & {
  id: string; name: string; revision: number; pictures: Picture[]; fileColumn: string | null;
  columnOrder: Record<string, number>;
};
export type Output = { pictureId: string; row: number; path: string; width: number; height: number };
export type User = { name: string; admin: boolean };
export type ProjectSummary = { id: string; name: string; pictures: number; rows: number };
export type RunStatus = 'running' | 'packaging' | 'complete' | 'failed' | 'interrupted';
export type History = {
  id: string; projectId: string; projectName: string; user: string; started: string;
  status: RunStatus; count: number; error?: string | null;
};
export const tokenPattern = /\{\{\s*([\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,79}?)\s*\}\}/gu;
export const columnPattern = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,79}$/u;
export const tokens = (value?: string | null) => [...(value || '').matchAll(tokenPattern)].map(m => m[1]);
export const cell = (row: Row | null | undefined, key: string) => row && Object.hasOwn(row, key) ? row[key] : '';

export function visibility(value: string): boolean | null {
  switch (value.trim().toLowerCase()) {
    case '1': case 'true': case 'yes': case 'y': case 'on': case '是': case '真': case '显示': return true;
    case '': case '0': case 'false': case 'no': case 'n': case 'off': case '否': case '假': case '隐藏': return false;
    default: return null;
  }
}
