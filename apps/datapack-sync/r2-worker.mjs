// Bind PACKS to the private R2 bucket containing published datapacks.
const PACK_PATH = /^\/packs\/[a-z0-9]+(?:-[a-z0-9]+)*\/([1-9][0-9]{0,9})\/[0-9a-f]{64}\.zip$/;

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const url = new URL(request.url);
    const catalog = url.pathname === '/catalog.json';
    const torrent = url.pathname === '/library.torrent';
    const match = url.pathname.match(PACK_PATH);
    const pack = match && Number(match[1]) <= 2147483647 && url.pathname.split('/')[2].length <= 64;
    if (url.search || !(catalog || torrent || pack)) return new Response(null, { status: 404 });

    const key = url.pathname.slice(1);
    const head = request.method === 'HEAD';
    try {
      const object = head ? await env.PACKS.head(key) : await env.PACKS.get(key);
      if (!object) return new Response(null, { status: 404 });
      return new Response(head ? null : object.body, { headers: {
        'Content-Type': torrent ? 'application/x-bittorrent' : catalog ? 'application/json' : 'application/zip',
        'Cache-Control': catalog || torrent ? 'no-store, no-transform' : 'public, max-age=31536000, immutable, no-transform',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex',
      } });
    } catch {
      return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
  },
};
