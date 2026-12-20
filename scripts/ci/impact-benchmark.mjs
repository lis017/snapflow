import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const suites = {
  incident: ['scripts/ops-incident/exercise.mjs', 'guarded'],
  elastic: ['scripts/benchmarks/es-replay/compare.mjs', 'bulk'],
};

const [mode, output] = process.argv.slice(2);
if (!['baseline', 'guided'].includes(mode) || !output) {
  throw new Error('Usage: node scripts/ci/impact-benchmark.mjs baseline|guided OUTPUT.jsonl');
}

const started = performance.now();
const selection = mode === 'baseline'
  ? Object.keys(suites)
  : (await import('./verification-impact.mjs')).select(['scripts/ops-incident/exercise.mjs']).suites;
const results = selection.map(suite => {
  const began = performance.now();
  const child = suite === 'incident'
    ? spawnSync('docker', ['run', '--rm', '--network', 'none', '--mount',
        'type=bind,source=' + process.cwd() + ',target=/fixture,readonly', '-w', '/fixture',
        'node:24', 'node', ...suites[suite]], { stdio: 'inherit' })
    : spawnSync(process.execPath, suites[suite], { stdio: 'inherit' });
  if (child.error || child.status !== 0) {
    throw new Error(suite + ' failed', { cause: child.error });
  }
  return { suite, ms: Math.round(performance.now() - began), status: child.status };
});
const record = { mode, change: 'incident-only', runtime: process.version, suites: results,
  wallMs: Math.round(performance.now() - started) };
appendFileSync(output, JSON.stringify(record) + '\n');
console.log(JSON.stringify(record));
