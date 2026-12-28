import http from 'k6/http';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
const good = new Counter('valid');
const bad = new Counter('invalid');
const counts = new Counter('responses');
const latency = new Trend('valid_ms', true);
const duration = Number(__ENV.LAB_DURATION || 15);
const rates = (__ENV.LAB_RATES || '40,120,240,480,40').split(',').map(Number);
const origin = 'http://app:8080';

if (!Number.isInteger(duration) || duration < 1 || rates.some(rate => !Number.isInteger(rate) || rate < 1)) {
  throw new Error('LAB_DURATION and LAB_RATES must contain positive integers');
}

export const options = {
  scenarios: Object.fromEntries(rates.map((rate, i) => ['phase' + i, {
    executor: 'constant-arrival-rate', rate, timeUnit: '1s',
    duration: duration + 's', startTime: (i * (duration + 3)) + 's',
    gracefulStop: '3s', preAllocatedVUs: Math.min(rate, 160), maxVUs: 300,
  }])),
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  return [1, 2, 3, 4].map(i => {
    const jar = new http.CookieJar();
    const csrf = http.get(origin + '/api/auth/csrf', { jar }).json();
    const login = http.post(origin + '/api/auth/login', {
      email: 'capacity-' + i + '@example.test', password: 'isolated-capacity-fixture', [csrf.parameterName]: csrf.token,
    }, { jar });
    if (login.status !== 204) throw new Error('login status ' + login.status);
    return login.cookies.JSESSIONID[0].value;
  });
}

export default function (sessions) {
  const n = exec.scenario.iterationInTest;
  const owner = Math.floor(n / 4) % sessions.length;
  const operation = n % 4 === 0 ? 'stats' : 'page';
  const phase = exec.scenario.name;
  const route = operation === 'stats' ? '/api/campaigns/statistics?month=2027-01' : '/api/campaigns/page?limit=50';
  const response = http.get(origin + route, {cookies: {JSESSIONID: sessions[owner]}, timeout: '2500ms', tags: {phase, operation}});
  let valid = false;
  if (response.status === 200) {
    try {
      const result = response.json();
      valid = operation === 'stats' ? result.month === '2027-01' && result.monthlyRegistered === 100000
        && result.unknownRegistration === 25000 && Object.values(result.statusCounts).every(v => v === 37500)
        && Object.keys(result.statusCounts).length === 4
        : result.items.length === 50 && result.nextBefore === result.items[49].id
        && result.items.every((row, i) => row.name === 'fixture-' + (owner + 1) + '-' + (149999 - i));
    } catch (_) { valid = false; }
  }
  const tags = { phase, operation };
  counts.add(1, {phase, operation, code: String(response.status)});
  good.add(valid ? 1 : 0, tags);
  bad.add(valid ? 0 : 1, tags);
  if (valid) latency.add(response.timings.duration, tags);
}

// k6 only exports the submetrics named in thresholds. Acceptance is evaluated from the summary.
const thresholdKeys = Object.fromEntries(rates.flatMap((_, i) => ['stats','page'].flatMap(operation => {
  const tags = '{phase:phase' + i + ',operation:' + operation + '}';
  const outcomes = ['0','200','401','403','500','503'].map(code => [
    'responses{phase:phase' + i + ',operation:' + operation + ',code:' + code + '}', ['count>=0'],
  ]);
  return [
    ['valid' + tags, ['count>=0']], ['invalid' + tags, ['count>=0']], ['valid_ms' + tags, ['max>=0']],
  ].concat(outcomes);
})));
options.thresholds = Object.assign(thresholdKeys, Object.fromEntries(rates.map((_, i) => [
  'dropped_iterations{scenario:phase' + i + '}', ['count>=0'],
])));

export function handleSummary(data) {
  const metrics = Object.entries(data.metrics)
    .filter(([key]) => /valid|dropped|responses/.test(key))
    .map(([key, metric]) => [key, metric.values]);
  return { stdout: JSON.stringify(Object.fromEntries(metrics)) + '\n' };
}
