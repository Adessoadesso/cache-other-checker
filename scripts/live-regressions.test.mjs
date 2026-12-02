import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { allowedByRobots, backendInfo, makeClient, mediaInfo, noindex, pageInfo, parse, regressions, timingStats } from './live-regressions.mjs';

test('HTML parser checks real server-rendered elements and ignores form strings in script', () => {
  const clean = pageInfo(Buffer.from(
    '<link href="https://example.test/" rel=canonical><meta content="noindex, follow" name=robots>' +
    '<p class="blog-comment__confirmation" hidden></p><img src="/x.jpg">' +
    '<source srcset="/x.webp 640w, /y.webp 800w"><script>const text = "Photo pending";</script>'
  ));
  assert.deepEqual(clean.canonical, ['https://example.test/']);
  assert.equal(clean.imgCount, 1);
  assert.equal(clean.srcsetCount, 1);
  assert.equal(clean.pending, false);
  assert.deepEqual(clean.messages, []);
  assert.equal(noindex(clean.robots[0].content), true);
  assert.equal(noindex('googlebot: none'), true);
  assert.equal(noindex('index, follow, max-image-preview:large'), false);

  const regressed = pageInfo(Buffer.from(
    '<span>Photo pending</span><p class=enquiry-form__error id=error hidden><strong>Security check failed.</strong></p>' +
    '<p id=reserve-done-msg>Thanks</p><script src="/cdn-cgi/challenge-platform/h/g/jsd/r/abc"></script>' +
    '<img><source srcset="">'
  ));
  assert.equal(regressed.pending, true);
  assert.deepEqual(regressed.messages, ['error', 'reserve-done-msg']);
  assert.equal(regressed.detection, true);
  assert.equal(regressed.imgCount, 0);
  assert.equal(regressed.srcsetCount, 0);
});

test('media decoder rejects truncated images, incorrect media types and HTML lookalikes', () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  assert.equal(mediaInfo(gif, 'image/gif; foo=bar').valid, true);
  assert.equal(mediaInfo(gif, 'image/png').valid, false);
  assert.equal(mediaInfo(gif.subarray(0, 25), 'image/gif').valid, false);
  assert.equal(mediaInfo(Buffer.from('<html>Error</html>'), 'image/jpeg').valid, false);
  assert.equal(mediaInfo(gif, 'image/gif').xmpRights, false);
});

test('fallback policy catches cached legacy responses even without a Bunny status header', () => {
  const fallback = { 'x-media-backend': 'bunny-miss-r2', 'cache-control': 'public, max-age=30, s-maxage=120' };
  assert.equal(backendInfo(fallback).fallback, true);
  assert.equal(backendInfo(fallback).ttlOK, true);
  assert.equal(backendInfo({ ...fallback, age: '121' }).ttlOK, false);
  assert.equal(backendInfo({ ...fallback, 'cache-control': 'max-age=31, s-maxage=120' }).ttlOK, false);
  assert.equal(backendInfo({ ...fallback, 'cache-control': 'max-age=30, s-maxage=31536000' }).ttlOK, false);
  assert.equal(backendInfo({ ...fallback, 'cache-control': 'max-age=30, max-age=0' }).ttlOK, false);
  assert.equal(backendInfo({ 'x-media-backend': 'r2', 'x-bunny-upstream-status': '503' }, true).fallback, true);
  assert.deepEqual(backendInfo({ 'x-media-backend': 'r2' }, true).expected, 'r2');
  assert.deepEqual(backendInfo({ 'x-media-backend': 'r2' }).expected, 'bunny');
  assert.equal(backendInfo({ 'x-media-backend': 'bunny-403-r2' }, true).fallback, true);
});

test('robots resolves crawler groups, wildcards, end anchors, and Allow ties', () => {
  const robots = 'User-agent: *\nDisallow: /images/*\nAllow: /images/ok.jpg$\n\n' +
    'User-agent: Googlebot\nDisallow: /private\nAllow: /private\nDisallow: /whole\n\n' +
    'User-agent: Googlebot-Image\nDisallow: /restricted';
  assert.equal(allowedByRobots(robots, '*', '/images/ok.jpg'), true);
  assert.equal(allowedByRobots(robots, '*', '/images/ok.jpg/webp'), false);
  assert.equal(allowedByRobots(robots, 'Googlebot', '/private'), true);
  assert.equal(allowedByRobots(robots, 'Googlebot', '/whole'), false);
  assert.equal(allowedByRobots(robots, 'Googlebot-Image', '/restricted/a'), false);
  assert.equal(allowedByRobots(robots, 'Googlebot-Image', '/images/a'), true);
});

test('sitemaps and feeds require well-formed XML and read namespace URIs', () => {
  const xml = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
    'xmlns:i="http://www.google.com/schemas/sitemap-image/1.1">' +
    '<url><loc>https://example.test/</loc><i:image><i:loc>https://example.test/a.jpg?a=1&amp;b=2</i:loc></i:image></url></urlset>';
  assert.deepEqual(parse('xml', Buffer.from(xml)).images, ['https://example.test/a.jpg?a=1&b=2']);
  const rss = '<rss xmlns:m="http://search.yahoo.com/mrss/"><channel><item><title>A</title>' +
    '<m:content medium="image" url="https://example.test/a.jpg"/></item></channel></rss>';
  assert.equal(parse('xml', Buffer.from(rss)).items[0].media[0].medium, 'image');
  assert.throws(() => parse('xml', Buffer.from('<urlset><url></urlset>')), /mismatched tag/);
  assert.throws(() => parse('xml', Buffer.from('<!DOCTYPE rss><rss/>')), /unexpected XML DTD/);
});

test('request client retries once, tracks both sizes and uses measured timings', async (t) => {
  const payload = Buffer.from('hello '.repeat(100));
  const compressed = gzipSync(payload);
  let count = 0;
  let received;
  const server = createServer((req, res) => {
    received = req.headers;
    if (++count === 1) return res.writeHead(503).end('retry');
    if (req.headers['if-none-match'] === 'W/"actual"') return res.writeHead(304).end();
    res.writeHead(200, {
      'content-encoding': 'gzip', 'content-length': compressed.length,
      'cf-cache-status': 'HIT', 'cf-ray': '123-LHR', 'server-timing': 'old;dur=9999',
    }).end(compressed);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const { get, requests } = makeClient({});
  const result = await get(url);
  assert.deepEqual(result.body, payload);
  assert.equal(result.row.wireBytes, compressed.length);
  assert.equal(result.row.decodedBytes, payload.length);
  assert.equal(result.row.colo, 'LHR');
  assert.equal(requests[0].status, 503);
  assert.equal(requests[1].attempt, 2);
  const conditional = await get(url, { method: 'HEAD', headers: { 'if-none-match': 'W/"actual"' } });
  assert.equal(received['cache-control'], undefined);
  assert.equal(conditional.row.status, 304);
  assert.equal(conditional.body.length, 0);
  const stats = timingStats(requests);
  assert.equal(stats.HIT.count, 1);
  assert.equal(stats.HIT.ttfbMs.median, result.row.ttfbMs);
  assert.equal(stats.MISS.downloadMs.p90, null);
});

test('HTML regression orchestration uses representation validators and fails mismatched outcomes', async () => {
  const origin = 'https://example.test';
  const traces = [];
  const checks = await regressions(origin, async (url, options) => {
    const { headers = {}, method = 'GET', label } = options;
    traces.push({ url, method, headers, label });
    const tags = { identity: '"identity"', gzip: 'W/"gzip"' };
    const encoding = headers['accept-encoding'] || 'identity';
    const match = headers['if-none-match'] === tags[encoding];
    const isHome = url === origin + '/';
    const status = label?.startsWith('HTML') || label?.startsWith('Initial') ?
      (match && !(isHome && encoding === 'gzip' && method === 'HEAD') ? 304 : 200) : 404;
    return {
      row: { status, headers: { etag: tags[encoding], 'content-encoding': encoding === 'gzip' ? encoding : null, 'content-type': 'text/html' } },
      body: status === 304 || method === 'HEAD' ? Buffer.alloc(0) :
        Buffer.from('<link rel=canonical href="' + url + '"><img src="/a.jpg" srcset="/a.jpg 800w">'),
    };
  }, []);
  const homepage = checks.filter((entry) => entry.url === origin + '/');
  assert.equal(homepage.find((entry) => entry.name === 'HTML identity GET if-none-match').ok, true);
  assert.equal(homepage.find((entry) => entry.name === 'HTML gzip GET if-none-match').ok, true);
  assert.equal(homepage.find((entry) => entry.name === 'HTML gzip HEAD if-none-match').ok, false);
  assert.equal(homepage.find((entry) => entry.name === 'HTML gzip nonmatching GET').ok, true);
  assert.ok(traces.some(({ label, headers }) =>
    label === 'HTML gzip HEAD if-none-match' && headers['if-none-match'] === 'W/"gzip"'));
});

test('watch schema checker counts graph entities and rejects iframe content URLs', async () => {
  const { parse, watchVideoIssues } = await import('./live-regressions.mjs');
  const expected = {
    name: 'Dublin walk', description: 'A walk along the Liffey.',
    thumbnailUrl: 'https://example.com/dublin.jpg', uploadDate: '2026-10-31T12:12:35.448Z',
    embedUrl: 'https://player.mediadelivery.net/embed/1/id?autoplay=false',
    url: 'https://example.com/live/watch/id',
  };
  const entry = { '@type': ['Thing', 'VideoObject'], ...expected };
  const schema = (graph) => parse('html', Buffer.from(
    `<script type="application/ld+json">${JSON.stringify({ '@graph': graph })}</script>
    <iframe src="${expected.embedUrl}"></iframe>`)).videos;
  assert.deepEqual(watchVideoIssues(schema([entry]), expected), []);
  assert.match(watchVideoIssues(schema([entry, entry]), expected)[0], /found 2/);
  assert.ok(watchVideoIssues(schema([{ ...entry, thumbnailUrl: '' }]), expected).includes('thumbnailUrl'));
  assert.ok(watchVideoIssues(schema([{ ...entry, contentUrl: expected.embedUrl.split('?')[0] }]), expected).includes('contentUrl'));
});
