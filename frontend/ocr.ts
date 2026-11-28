import type { Worker as TesseractWorker } from 'tesseract.js';
import type { Box, Picture, Project } from '../shared/model.js';
import { loadAsset } from './render.js';

const languages: Record<string, string[]> = {
  auto: ['eng', 'por', 'chi_sim'], 'zh-Hans-CN': ['chi_sim'], 'en-US': ['eng'], 'pt-BR': ['por']
};
const browserModule = '/ocr/tesseract.esm.min.js';
let active: { tag: string; worker: TesseractWorker } | undefined;

export async function recognizeText(project: Project, picture: Picture, tag: string): Promise<(Box & { text: string })[]> {
  const asset = await loadAsset(project, picture);
  if (!asset.base) throw new Error('SVG 直接使用文件中的文字层。');
  const scale = Math.min(1, 2400 / Math.max(picture.width, picture.height));
  const base = asset.base;
  const input = scale === 1 ? base : document.createElement('canvas');
  if (scale !== 1) {
    input.width = Math.max(1, Math.round(base.width * scale));
    input.height = Math.max(1, Math.round(base.height * scale));
    input.getContext('2d').drawImage(base, 0, 0, input.width, input.height);
  }
  try {
    if (!active || active.tag !== tag) {
      if (active) await active.worker.terminate();
      active = undefined;
      const ocr = (await import(browserModule)).default as typeof import('tesseract.js');
      const root = new URL('/ocr/', window.location.href).href;
      const worker = await ocr.createWorker(languages[tag] ?? languages.auto, ocr.OEM.LSTM_ONLY, {
        workerPath: root + 'worker.min.js',
        corePath: root,
        langPath: root + 'lang',
        workerBlobURL: false
      });
      active = { tag, worker };
    }
    const { data } = await active.worker.recognize(input, {}, { blocks: true });
    const xp = picture.width / input.width, yp = picture.height / input.height;
    return (data.blocks ?? []).flatMap(block => block.paragraphs.flatMap(p => p.lines.map(line => ({
      text: line.text.trim(), x: line.bbox.x0 * xp, y: line.bbox.y0 * yp,
      w: (line.bbox.x1 - line.bbox.x0) * xp, h: (line.bbox.y1 - line.bbox.y0) * yp
    })))).slice(0, 300);
  } catch {
    await active?.worker.terminate().catch(() => {});
    active = undefined;
    throw new Error('浏览器文字识别暂不可用，可重试或手动框选。');
  }
}
