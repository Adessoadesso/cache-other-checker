import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function describeBackend(backend, cache) {
  const historical = /^(HIT|STALE|REVALIDATED|UPDATING)$/.test(cache);
  const fresh = /^(MISS|EXPIRED|BYPASS|DYNAMIC)$/.test(cache);
  const provenance = historical ? 'historical' : fresh ? 'fresh' : 'unknown';
  let classification = 'unknown-backend';
  if (backend === 'bunny') classification = 'bunny';
  if (backend === 'r2') classification = 'intentional-r2';
  if (/^bunny-(403|miss|network|5xx)-r2$/.test(backend)) {
    if (historical) classification = 'historical-' + backend;
    else classification = fresh ? 'fresh-unexpected-fallback' : 'fallback-unknown-provenance';
  }
  return { classification, provenance };
}

const ms = (value) => value == null ? '-' : value + 'ms';

export function formatLine(i, count, r) {
  const suffix = r.provenance === 'historical' ? '(hist)' :
    r.provenance === 'unknown' ? '(?)' : '';
  const fallback = r.classification.includes('fallback') || r.classification.startsWith('historical-');
  const flag = fallback ? ' WARN ' + r.classification : r.ok ? '' : ' FAIL';
  const retry = r.attempt > 1 ? ' attempt=' + r.attempt : '';
  return [
    '[' + (i + 1) + '/' + count + ']', r.cache, r.colo || 'unknown', r.status,
    r.bytes + 'B', 'ttfb=' + ms(r.ttfbMs), 'total=' + ms(r.ms),
    'backend=' + (r.backend || '-'), 'worker' + suffix + '=' + ms(r.workerMs),
    'bunny' + suffix + '=' + ms(r.bunnyMs), 'age=' + (r.age == null ? '-' : r.age + 's'),
  ].join(' ') + flag + retry + ' ' + new URL(r.url).pathname + (r.error ? ' ' + r.error : '');
}

function stats(rows, field) {
  const values = rows.map((row) => row[field])
    .filter((value) => value != null && value !== '' && Number.isFinite(Number(value)))
    .map(Number).sort((a, b) => a - b);
  if (!values.length) return '-';
  const median = (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
  return median + '/' + values[Math.ceil(values.length * 0.9) - 1] + ' ms (n=' + values.length + ')';
}

export function startReport(directory, pass) {
  fs.mkdirSync(directory, { recursive: true });
  const timestamp = new Date().toISOString().replaceAll(':', '-');
  const base = path.join(directory, 'warm-images-' + timestamp + '-' + randomUUID());
  const runner = process.env.RUNNER_NAME || 'local';
  const run = process.env.GITHUB_RUN_ID || '';
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT || '';
  const rows = [];
  const columns = ['URL', 'Backend', 'Cache', 'Age', 'Colo', 'Timestamp', 'Classification',
    'TimingProvenance', 'TTFBMs', 'TotalMs', 'WorkerMs', 'BunnyMs', 'HTTPStatus', 'Bytes',
    'Success', 'ContentType', 'Pass', 'Runner', 'RunID', 'RunAttempt', 'RequestAttempt', 'Error'];
  const csv = (values) => values.map((value) => '"' + String(value ?? '').replaceAll('"', '""') + '"').join(',') + '\n';
  fs.writeFileSync(base + '.csv', columns.join(',') + '\n');
  const summaryPath = base + '-summary.md';
  fs.writeFileSync(summaryPath, '# Media warming report\n\nRun in progress. Completed requests are in the CSV.\n');

  return {
    record(r) {
      rows.push(r);
      fs.appendFileSync(base + '.csv', csv([r.url, r.backend, r.cache, r.age, r.colo || 'unknown',
        new Date().toISOString(), r.classification, r.provenance, r.ttfbMs, r.ms, r.workerMs,
        r.bunnyMs, r.status, r.bytes, r.ok, r.type, pass, runner, run, runAttempt, r.attempt, r.error]));
    },
    finish(error) {
      const lines = ['# Media warming report', '', 'Runner ' + runner + ', pass ' + pass, ''];
      if (error) lines.push('Run error: ' + error.message, '');
      if (!rows.length) lines.push('No media requests recorded.', '');
      const colos = Map.groupBy(rows, (r) => r.colo || 'unknown');
      for (const [colo, group] of colos) {
        const successes = group.filter((r) => r.ok);
        const cacheCount = (status) => {
          const count = group.filter((r) => r.cache === status).length;
          return count + ' (' + (100 * count / group.length).toFixed(1) + '%)';
        };
        lines.push('## ' + colo + ' / pass ' + pass, '',
          '- Requests ' + group.length + ', successful ' + successes.length + ', failed ' + (group.length - successes.length),
          '- HIT ' + cacheCount('HIT') + ', MISS ' + cacheCount('MISS'));
        if (group.some((r) => r.cache !== 'HIT' && r.cache !== 'MISS')) {
          lines.push('- Other cache statuses ' + [...new Set(group.map((r) => r.cache))]
            .filter((status) => status !== 'HIT' && status !== 'MISS')
            .map((status) => status + ' ' + cacheCount(status)).join(', '));
        }
        const classifications = ['bunny', 'historical-bunny-403-r2', 'historical-bunny-miss-r2',
          'historical-bunny-network-r2', 'historical-bunny-5xx-r2', 'fresh-unexpected-fallback',
          'fallback-unknown-provenance', 'intentional-r2', 'unknown-backend'];
        for (const label of classifications) {
          lines.push('- ' + label + ' ' + group.filter((r) => r.classification === label).length);
        }
        lines.push('', 'Successful downloads, median/P90', '');
        for (const label of ['All', 'HIT', 'MISS']) {
          const subset = label === 'All' ? successes : successes.filter((r) => r.cache === label);
          lines.push('- ' + label + ' TTFB ' + stats(subset, 'ttfbMs') + ', total ' + stats(subset, 'ms'));
        }
        const fresh = successes.filter((r) => r.provenance === 'fresh');
        lines.push('- Fresh Worker ' + stats(fresh, 'workerMs') + ', Bunny ' + stats(fresh, 'bunnyMs'), '');
      }
      const fallbackUrls = new Set(rows.filter((r) => r.classification.includes('fallback') ||
        r.classification.startsWith('historical-'))
        .map((r) => '- ' + (r.colo || 'unknown') + ' ' + r.cache + ' ' + r.backend + ' ' + r.url));
      lines.push('## Unexpected fallback URLs', '', ...(fallbackUrls.size ? fallbackUrls : ['None observed.']), '');
      const summary = lines.join('\n');
      fs.writeFileSync(summaryPath, summary);
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
      console.log(summary);
      console.log('Reports: ' + base + '.csv and ' + summaryPath);
    },
  };
}
