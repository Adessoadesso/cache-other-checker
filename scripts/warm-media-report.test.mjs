import assert from 'node:assert/strict';
import test from 'node:test';
import { describeBackend, formatLine } from './warm-media-report.mjs';

test('classifies the production backend values independently of timing', () => {
  for (const reason of ['403', 'miss', 'network', '5xx']) {
    const backend = 'bunny-' + reason + '-r2';
    assert.deepEqual(describeBackend(backend, 'HIT'), {
      classification: 'historical-' + backend, provenance: 'historical',
    });
    assert.equal(describeBackend(backend, 'MISS').classification, 'fresh-unexpected-fallback');
    assert.equal(describeBackend(backend, 'NONE').classification, 'fallback-unknown-provenance');
  }
  assert.equal(describeBackend('r2', 'MISS').classification, 'intentional-r2');
  assert.equal(describeBackend('r2', 'HIT').classification, 'intentional-r2');
  assert.equal(describeBackend('bunny', 'HIT').classification, 'bunny');
  assert.equal(describeBackend(undefined, 'HIT').classification, 'unknown-backend');
  assert.equal(describeBackend('r2-other', 'HIT').classification, 'unknown-backend');
});

test('labels retained Worker and Bunny timings while measuring client times normally', () => {
  const row = { url: 'https://panoramicireland.com/images/example.jpg', colo: 'SEA',
    status: 200, bytes: 64000, ttfbMs: 17, ms: 24, workerMs: 380, bunnyMs: 27, age: 8200, ok: true };
  for (const cache of ['HIT', 'STALE', 'REVALIDATED', 'UPDATING']) {
    const line = formatLine(0, 3, { ...row, cache, backend: 'bunny', ...describeBackend('bunny', cache) });
    assert.match(line, /ttfb=17ms total=24ms backend=bunny worker\(hist\)=380ms bunny\(hist\)=27ms/);
    assert.doesNotMatch(line, /WARN/);
  }
  const miss = formatLine(1, 3, { ...row, cache: 'MISS', backend: 'bunny', workerMs: 27,
    ...describeBackend('bunny', 'MISS') });
  assert.match(miss, /worker=27ms bunny=27ms/);
  const backend = 'bunny-403-r2';
  const fallback = formatLine(2, 3, { ...row, cache: 'HIT', backend, ...describeBackend(backend, 'HIT') });
  assert.match(fallback, /WARN historical-bunny-403-r2/);
});
