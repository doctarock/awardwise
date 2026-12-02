/**
 * API metadata: version information and the OpenAPI document.
 */
export function registerMetaRoutes(router) {
  router.get('/api/v1', (ctx) => ({
    name: 'AwardWise API',
    apiVersion: 'v1',
    version: ctx.services.version,
    documentation: '/api/v1/openapi.json',
  }));

  router.get('/api/v1/openapi.json', (ctx) => {
    // Served raw (not wrapped in the data envelope) so OpenAPI tooling can consume it directly.
    const body = JSON.stringify(ctx.services.openapi);
    ctx.res.statusCode = 200;
    ctx.res.setHeader('content-type', 'application/json; charset=utf-8');
    ctx.res.setHeader('cache-control', 'no-cache');
    ctx.res.end(ctx.req.method === 'HEAD' ? undefined : body);
  });
}
