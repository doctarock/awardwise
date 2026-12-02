/**
 * A local HTTP server standing in for an external source in ingestion tests.
 * Nothing in the test suites touches the real network.
 *
 *   const server = await startFixtureServer();
 *   server.route('/doc.txt', (req, res) => { ... });   // or server.serve('/doc.txt', { body, type, etag })
 *   server.requests                                    // every request received (method, url, headers)
 */
import { createServer } from 'node:http';

export async function startFixtureServer() {
  const routes = new Map();
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    const handler = routes.get(req.url.split('?')[0]);
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const host = `127.0.0.1:${port}`;

  return {
    host,
    url: (path) => `http://${host}${path}`,
    requests,
    route(path, handler) {
      routes.set(path, handler);
    },
    /** Serve a fixed document, honouring If-None-Match when an etag is given. */
    serve(path, { body, type = 'text/plain', etag = null, lastModified = null, status = 200, headers = {} }) {
      routes.set(path, (req, res) => {
        const h = { 'content-type': type, ...headers };
        if (etag) h.etag = etag;
        if (lastModified) h['last-modified'] = lastModified;
        if (etag && req.headers['if-none-match'] === etag) {
          res.writeHead(304, h).end();
          return;
        }
        res.writeHead(status, h).end(body);
      });
    },
    lastRequest: () => requests.at(-1),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
