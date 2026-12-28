import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { joinQueueLease } from './task-queue-lease.mjs';

joinQueueLease();
process.argv.splice(1, 1);
if (process.argv[1] === '--git') {
  const result = spawnSync('git', process.argv.slice(2), { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  await import(pathToFileURL(process.argv[1]).href);
}
