import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function acquireQueueLease(queue) {
  // Keep the same filename so an older runner cannot enter an upgraded queue.
  const owner = new DatabaseSync(join(queue, 'run.lock'));
  const activityPath = join(queue, 'queue-activity.sqlite');
  const epoch = randomUUID();
  try {
    owner.exec('BEGIN EXCLUSIVE');
    const activity = new DatabaseSync(activityPath);
    try {
      // In rollback-journal mode an active child holds a read lock. Acquire
      // exclusive access before changing the epoch so a late child cannot join.
      activity.exec('BEGIN EXCLUSIVE');
      activity.exec('CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), epoch TEXT NOT NULL)');
      activity.prepare('INSERT OR REPLACE INTO lease (id, epoch) VALUES (1, ?)').run(epoch);
      activity.exec('COMMIT');
    } finally {
      activity.close();
    }
  } catch (error) {
    owner.close();
    if (error.errcode === 5) {
      throw new Error('Queue is busy: a supervisor or a child from its previous run is still active', { cause: error });
    }
    if (error.errcode === 26) {
      throw new Error('Legacy or unreadable run.lock: confirm the old supervisor and its children have exited before moving it aside', { cause: error });
    }
    throw error;
  }
  return {
    env: { SNAPFLOW_QUEUE_ACTIVITY: activityPath, SNAPFLOW_QUEUE_EPOCH: epoch },
    release: () => owner.close(),
  };
}

export function joinQueueLease(env = process.env) {
  const { SNAPFLOW_QUEUE_ACTIVITY: path, SNAPFLOW_QUEUE_EPOCH: epoch } = env;
  if (!path && !epoch) return;
  if (!path || !epoch) throw new Error('Queue child lease is incomplete');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    if (db.prepare('SELECT epoch FROM lease WHERE id = 1').get()?.epoch !== epoch) {
      throw new Error('Queue child was launched by a previous run');
    }
  } catch (error) {
    db.close();
    throw error;
  }
  process.once('exit', () => db.close());
}
