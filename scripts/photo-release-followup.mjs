import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [log] = process.argv.slice(2);
if (!log) throw new Error('Pass a completed photo candidate comparison log');

const decisions = readFileSync(log, 'utf8').split(/\r?\n/u).filter(line =>
  /^NEXT (confirmation-required(?:-after-cost-limit)?|stop-for-incomplete-baseline|selected-for-independent-validation \S+)$/u.test(line));
if (decisions.length !== 1) throw new Error('The comparison must contain one final decision');
if (!decisions[0].startsWith('NEXT confirmation-required')) {
  console.log(decisions[0]);
  process.exit(0);
}

console.log(decisions[0]);
const frontend = fileURLToPath(new URL('../frontend/', import.meta.url));
const tempRoot = realpathSync(tmpdir());
const buildDir = mkdtempSync(join(tempRoot, 'snapflow-confirmed-'));
if (dirname(buildDir) !== tempRoot) throw new Error('Unexpected temporary build path');
const env = { ...process.env, VITE_CONFIRMED_BLOG_PREVIEW: 'true', CONFIRMED_BLOG_BUILD_DIR: buildDir };
try {
  const build = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', buildDir], { cwd: frontend, env, stdio: 'inherit' });
  if (build.error) throw build.error;
  if (build.status !== 0) throw new Error('Confirmed memo preview build failed');

  const smoke = spawnSync(process.execPath, ['scripts/confirmed-blog-preview-smoke.mjs'], { cwd: frontend, env, stdio: 'inherit' });
  if (smoke.error) throw smoke.error;
  if (smoke.status !== 0) throw new Error('Confirmed memo preview verification failed');
  console.log('FOLLOWUP confirmed-memo-preview-verified; no production configuration or billing changes');
} finally {
  rmSync(buildDir, { recursive: true, force: true });
}
