#!/usr/bin/env node
/**
 * Build-time prerendering.
 *
 * GitHub Pages cannot do server-side rewrites, so this CRA/BrowserRouter app
 * previously relied on a 404.html -> query-string -> history.replaceState hack
 * for client-side routes. That hack returns a genuine HTTP 404 status on first
 * request, which search engines and (especially) non-JS-executing AI crawlers
 * treat as "this page doesn't exist" -- see the SEO audit findings M1/M2/M3/M4/M11/M14.
 *
 * This script serves the CRA `build/` output locally, visits each app route in
 * headless Chrome, waits for the route to actually mount content, and writes the
 * fully-rendered DOM back to build/<route>/index.html. GitHub Pages then serves
 * that as a real static file with a genuine 200 status -- no JS execution needed
 * to see content. The client bundle still hydrates on top of it for interactivity.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BUILD_DIR = path.join(__dirname, '..', 'build');
const STATIC_ROUTES = ['/', '/productos', '/servicios', '/nosotros', '/cotizar', '/contacto'];

// Los slugs de producto viven en src/data/mock.js. Se leen del fuente con una
// expresion regular en vez de importar el modulo porque este script es
// CommonJS y mock.js es ESM: asi las rutas nunca se desincronizan del catalogo.
function productRoutes() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'data', 'mock.js'), 'utf8');
  const slugs = [...src.matchAll(/^\s*slug:\s*'([^']+)'/gm)].map((m) => m[1]);
  if (!slugs.length) throw new Error('No se encontro ningun slug de producto en mock.js');
  return slugs.map((slug) => `/producto/${slug}`);
}

const ROUTES = [...STATIC_ROUTES, ...productRoutes()];
const PORT = 45621;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function startServer(pristineIndexHtml) {
  return http
    .createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const isAssetRequest = path.extname(urlPath) !== '';
      const filePath = path.join(BUILD_DIR, urlPath);

      if (isAssetRequest && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        res.setHeader('Content-Type', MIME[path.extname(filePath)] || 'application/octet-stream');
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // SPA fallback: any route-shaped path gets the pristine, un-prerendered
      // index.html so every route is captured from the same clean baseline
      // (avoids feeding route N's prerendered output back in as route N+1's shell).
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(pristineIndexHtml);
    })
    .listen(PORT);
}

async function main() {
  const indexPath = path.join(BUILD_DIR, 'index.html');
  if (!fs.existsSync(indexPath)) {
    console.error('build/index.html not found -- run `craco build` before prerendering.');
    process.exit(1);
  }
  const pristineIndexHtml = fs.readFileSync(indexPath, 'utf8');

  const server = startServer(pristineIndexHtml);
  // --no-sandbox is required in CI containers (e.g. GitHub Actions'
  // ubuntu-latest runner), which don't support Chrome's user namespace sandbox.
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    for (const route of ROUTES) {
      const page = await browser.newPage();
      await page.goto(`http://localhost:${PORT}${route}`, {
        waitUntil: 'networkidle0',
        timeout: 30000,
      });
      await page.waitForFunction(
        () => {
          const root = document.getElementById('root');
          return !!root && root.children.length > 0;
        },
        { timeout: 15000 },
      );
      // title/meta description/canonical are rendered exclusively via
      // react-helmet-async in each page component (nothing static in
      // public/index.html duplicates them -- see index.html and Home.jsx),
      // so a plain outerHTML capture is safe here.
      const html = await page.evaluate(() => '<!doctype html>\n' + document.documentElement.outerHTML);
      await page.close();

      // Written as a flat file (productos.html), not productos/index.html --
      // GitHub Pages serves a directory's index.html by 301-redirecting the
      // extensionless path to add a trailing slash (/productos -> /productos/),
      // which doesn't match the non-trailing-slash canonical/sitemap URLs and
      // was showing up in Search Console as "Page with redirect". A flat file
      // is served directly at the extensionless path with no redirect (same
      // trick already used successfully for public/opinion.html).
      const outPath = route === '/' ? indexPath : path.join(BUILD_DIR, `${route.slice(1)}.html`);
      // Las rutas anidadas (/producto/<slug>) necesitan su carpeta contenedora.
      // Se usa /producto en singular a proposito: un directorio 'productos/'
      // junto al archivo 'productos.html' haria ambigua la resolucion de
      // /productos en GitHub Pages, que es justo el 301 que se corrigio antes.
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, html);
      console.log(
        `Prerendered ${route} -> ${path.relative(BUILD_DIR, outPath)} (${(html.length / 1024).toFixed(1)} KB)`,
      );
    }
    writeSitemap();
  } finally {
    await browser.close();
    server.close();
  }
}

// Se genera a partir de ROUTES para que no pueda desfasarse del sitio real.
// Sobrescribe la copia que CRA trae de public/sitemap.xml.
function writeSitemap() {
  const SITE = 'https://www.maderaselocote.com';
  const today = new Date().toISOString().slice(0, 10);
  const priority = (route) => {
    if (route === '/') return '1.0';
    if (route === '/productos') return '0.9';
    if (route === '/cotizar' || route === '/servicios') return '0.8';
    if (route.startsWith('/producto/')) return '0.7';
    return '0.6';
  };
  const urls = [...ROUTES, '/opinion']
    .map(
      (route) =>
        `  <url>\n` +
        `    <loc>${SITE}${route}</loc>\n` +
        `    <lastmod>${today}</lastmod>\n` +
        `    <changefreq>monthly</changefreq>\n` +
        `    <priority>${priority(route)}</priority>\n` +
        `  </url>`,
    )
    .join('\n');
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  fs.writeFileSync(path.join(BUILD_DIR, 'sitemap.xml'), xml);
  console.log(`Sitemap generado con ${ROUTES.length + 1} URLs`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
