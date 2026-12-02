import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

const parser = fileURLToPath(new URL('./live-parse.py', import.meta.url));
const tracked = [
  'cache-control', 'etag', 'last-modified', 'cf-cache-status', 'cf-ray',
  'x-html-version', 'x-media-backend', 'x-bunny-upstream-status', 'age',
  'content-type', 'content-length', 'content-encoding', 'x-robots-tag',
  'server-timing', 'location',
];
const sitemapNS = '{http://www.sitemaps.org/schemas/sitemap/0.9}';
const recent = '/blog-ireland-guide/plassey-shipwreck-inisheer-lighthouse';
const hero = '/images/blogWM/2026/December-2026/x_C2A5503-panoramic-ireland-plassey-shipwreck-aran-islands-galway-lighthouse-inisheer';
const workshop = '/photography-experiences-ireland';
const pages = [
  '/', '/about', '/blog-ireland-guide/galway-oyster-festival-48-hours-galway',
  '/blog-ireland-guide/40-foot-forty-foot-dublin-bay-swimming-irish-sea-return-famous-location',
  recent, workshop,
];
const bots = {
  page: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  image: 'Googlebot-Image/1.0',
};
const transient = new Set([408, 425, 429, 500, 502, 503, 504]);
const maxBody = 16 * 1024 * 1024;

export function makeClient(defaultHeaders) {
  const requests = [];
  const deadline = AbortSignal.timeout(105_000);

  async function get(url, { method = 'GET', headers = {}, label = 'legacy' } = {}) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const row = { url, method, label, attempt };
      requests.push(row);
      const start = performance.now();
      try {
        const response = await new Promise((resolve, reject) => {
          const send = url.startsWith('https:') ? httpsRequest : httpRequest;
          const req = send(url, {
            method, headers: { ...defaultHeaders, ...headers },
            signal: AbortSignal.any([deadline, AbortSignal.timeout(4_000)]),
          }, resolve);
          req.on('error', reject);
          req.end();
        });
        row.ttfbMs = Math.round(performance.now() - start);
        row.status = response.statusCode;
        row.headers = Object.fromEntries(tracked.map((key) => [key, response.headers[key] ?? null]));
        row.colo = row.headers['cf-ray']?.split('-').at(-1) ?? null;
        row.wireContentLength = row.headers['content-length'];
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > maxBody) throw new RangeError('response exceeds 16 MiB wire limit');
          chunks.push(chunk);
        }
        row.downloadMs = Math.round(performance.now() - start);
        row.wireBytes = size;
        let body = Buffer.concat(chunks, size);
        const decoder = { gzip: gunzipSync, br: brotliDecompressSync, deflate: inflateSync }
          [row.headers['content-encoding']];
        if (size && decoder) body = decoder(body, { maxOutputLength: maxBody });
        row.decodedBytes = body.length;
        if (attempt === 1 && transient.has(row.status) && !deadline.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          continue;
        }
        return { row, body, response: {
          status: response.statusCode,
          headers: { get: (name) => response.headers[name.toLowerCase()] ?? null },
        } };
      } catch (error) {
        row.error = [error.message, error.cause?.code].filter(Boolean).join(' ');
        if (attempt === 2 || deadline.aborted || error instanceof RangeError) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }

  return { get, requests };
}

export function parse(mode, body) {
  const child = spawnSync(process.env.LIVE_CHECK_PYTHON || 'python', [parser, mode], {
    input: body, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 5000,
  });
  if (child.error || child.status !== 0) {
    throw new Error(child.error?.message || child.stderr.trim().split('\n').at(-1) || 'parser failed');
  }
  return JSON.parse(child.stdout);
}

export function pageInfo(body) {
  const { tags, pending, messages } = parse('html', body);
  const links = tags.filter(([tag, attrs]) => tag === 'link' && attrs.rel?.toLowerCase().split(/\s+/).includes('canonical'));
  const robots = tags.filter(([tag, attrs]) => tag === 'meta' && /^(robots|googlebot|googlebot-image)$/i.test(attrs.name || ''));
  const imgs = tags.filter(([tag, attrs]) => tag === 'img' && attrs.src);
  const responsive = tags.filter(([tag, attrs]) =>
    (tag === 'source' || tag === 'img') && /(?:^|,\s*)\S+\s+\d+w(?:,|$)/.test(attrs.srcset || ''));
  const detection = /\/cdn-cgi\/challenge-platform\/[^"'<> \t\r\n]*(?:\/jsd\b|\/scripts\/jsd\/)|(?:window\.)?__CF\$cv\$params\b/i.test(body.toString());
  return {
    canonical: links.map(([, attrs]) => attrs.href), robots: robots.map(([, attrs]) => attrs),
    pending, messages, detection, imgCount: imgs.length, srcsetCount: responsive.length,
    heroJpeg: imgs.some(([, attrs]) => attrs.src === hero + '.jpg'),
    heroWebpSet: responsive.some(([, attrs]) => attrs.srcset.includes(hero + '-800.webp 800w')),
    heroJpegSet: responsive.some(([, attrs]) => attrs.srcset.includes(hero + '-800.jpg 800w')),
  };
}

export function watchVideoIssues(videos, expected) {
  if (videos.length !== 1) return [`Expected one VideoObject, found ${videos.length}`];
  const [video] = videos;
  const issues = [];
  for (const field of ['name', 'description', 'thumbnailUrl', 'uploadDate', 'embedUrl', 'url']) {
    if (typeof video[field] !== 'string' || !video[field].trim() || video[field] !== expected[field]) {
      issues.push(field);
    }
  }
  for (const field of ['thumbnailUrl', 'embedUrl', 'url']) {
    if (!URL.canParse(video[field]) || new URL(video[field]).protocol !== 'https:') issues.push(`${field} HTTPS`);
  }
  if (!Number.isFinite(Date.parse(video.uploadDate)) || !/T.+(?:Z|[+-]\d{2}:\d{2})$/.test(video.uploadDate)) {
    issues.push('uploadDate timezone');
  }
  if (video.duration !== undefined || expected.durationSeconds != null) {
    const duration = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(video.duration);
    const seconds = duration && Number(duration[1] || 0) * 3600 +
      Number(duration[2] || 0) * 60 + Number(duration[3] || 0);
    if (!seconds || (expected.durationSeconds != null && seconds !== Number(expected.durationSeconds))) {
      issues.push('duration');
    }
  }
  if (video.contentUrl !== undefined) {
    const url = URL.canParse(video.contentUrl) && new URL(video.contentUrl);
    const player = URL.canParse(video.embedUrl) && new URL(video.embedUrl);
    if (!url || url.protocol !== 'https:' ||
        (player && url.origin === player.origin && url.pathname === player.pathname) ||
        /\/(?:embed|iframe)(?:\/|$)/i.test(url.pathname)) issues.push('contentUrl');
  }
  return issues;
}

export const noindex = (value) => /(?:^|[\s,:])(?:noindex|none)(?=$|[\s,])/i.test(value || '');

export function mediaInfo(body, contentType) {
  const type = contentType?.split(';')[0].trim().toLowerCase();
  const jpeg = body.length > 12 && body[0] === 255 && body[1] === 216;
  const metadata = { xmpRights: false, iptcRights: false };
  if (jpeg) {
    for (let offset = 2; offset + 4 <= body.length && body[offset] === 255;) {
      const marker = body[offset + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const length = body.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > body.length) break;
      const segment = body.subarray(offset + 4, offset + 2 + length);
      if (marker === 0xe1 && segment.subarray(0, 29).toString() === 'http://ns.adobe.com/xap/1.0/\0') {
        const xml = segment.toString();
        metadata.xmpRights ||= /<(?:dc:creator|photoshop:AuthorsPosition)[\s>]/.test(xml) &&
          /<(?:dc:rights|xmpRights:UsageTerms)[\s>]/.test(xml) && /Darren McLoughlin/.test(xml);
      }
      if (marker === 0xed && segment.subarray(0, 14).toString() === 'Photoshop 3.0\0') {
        metadata.iptcRights ||= segment.includes(Buffer.from([0x1c, 2, 116])) &&
          segment.includes(Buffer.from('Darren McLoughlin'));
      }
      offset += 2 + length;
    }
  }
  const decoded = parse('image', body);
  return { type, ...decoded, valid: decoded.mime === type && !!decoded.mime, ...metadata };
}

export function backendInfo(headers, intentionalR2 = false) {
  const backend = headers['x-media-backend'];
  const upstream = headers['x-bunny-upstream-status'];
  const fallback = /^bunny-.*-r2$/i.test(backend || '') || (backend === 'r2' && !!upstream);
  const shared = [];
  const browser = [];
  for (const directive of (headers['cache-control'] || '').split(',')) {
    const match = /^\s*(s-maxage|max-age)\s*=\s*"?(\d+)"?\s*$/i.exec(directive);
    if (match) (match[1].toLowerCase() === 's-maxage' ? shared : browser).push(Number(match[2]));
  }
  const ttlOK = browser.length === 1 && browser[0] <= 30 &&
    (shared.length === 1 ? shared[0] <= 120 : shared.length === 0) &&
    (!headers.age || /^\d+$/.test(headers.age) && Number(headers.age) <= (shared[0] ?? browser[0]));
  const expected = intentionalR2 ? 'r2' : 'bunny';
  return { backend, expected, fallback, ttlOK, shared, browser, upstream };
}

export function allowedByRobots(text, agent, path) {
  const groups = [];
  let group;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(user-agent|allow|disallow)\s*:\s*([^#]*)(?:#.*)?$/i.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    const data = value.trim();
    if (key.toLowerCase() === 'user-agent') {
      if (!group || group.rules.length) groups.push(group = { agents: [], rules: [] });
      group.agents.push(data.toLowerCase());
    } else if (group && data) group.rules.push([key.toLowerCase(), data]);
  }
  const product = agent.toLowerCase();
  const specificity = ({ agents }) => Math.max(-1, ...agents.map((a) =>
    a === product ? a.length : a === '*' ? 0 : -1));
  const best = Math.max(-1, ...groups.map(specificity));
  const rules = groups.filter((g) => specificity(g) === best && best >= 0)
    .flatMap((g) => g.rules).filter(([, pattern]) => {
      const escaped = pattern.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return new RegExp('^' + escaped.replace(/\\\$$/, '$')).test(path);
    }).sort(([a, x], [b, y]) => y.replace(/[*$]/g, '').length -
      x.replace(/[*$]/g, '').length || Number(b === 'allow') - Number(a === 'allow'));
  return rules[0]?.[0] !== 'disallow';
}

export function timingStats(requests) {
  const percentile = (values, p) => {
    const sorted = values.slice().sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return p === 0.5
      ? (sorted[middle] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2
      : sorted[Math.ceil(sorted.length * p) - 1];
  };
  const full = requests.filter((r) => r.method === 'GET' && r.status === 200 && !r.error);
  return Object.fromEntries(['HIT', 'MISS', 'OTHER'].map((state) => {
    const rows = full.filter((r) => {
      const cf = r.headers['cf-cache-status']?.toUpperCase();
      return state === 'OTHER' ? !['HIT', 'MISS'].includes(cf) : cf === state;
    });
    const timings = (field) => ({
      median: percentile(rows.map((r) => r[field]), 0.5),
      p90: percentile(rows.map((r) => r[field]), 0.9),
    });
    return [state, { count: rows.length, ttfbMs: timings('ttfbMs'), downloadMs: timings('downloadMs') }];
  }));
}

export async function regressions(origin, get, existingMedia) {
  const checks = [];
  const absolute = (path) => new URL(path, origin).href;
  const check = (name, url, expected, actual, ok, warn = false) => {
    checks.push({
      name, url, expected, actual, ok: ok || warn, warn: !ok && warn,
      detail: expected + ' → ' + (typeof actual === 'string' ? actual : JSON.stringify(actual)),
    });
    return ok;
  };
  const request = async (label, url, options = {}) => {
    try {
      return await get(url, { ...options, label });
    } catch (error) {
      check(label, url, 'HTTP response within retry budget', String(error), false);
      return null;
    }
  };
  const status = (name, url, result, want) => result &&
    check(name, url, 'HTTP ' + want, result.row.status, result.row.status === want);
  async function conditional(url, label, result, options, methods, wrong = false, media = false) {
    const { etag, 'last-modified': modified } = result.row.headers;
    const validators = {};
    if (/^(?:W\/)?"[^"]*"$/.test(etag || '')) validators['if-none-match'] = etag;
    if (media && modified && Number.isFinite(Date.parse(modified))) validators['if-modified-since'] = modified;
    if (!check(label + ' validator', url, media ? 'valid ETag or Last-Modified' : 'native ETag',
      { etag, modified }, Object.keys(validators).length > 0, media)) return;

    for (const [header, value] of Object.entries(validators)) {
      for (const method of methods) {
        const name = label + ' ' + method + ' ' + header;
        const response = await request(name, url, {
          method, headers: { ...options, [header]: value },
        });
        if (response) {
          check(name, url, 'HTTP 304 with zero body bytes',
            { status: response.row.status, bytes: response.body.length },
            response.row.status === 304 && response.body.length === 0);
        }
      }
    }
    if (wrong) {
      const name = label + ' nonmatching GET';
      status(name, url, await request(name, url, {
        headers: { ...options, 'if-none-match': '"' + randomUUID() + '"' },
      }), 200);
    }
  }
  function content(url, result, { search = false, img = false, responsive = false, path, label = 'HTML' } = {}) {
    const type = result.row.headers['content-type'];
    check(label + ' content type', url, 'text/html', type, /^text\/html\b/i.test(type || ''));
    const info = pageInfo(result.body);
    const robotsHeader = result.row.headers['x-robots-tag'];
    const robotsMeta = info.robots.map((attrs) => attrs.content);
    check(label + ' canonical', url, url, info.canonical,
      info.canonical.length === 1 && info.canonical[0] === url);
    check(label + ' robots', url, search ? 'noindex in robots meta and response header' : 'indexable in meta and headers',
      { robotsMeta, robotsHeader }, search
        ? info.robots.some((attrs) => attrs.name.toLowerCase() === 'robots' && noindex(attrs.content)) && noindex(robotsHeader)
        : ![...robotsMeta, robotsHeader].some(noindex));
    check(label + ' server-rendered placeholders', url, 'no Photo pending or populated hidden form messages',
      { photoPending: info.pending, hiddenMessages: info.messages }, !info.pending && !info.messages.length);
    check(label + ' Cloudflare JS detection', url, 'no injected JavaScript Detections', info.detection, !info.detection);
    if (img) check(label + ' img', url, 'server-rendered img with src', info.imgCount, info.imgCount > 0);
    if (responsive) check(label + ' srcset', url, 'server-rendered responsive srcset', info.srcsetCount, info.srcsetCount > 0);
    if (path === recent) check(label + ' article hero', url, 'Plassey img src and JPEG/WebP srcsets',
      { img: info.heroJpeg, jpeg: info.heroJpegSet, webp: info.heroWebpSet },
      info.heroJpeg && info.heroJpegSet && info.heroWebpSet);
  }
  async function html(path, variants = false, bot = false) {
    const url = absolute(path);
    const label = bot ? 'Googlebot HTML' : 'HTML';
    for (const encoding of variants ? ['identity', 'gzip'] : ['identity']) {
      // Browser-shaped Accept can invoke edge HTML transformations that remove native validators.
      const browserHeaders = { 'accept-encoding': encoding, ...(bot && { 'user-agent': bots.page }) };
      const headers = variants ? { ...browserHeaders, accept: '*/*' } : browserHeaders;
      const name = label + ' ' + encoding;
      const result = await request(variants && encoding === 'identity' ? 'Initial HTML identity' : name, url, { headers });
      if (!status(name, url, result, 200)) continue;
      if (encoding === 'identity') {
        const browser = variants ? await request(label + ' browser markup', url, { headers: browserHeaders }) : result;
        if (status(label + ' markup', url, browser, 200)) content(url, browser, {
          search: path === '/search', img: pages.includes(path), path,
          responsive: pages.includes(path) && path !== '/about', label,
        });
      }
      if (variants) {
        const actual = result.row.headers['content-encoding'] || 'identity';
        check(name + ' encoding', url, encoding, actual, actual === encoding);
        // Cloudflare can strip an ETag on a transformed GET while retaining it on HEAD.
        let validator = result;
        if (!result.row.headers.etag) {
          const head = await request(name + ' validator HEAD', url, { method: 'HEAD', headers });
          if (status(name + ' validator HEAD', url, head, 200)) validator = head;
        }
        await conditional(url, name, validator, headers, ['GET', 'HEAD'], true);
      }
    }
  }
  async function image(path, { metadata, bot = false, expectedR2 = false } = {}) {
    const url = absolute(path);
    const label = bot ? 'Googlebot-Image' : 'Image';
    const headers = { 'accept-encoding': 'identity', accept: '*/*', ...(bot && { 'user-agent': bots.image }) };
    const result = await request(label, url, { headers });
    if (!status(label, url, result, 200)) return;
    const info = mediaInfo(result.body, result.row.headers['content-type']);
    check(label + ' bytes', url, 'decodable image matching Content-Type', info, info.valid);
    const delivery = backendInfo(result.row.headers, expectedR2);
    check(label + ' backend', url, delivery.expected, delivery,
      !delivery.fallback && delivery.backend === delivery.expected);
    if (delivery.fallback) check(label + ' fallback TTL', url, 'browser ≤30s, shared ≤120s and Age within TTL',
      { cacheControl: result.row.headers['cache-control'], age: result.row.headers.age }, delivery.ttlOK);
    if (metadata) check(label + ' embedded rights', url, metadata + ' author and rights present', info, info[metadata]);
    if (!bot) {
      let validator = result;
      if (!result.row.headers.etag) {
        const head = await request(label + ' validator HEAD', url, { method: 'HEAD', headers });
        if (status(label + ' validator HEAD', url, head, 200)) validator = {
          row: { headers: {
            etag: head.row.headers.etag,
            'last-modified': result.row.headers['last-modified'] || head.row.headers['last-modified'],
          } },
        };
      }
      await conditional(url, label, validator, headers, ['GET'], false, true);
    }
  }
  function localUrl(url) {
    try { return new URL(url).origin === origin; } catch { return false; }
  }
  async function xml(url, kind, isStatic) {
    const result = await request(kind, url, { headers: { 'accept-encoding': 'identity' } });
    if (!status(kind, url, result, 200)) return null;
    const type = result.row.headers['content-type'];
    check(kind + ' content type', url, 'XML Content-Type', type, /^(application|text)\/(?:[\w.-]+\+)?xml\b/i.test(type || ''));
    const data = parse('xml', result.body);
    if (isStatic) await conditional(url, kind, result, { 'accept-encoding': 'identity' }, ['GET']);
    return data;
  }
  async function watchVideo(expected) {
    const { url, thumbnailUrl } = expected;
    const label = 'Watch VideoObject';
    const result = await request(label, url, { headers: { 'accept-encoding': 'identity' } });
    if (!status(label, url, result, 200)) return;
    content(url, result, { label });
    const { videos, tags } = parse('html', result.body);
    const issues = watchVideoIssues(videos, expected);
    if (!tags.some(([tag, attrs]) => tag === 'iframe' && attrs.src === expected.embedUrl)) {
      issues.push('iframe src');
    }
    if (!check(label, url, 'one complete VideoObject matching sitemap metadata', issues, !issues.length)) return;
    const thumbnail = await request('Watch thumbnail', thumbnailUrl);
    if (!status('Watch thumbnail', thumbnailUrl, thumbnail, 200)) return;
    const info = mediaInfo(thumbnail.body, thumbnail.row.headers['content-type']);
    check('Watch thumbnail', thumbnailUrl, 'decodable image matching Content-Type', info, info.valid);
  }
  async function sitemaps() {
    const url = absolute('/sitemap-index.xml');
    const index = await xml(url, 'Sitemap index', true);
    if (!index) return [];
    const children = [...new Set(index.locations)];
    const valid = index.root === sitemapNS + 'sitemapindex' &&
      ['/sitemap-0.xml', '/sitemap-videos.xml'].every((p) => children.includes(absolute(p))) &&
      children.length <= 8 && children.length === index.locations.length &&
      children.every((entry) => localUrl(entry) && /^\/sitemap[-\w]*\.xml$/.test(new URL(entry).pathname));
    if (!check('Sitemap children', url, 'unique same-origin sitemap URLs including content and video (max 8)',
      { root: index.root, children }, valid)) return [];
    const images = [];
    await pool(children.map((child) => task('Sitemap child', child, async () => {
      const video = child === absolute('/sitemap-videos.xml');
      const data = await xml(child, video ? 'Video sitemap' : 'Static sitemap', !video);
      if (!data) return;
      check('Sitemap entries', child, 'nonempty namespaced urlset with same-origin loc entries' + (video ? ' and videos' : ''),
        { root: data.root, locations: data.locations.length, videos: data.videos },
        data.root === sitemapNS + 'urlset' && data.locations.length > 0 &&
          data.locations.every(localUrl) && (!video || data.videos > 0));
      if (video) {
        const day = Math.floor(Date.now() / 86_400_000);
        for (const prefix of ['/live/watch/', '/videos/']) {
          const candidates = data.videoEntries.filter(({ url }) =>
            localUrl(url) && new URL(url).pathname.startsWith(prefix));
          if (check('Watch sitemap coverage', child, `at least one ${prefix} watch page`,
            candidates.length, candidates.length > 0)) {
            const entry = candidates[day % candidates.length];
            await task('Watch VideoObject', entry.url, () => watchVideo(entry))();
          }
        }
      }
      images.push(...data.images);
    })));
    if (!check('Image sitemap entries', url, 'nonempty same-origin image locations', images.length,
      images.length > 0 && images.every(localUrl))) return [];
    const candidates = [...new Set(images)].filter((entry) => /\.(jpe?g|webp|png|gif)$/i.test(new URL(entry).pathname)).sort();
    const day = Math.floor(Date.now() / 86_400_000);
    return candidates.length ? [0, 1, 2].slice(0, candidates.length)
      .map((offset) => candidates[(day * 3 + offset) % candidates.length]) : [];
  }
  async function rss() {
    const url = absolute('/rss.xml');
    const data = await xml(url, 'RSS', false);
    if (!data) return;
    check('RSS structure', url, 'RSS channel with titled items linking to this site',
      { root: data.root, count: data.items.length }, data.root === 'rss' && data.items.length > 0 &&
      data.items.every((item) => item.title && localUrl(item.link)));
    const pinned = data.items.find((item) => item.link === absolute(recent));
    const selected = [...new Set([...data.items.slice(0, 3), ...(pinned ? [pinned] : [])])];
    for (const item of selected) {
      const expectedHero = item.link === absolute(recent) ? absolute(hero + '.jpg') : null;
      check('RSS hero image', url, expectedHero || 'same-origin media:content with medium=image for ' + item.link,
        item.media, item.media.some((m) =>
          m.medium === 'image' && localUrl(m.url) && (!expectedHero || m.url === expectedHero)));
    }
  }
  async function robots() {
    const url = absolute('/robots.txt');
    const result = await request('robots.txt', url);
    if (!status('robots.txt', url, result, 200)) return;
    const text = result.body.toString();
    check('robots.txt sitemap', url, absolute('/sitemap-index.xml'),
      text.match(/^\s*sitemap:\s*(\S+)/gim), text.split(/\r?\n/).some((line) =>
        line.replace(/#.*/, '').trim().toLowerCase() === ('sitemap: ' + absolute('/sitemap-index.xml')).toLowerCase()));
    for (const agent of ['Googlebot', 'Googlebot-Image', '*']) {
      for (const path of [...pages, '/sitemap-index.xml', '/rss.xml', hero + '.jpg']) {
        check('robots.txt ' + agent, absolute(path), 'allowed by ' + url,
          allowedByRobots(text, agent, path) ? 'allowed' : 'blocked', allowedByRobots(text, agent, path));
      }
    }
  }
  function task(name, url, fn) {
    return async () => {
      try { return await fn(); } catch (error) {
        check(name, url, 'successful parsing and validation', String(error), false);
        return [];
      }
    };
  }
  async function pool(tasks) {
    const results = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(5, tasks.length) }, async () => {
      while (next < tasks.length) {
        const index = next++;
        results[index] = await tasks[index]();
      }
    }));
    return results;
  }

  // Only list exact paths explicitly assigned to R2 by production configuration.
  const intentionalR2Paths = new Set((process.env.LIVE_CHECK_R2_ONLY || '').split(',').map((p) => p.trim()).filter(Boolean));
  const imageOptions = (path) => ({ expectedR2: intentionalR2Paths.has(new URL(path, origin).pathname) });
  const fixed = [
    ...existingMedia.map((path, index) => ({ path, ...(index === 0 && { metadata: 'iptcRights' }) })),
    { path: hero + '.jpg', metadata: 'xmpRights' },
    { path: hero + '-800.jpg', metadata: 'xmpRights' },
    { path: hero + '-800.webp' },
  ];
  const [rotating] = await pool([
    task('Sitemaps', absolute('/sitemap-index.xml'), sitemaps),
    task('RSS', absolute('/rss.xml'), rss),
    task('robots.txt', absolute('/robots.txt'), robots),
    ...pages.map((path) => task('HTML', absolute(path), () => html(path, true))),
    ...['/search', '/contact', '/dublin', '/live', '/darren-articles'].map((path) =>
      task('HTML', absolute(path), () => html(path))),
    ...fixed.map(({ path, ...options }) => task('Image', absolute(path), () => image(path, { ...imageOptions(path), ...options }))),
    task('Googlebot HTML', absolute('/'), () => html('/', false, true)),
    task('Googlebot HTML', absolute(recent), () => html(recent, false, true)),
    task('Googlebot-Image', absolute(hero + '-800.jpg'), () => image(hero + '-800.jpg', { ...imageOptions(hero + '-800.jpg'), bot: true })),
  ]);
  await pool((rotating || []).filter((url) => !fixed.some(({ path }) => absolute(path) === url))
    .map((url) => task('Rotating image', url, () => image(url, imageOptions(url)))));
  return checks.sort((a, b) => a.url.localeCompare(b.url) || a.name.localeCompare(b.name));
}
