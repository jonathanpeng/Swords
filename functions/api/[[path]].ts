type Context = { request: Request; env: { SWORDS_API?: Fetcher } };

export function onRequest({ request, env }: Context) {
  if (!env.SWORDS_API)
    return Response.json({ message: '尚未配置 SWORDS_API 服务绑定。' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  return env.SWORDS_API.fetch(request);
}
