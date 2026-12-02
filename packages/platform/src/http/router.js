/**
 * Minimal path router: exact segments and `:param` segments, no regex routes.
 * Returns 405 information when the path matches but the method does not.
 */

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PARAM = /^:([a-zA-Z][a-zA-Z0-9_]*)$/;

function splitPath(p) {
  return p.split('/').filter(Boolean);
}

export function createRouter() {
  /** @type {{ method: string, segments: string[], handler: Function, options: object }[]} */
  const routes = [];

  function add(method, pattern, handler, options = {}) {
    if (!METHODS.includes(method)) throw new Error(`Unsupported method ${method}`);
    if (!pattern.startsWith('/')) throw new Error(`Route pattern must start with '/': ${pattern}`);
    const segments = splitPath(pattern);
    const names = segments.map((s) => PARAM.exec(s)?.[1]).filter(Boolean);
    if (new Set(names).size !== names.length) throw new Error(`Duplicate parameter name in ${pattern}`);
    const clash = routes.find((r) => r.method === method && r.segments.join('/') === segments.join('/'));
    if (clash) throw new Error(`Route already registered: ${method} ${pattern}`);
    routes.push({ method, pattern, segments, handler, options });
    return router;
  }

  function matchSegments(routeSegs, pathSegs) {
    if (routeSegs.length !== pathSegs.length) return null;
    const params = {};
    for (let i = 0; i < routeSegs.length; i++) {
      const p = PARAM.exec(routeSegs[i]);
      if (p) {
        let decoded;
        try {
          decoded = decodeURIComponent(pathSegs[i]);
        } catch {
          return null;
        }
        params[p[1]] = decoded;
      } else if (routeSegs[i] !== pathSegs[i]) {
        return null;
      }
    }
    return params;
  }

  /**
   * @returns {{ route: object, params: Record<string,string> } | { allowed: string[] } | null}
   */
  function match(method, pathname) {
    const pathSegs = splitPath(pathname);
    const allowed = new Set();
    // Exact-segment routes take precedence over parameterised ones.
    const candidates = [...routes].sort(
      (a, b) => a.segments.filter((s) => PARAM.test(s)).length - b.segments.filter((s) => PARAM.test(s)).length,
    );
    for (const route of candidates) {
      const params = matchSegments(route.segments, pathSegs);
      if (!params) continue;
      const effective = method === 'HEAD' ? ['HEAD', 'GET'] : [method];
      if (effective.includes(route.method)) return { route, params };
      allowed.add(route.method);
      if (route.method === 'GET') allowed.add('HEAD');
    }
    return allowed.size ? { allowed: [...allowed].sort() } : null;
  }

  const router = { add, match, routes };
  for (const m of METHODS) router[m.toLowerCase()] = (pattern, handler, options) => add(m, pattern, handler, options);
  return router;
}
