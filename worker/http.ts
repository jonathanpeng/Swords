import { InputError, entry, maxProjectBytes, MiB } from './rules';

function limited(request: Request, max: number) {
  const declared = request.headers.get('Content-Length');
  if (declared !== null && Number(declared) > max)
    throw new InputError(`上传大小超过 ${Math.round(max / MiB)} MiB。`, 413);
  let size = 0;
  return request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > max) throw new InputError(`上传大小超过 ${Math.round(max / MiB)} MiB。`, 413);
      controller.enqueue(chunk);
    }
  }));
}

export async function readJson(request: Request, max = maxProjectBytes) {
  try {
    return entry(await new Response(limited(request, max)).json());
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('JSON 请求格式无效。');
  }
}

export async function readForm(request: Request, max: number) {
  const type = request.headers.get('Content-Type');
  if (!type?.startsWith('multipart/form-data;')) throw new InputError('请选择要上传的文件。');
  try {
    const fields = await new Response(limited(request, max + MiB), { headers: { 'Content-Type': type } }).formData();
    const file = fields.get('file');
    if (!(file instanceof File) || file.size === 0) throw new InputError('请选择要上传的文件。');
    if (file.size > max) throw new InputError(`文件超过 ${max / MiB} MiB。`, 413);
    return { file, fields };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('文件上传格式无效。');
  }
}

export async function readBytes(request: Request, max: number) {
  const bytes = new Uint8Array(await new Response(limited(request, max)).arrayBuffer());
  if (!bytes.length) throw new InputError('文件为空。');
  return bytes;
}

export function attachment(name: string) {
  return `attachment; filename*=UTF-8''${encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase())}`;
}

export const empty = (headers?: HeadersInit) => new Response(null, { status: 204, headers });

export function noStore(response: Response): Response {
  const safe = new Response(response.body, response);
  safe.headers.set('Cache-Control', 'no-store');
  safe.headers.set('X-Content-Type-Options', 'nosniff');
  return safe;
}
