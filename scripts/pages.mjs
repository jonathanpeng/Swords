import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const tesseract = dirname(require.resolve('tesseract.js/package.json'));
const core = dirname(createRequire(join(tesseract, 'package.json')).resolve('tesseract.js-core/package.json'));
const root = 'dist/ocr';
await mkdir(root + '/lang', { recursive: true });
await Promise.all([
  ...['index.html', 'styles.css', '_headers', '_routes.json'].map(file => copyFile('frontend/' + file, 'dist/' + file)),
  ...['tesseract.esm.min.js', 'worker.min.js', 'worker.min.js.LICENSE.txt', 'tesseract.min.js.LICENSE.txt'].map(file =>
    copyFile(join(tesseract, 'dist', file), join(root, file))),
  ...((await readdir(core)).filter(file => /^tesseract-core-(?:(?:relaxed)?simd-)?lstm\.wasm(?:\.js)?$/.test(file))
    .map(file => copyFile(join(core, file), join(root, file)))),
  copyFile(join(core, 'LICENSE'), join(root, 'tesseract-core.LICENSE')),
  ...['eng', 'por', 'chi_sim'].map(tag => {
    const data = dirname(require.resolve('@tesseract.js-data/' + tag + '/package.json'));
    return copyFile(join(data, '4.0.0_best_int', tag + '.traineddata.gz'), join(root, 'lang', tag + '.traineddata.gz'));
  })
]);
