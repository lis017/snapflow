import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const rates = (process.env.LAB_RATES || '40,120,240,480,40').split(',').map(Number);

export function summarize(metrics) {
  return rates.map((offeredRps, phase) => {
    const count = (name) => metrics[name]?.count ?? 0;
    const endpoints = Object.fromEntries(['page', 'stats'].map((endpoint) => {
      const labels = 'phase:phase' + phase + ',operation:' + endpoint;
      const valid = count('valid{' + labels + '}');
      const invalid = count('invalid{' + labels + '}');
      const statuses = Object.fromEntries([0, 200, 401, 403, 500, 503].map(code => [
        code, count('responses{' + labels + ',code:' + code + '}'),
      ]));
      const timing = metrics['valid_ms{' + labels + '}'];
      assert.ok(statuses[200] >= valid, 'valid responses must have HTTP 200');
      return [endpoint, {
        valid, invalid, invalid200: statuses[200] - valid, timeoutOrTransport: statuses[0],
        unauthorized: statuses[401] + statuses[403], serverError: statuses[500], overloaded: statuses[503],
        other: valid + invalid - Object.values(statuses).reduce((sum, value) => sum + value, 0),
        p95Ms: valid === 0 ? null : timing['p(95)'],
        p99Ms: valid === 0 ? null : timing['p(99)'],
      }];
    }));
    const dropped = count('dropped_iterations{scenario:phase' + phase + '}');
    return { phase, offeredRps, dropped, ...endpoints };
  });
}

function verify(sample) {
  for (const [endpoint, metrics] of [['page', sample.page], ['stats', sample.stats]]) {
    const label = 'phase ' + sample.phase + ' ' + endpoint;
    assert.equal(metrics.invalid200, 0, label + ' incorrect payloads');
    assert.equal(metrics.unauthorized + metrics.serverError + metrics.timeoutOrTransport + metrics.other,
      0, label + ' unexpected failures');
    if (sample.offeredRps <= 120 || endpoint === 'page') {
      const budget = sample.offeredRps <= 120 ? 250 : 500;
      assert.ok(metrics.valid / (metrics.valid + metrics.invalid + sample.dropped) >= 0.99,
        label + ' fewer than 99% valid responses');
      assert.ok(metrics.p95Ms !== null && metrics.p95Ms <= budget, label + ' p95 exceeds budget');
    }
  }
}

const args = process.argv.slice(2);
const check = args[0] === '--check';
for (const input of check ? args.slice(1) : args) {
  const samples = summarize(JSON.parse(readFileSync(input, 'utf8')));
  for (const sample of samples) {
    console.log(JSON.stringify({ trial: input.split(/[\\/]/).at(-1), ...sample }));
  }
  if (check) samples.forEach(verify);
}
