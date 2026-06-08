/**
 * Subs proxy — крошечный Cloudflare Worker.
 * Пробрасывает запросы к YouTube (страница watch + файл субтитров)
 * и к Google Translate, добавляя CORS-заголовки.
 *
 * Использование:
 *   GET /?url=<ENCODED_TARGET_URL>
 *
 * Разрешены только домены YouTube и Google Translate — чтобы воркер
 * нельзя было использовать как открытый прокси для чего угодно.
 */

const ALLOWED = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtubei.googleapis.com',
  'video.google.com',
  'translate.googleapis.com',
  // YouTube отдаёт baseUrl субтитров с таких хостов:
  'www.google.com',
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }

    const reqUrl = new URL(request.url);
    const target = reqUrl.searchParams.get('url');
    if (!target) {
      return json({ error: 'missing ?url=' }, 400);
    }

    let t;
    try { t = new URL(target); } catch {
      return json({ error: 'bad url' }, 400);
    }

    const host = t.hostname.replace(/^www\./, '');
    const ok = ALLOWED.some((d) => {
      const base = d.replace(/^www\./, '');
      return host === base || host.endsWith('.' + base);
    });
    if (!ok) {
      return json({ error: 'host not allowed: ' + t.hostname }, 403);
    }

    try {
      const upstream = await fetch(t.toString(), {
        headers: {
          // притворяемся обычным десктопным браузером, иначе YouTube
          // отдаёт урезанную страницу без captionTracks
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
            '(KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });

      const body = await upstream.text();
      const headers = new Headers(CORS);
      headers.set(
        'Content-Type',
        upstream.headers.get('Content-Type') || 'text/plain; charset=utf-8'
      );
      headers.set('Cache-Control', 'public, max-age=3600');
      return new Response(body, { status: upstream.status, headers });
    } catch (e) {
      return json({ error: 'fetch failed', detail: String(e) }, 502);
    }
  },
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}
