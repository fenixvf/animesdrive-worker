/**
 * Cloudflare Worker — AnimesDrive Proxy
 * 
 * Endpoints:
 *   GET /?url=<episodePageUrl>     → scrapa página e retorna { success, results[] }
 *   GET /?proxy=<videoUrl>         → proxy de vídeo com suporte a Range headers
 *   GET /?resolve=<bloggerUrl>     → resolve Blogger embed para MP4 direto
 */

// ─────────────────────────────────────────────────────────────────────────────
// CORS Headers
// ─────────────────────────────────────────────────────────────────────────────
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });

const err = (msg, status = 400) => json({ success: false, error: msg }, status);

// ─────────────────────────────────────────────────────────────────────────────
// Fake browser headers para bypass de bloqueios
// ─────────────────────────────────────────────────────────────────────────────
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  Referer: 'https://animesdrive.online/',
};

// ─────────────────────────────────────────────────────────────────────────────
// KV Cache helper (opcional — só usa se env.CACHE existir)
// ─────────────────────────────────────────────────────────────────────────────
const CACHE_TTL = 60 * 60 * 2; // 2 horas

async function cacheGet(env, key) {
  if (!env?.CACHE) return null;
  try {
    const val = await env.CACHE.get(key);
    return val ? JSON.parse(val) : null;
  } catch {
    return null;
  }
}

async function cacheSet(env, key, data) {
  if (!env?.CACHE) return;
  try {
    await env.CACHE.put(key, JSON.stringify(data), { expirationTtl: CACHE_TTL });
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT 1 — Scraping da página de episódio
// GET /?url=https://animesdrive.online/episodio/...
// ─────────────────────────────────────────────────────────────────────────────
async function handleScrape(episodeUrl, env) {
  const cacheKey = `scrape:${episodeUrl}`;
  const cached = await cacheGet(env, cacheKey);
  if (cached) return json({ success: true, results: cached, cached: true });

  let html;
  try {
    const res = await fetch(episodeUrl, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(15000),
      cf: { cacheTtl: 0 },
    });

    if (!res.ok) {
      return err(`Página retornou ${res.status}`, res.status === 404 ? 404 : 502);
    }

    html = await res.text();
  } catch (e) {
    return err(`Falha ao buscar página: ${e.message}`, 502);
  }

  const results = [];

  // ── 1. MP4 direto (links na página) ──────────────────────────────────────
  // Padrão: arquivos .mp4 hospedados no Google Drive / CDN do AnimesDrive
  const mp4Regex = /https?:\/\/[^"'\s<>]+\.mp4[^"'\s<>]*/gi;
  const mp4Matches = [...html.matchAll(mp4Regex)];
  const seenMp4 = new Set();

  for (const [url] of mp4Matches) {
    const clean = url.replace(/\\u0026/g, '&');
    if (seenMp4.has(clean)) continue;
    seenMp4.add(clean);

    // Tenta detectar qualidade no URL
    const label = clean.match(/\b(1080|720|480|360)p?\b/i)?.[1]
      ? `${clean.match(/\b(1080|720|480|360)p?\b/i)[1]}p`
      : 'MP4';

    const workerBase = new URL(episodeUrl);
    const proxyUrl = `${workerBase.origin}/?proxy=${encodeURIComponent(clean)}`;

    results.push({ type: 'mp4', url: clean, proxyUrl, label });
  }

  // ── 2. Sources em JSON embutido (jwplayer, videojs, etc.) ─────────────────
  const sourceJsonRegex = /sources\s*[:=]\s*(\[[\s\S]*?\])/gi;
  for (const [, raw] of html.matchAll(sourceJsonRegex)) {
    try {
      const sources = JSON.parse(raw.replace(/'/g, '"'));
      for (const s of sources) {
        const url = s.file || s.src || s.url;
        if (!url || seenMp4.has(url)) continue;
        seenMp4.add(url);
        const label = s.label || s.size || 'MP4';
        const workerBase = new URL(episodeUrl);
        results.push({
          type: 'mp4',
          url,
          proxyUrl: `${workerBase.origin}/?proxy=${encodeURIComponent(url)}`,
          label: String(label),
        });
      }
    } catch {}
  }

  // ── 3. Blogger / Google Drive embeds ─────────────────────────────────────
  // Busca iframes do Blogger ou drive.google.com
  const bloggerRegex =
    /https?:\/\/([\w-]+\.blogspot\.com|www\.blogger\.com|[-\w]+\.blogspot\.[a-z]+)[^"'\s<>]*/gi;
  const driveRegex =
    /https?:\/\/drive\.google\.com\/(?:file\/d\/|uc\?)[^"'\s<>]*/gi;
  const iframeRegex = /<iframe[^>]+src=["']([^"']+)["'][^>]*>/gi;

  const embedUrls = new Set();

  for (const [, src] of html.matchAll(iframeRegex)) {
    const decoded = src.replace(/&amp;/g, '&');
    if (
      decoded.includes('blogger') ||
      decoded.includes('blogspot') ||
      decoded.includes('drive.google') ||
      decoded.includes('youtube')
    ) {
      embedUrls.add(decoded);
    }
  }

  for (const [url] of html.matchAll(bloggerRegex)) embedUrls.add(url);
  for (const [url] of html.matchAll(driveRegex)) embedUrls.add(url);

  for (const embedUrl of embedUrls) {
    const isBlogger =
      embedUrl.includes('blogger') || embedUrl.includes('blogspot');
    const workerBase = new URL(episodeUrl);
    const resolveUrl = `${workerBase.origin}/?resolve=${encodeURIComponent(embedUrl)}`;

    results.push({
      type: 'iframe',
      url: embedUrl,
      isBlogger,
      resolveUrl: isBlogger ? resolveUrl : undefined,
      label: isBlogger ? 'Blogger' : 'Embed',
    });
  }

  // ── 4. jwplayer / hlsUrl (m3u8) ──────────────────────────────────────────
  const m3u8Regex = /https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*/gi;
  for (const [url] of html.matchAll(m3u8Regex)) {
    if (seenMp4.has(url)) continue;
    seenMp4.add(url);
    results.push({ type: 'hls', url, label: 'HLS' });
  }

  if (results.length === 0) {
    return err('Nenhuma fonte encontrada nesta página', 404);
  }

  await cacheSet(env, cacheKey, results);
  return json({ success: true, results });
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT 2 — Proxy de vídeo (suporte a Range)
// GET /?proxy=https://cdn.example.com/video.mp4
// ─────────────────────────────────────────────────────────────────────────────
async function handleProxy(videoUrl, request) {
  const rangeHeader = request.headers.get('Range');

  const fetchHeaders = {
    ...BROWSER_HEADERS,
    Referer: 'https://animesdrive.online/',
    Origin: 'https://animesdrive.online',
  };

  if (rangeHeader) {
    fetchHeaders['Range'] = rangeHeader;
  }

  let upstream;
  try {
    upstream = await fetch(videoUrl, {
      headers: fetchHeaders,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    return err(`Proxy falhou: ${e.message}`, 502);
  }

  // Repassa os headers relevantes
  const responseHeaders = new Headers(CORS);
  const pass = [
    'Content-Type',
    'Content-Length',
    'Content-Range',
    'Accept-Ranges',
    'Last-Modified',
    'ETag',
  ];
  for (const h of pass) {
    const val = upstream.headers.get(h);
    if (val) responseHeaders.set(h, val);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT 3 — Resolver Blogger embed → MP4
// GET /?resolve=https://xxxxx.blogspot.com/...
// ─────────────────────────────────────────────────────────────────────────────
async function handleResolve(bloggerUrl, request) {
  let html;
  try {
    const res = await fetch(bloggerUrl, {
      headers: {
        ...BROWSER_HEADERS,
        Referer: 'https://animesdrive.online/',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return err(`Blogger retornou ${res.status}`, 502);
    html = await res.text();
  } catch (e) {
    return err(`Falha ao buscar Blogger: ${e.message}`, 502);
  }

  const sources = [];
  const seen = new Set();

  // Busca mp4 direto
  const mp4Regex = /https?:\/\/[^"'\s<>]+\.mp4[^"'\s<>]*/gi;
  for (const [url] of html.matchAll(mp4Regex)) {
    if (seen.has(url)) continue;
    seen.add(url);
    const label =
      url.match(/\b(1080|720|480|360)p?\b/i)?.[1] + 'p' || 'MP4';
    sources.push({ url, label });
  }

  // Busca em JSON embutido (videoSources, sources, etc.)
  const jsonSrcRegex = /(?:videoSources|sources|playlist)\s*[:=]\s*(\[[\s\S]*?\])/gi;
  for (const [, raw] of html.matchAll(jsonSrcRegex)) {
    try {
      const arr = JSON.parse(raw.replace(/'/g, '"'));
      for (const s of arr) {
        const url = s.file || s.src || s.url;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        sources.push({ url, label: s.label || 'MP4' });
      }
    } catch {}
  }

  if (sources.length === 0) {
    return err('Nenhum MP4 encontrado no Blogger', 404);
  }

  return json({ success: true, sources });
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler principal
// ─────────────────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    // Preflight CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method !== 'GET') {
      return err('Método não permitido', 405);
    }

    const { searchParams } = new URL(request.url);

    const urlParam = searchParams.get('url');
    const proxyParam = searchParams.get('proxy');
    const resolveParam = searchParams.get('resolve');

    if (urlParam) {
      return handleScrape(decodeURIComponent(urlParam), env);
    }

    if (proxyParam) {
      return handleProxy(decodeURIComponent(proxyParam), request);
    }

    if (resolveParam) {
      return handleResolve(decodeURIComponent(resolveParam), request);
    }

    // Health check / info
    return json({
      name: 'AnimesDrive Worker',
      version: '1.0.0',
      endpoints: {
        scrape: '/?url=<episodePageUrl>',
        proxy: '/?proxy=<videoUrl>',
        resolve: '/?resolve=<bloggerEmbedUrl>',
      },
    });
  },
};
