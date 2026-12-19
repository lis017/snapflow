import assert from 'node:assert/strict';
import test from 'node:test';
import { projectScreenEvent } from '../src/sentryProjection.ts';

test('only the registered screen, release and sanitized first-party frames leave the application', () => {
  const marker = 'synthetic-private-canary';
  const origin = 'http://127.0.0.1:8000';
  const result = projectScreenEvent({
    event_id: '0'.repeat(32), timestamp: 1,
    user: { email: marker }, request: { url: origin + '/' + marker },
    breadcrumbs: [{ message: marker }], tags: { screen: 'schedule', [marker]: marker },
    exception: { values: [{ type: marker, value: marker, stacktrace: { frames: [
      { filename: origin + '/assets/SchedulePanel-demo.js?canary=' + marker, function: marker, lineno: 4, colno: 2 },
      { filename: 'https://example.invalid/assets/foreign.js', function: marker },
      { filename: origin + '/private/' + marker + '.js' },
    ] } }] },
  }, origin, 'fixture-release');
  assert.deepEqual(result.tags, { screen: 'schedule' });
  assert.deepEqual(result.fingerprint, ['snapflow-deferred-screen','schedule']);
  assert.deepEqual(result.exception.values[0].stacktrace.frames, [
    { filename: '/assets/SchedulePanel-demo.js', lineno: 4, colno: 2, in_app: true },
  ]);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.equal(projectScreenEvent({ tags: { screen: marker } }, origin, 'fixture-release'), null);
});
