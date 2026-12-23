import { partitionKey } from './kafka.mjs';
import { handoff } from './rabbit.mjs';
import { diagnose } from './ax.mjs';
import { rolloutRequired } from './helm.mjs';

const checks = {
  kafka() {
    const events = Array.from({ length: 240 }, (_, i) => ({
      type: i < 192 ? 'visit' : 'review',
      reservationId: 'r' + (i % 12),
    }));
    const keys = events.map(partitionKey);
    const counts = new Map();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    const maxPerKey = Math.max(...counts.values());
    return {
      metrics: { maxPerKey, uniqueKeys: counts.size, events: events.length },
      cases: {
        spread: maxPerKey <= 20 && counts.size === 12,
        sameReservation: events.every((_, i) => keys[i] === keys[i % 12]),
        keepTypeForLegacy: partitionKey({ type: 'review' }) === 'review',
        blankIdFallback: partitionKey({ type: 'visit', reservationId: '  ' }) === 'visit',
      },
    };
  },
  async rabbit() {
    async function run(outcome) {
      const actions = [];
      try {
        const result = await handoff({
          message: { id: 'demo' },
          publish: async () => {
            actions.push('publish');
            if (outcome === 'exception') throw new Error('test timeout');
            return { confirmed: outcome !== 'nack', returned: outcome === 'returned' };
          },
          ack: async () => { actions.push('ack'); },
          requeue: async () => { actions.push('requeue'); },
        });
        return result + ':' + actions.join(',');
      } catch {
        return 'thrown:' + actions.join(',');
      }
    }
    const cases = {
      ackAfterConfirm: await run('confirmed') === 'acked:publish,ack',
      nackRequeue: await run('nack') === 'requeued:publish,requeue',
      returnedRequeue: await run('returned') === 'requeued:publish,requeue',
      exceptionRequeue: await run('exception') === 'requeued:publish,requeue',
    };
    return { metrics: { safelyHandledFailures: Object.values(cases).slice(1).filter(Boolean).length }, cases };
  },
  ax() {
    function run(candidate, backlog, providerRetry) {
      return diagnose({ candidate, observations: { backlog, providerRetry } });
    }
    const cases = {
      supported: run('backlog', 10, 0).cause === 'backlog' && run('provider', 0, 10).cause === 'provider',
      unsupported: run('backlog', 0, 10).cause === 'unconfirmed',
      conflicting: run('backlog', 10, 10).cause === 'unconfirmed' &&
        run('backlog', 10, 10).nextCheck === 'relay',
      missing: run('provider', undefined, 10).cause === 'unconfirmed' &&
        run('provider', undefined, 10).nextCheck === 'metrics',
      outOfAllowlist: run('arbitrary', 0, 0).cause === 'unconfirmed',
    };
    return { metrics: { guardedCases: Object.values(cases).slice(1).filter(Boolean).length }, cases };
  },
  helm() {
    const stable = { image: 'v1', config: { cookie: 'A', port: 8080 }, secretRef: 's1' };
    const cases = {
      changedConfig: rolloutRequired(stable, { ...stable, config: { ...stable.config, cookie: 'B' } }) === true,
      sameConfigReordered: rolloutRequired(stable, { ...stable, config: { port: 8080, cookie: 'A' } }) === false,
      changedSecretRef: rolloutRequired(stable, { ...stable, secretRef: 's2' }) === true,
      changedImage: rolloutRequired(stable, { ...stable, image: 'v2' }) === true,
      removedConfig: rolloutRequired(stable, { ...stable, config: { cookie: 'A' } }) === true,
    };
    return { metrics: { detectedChanges: Object.entries(cases).filter(([name, pass]) => name !== 'sameConfigReordered' && pass).length }, cases };
  },
};

const requested = process.argv[2];
if (requested && !Object.hasOwn(checks, requested)) throw new Error('Unknown fixture');
let failed = false;
for (const key of requested ? [requested] : Object.keys(checks)) {
  const { metrics, cases } = await checks[key]();
  const pass = Object.values(cases).filter(Boolean).length;
  const total = Object.keys(cases).length;
  failed ||= pass !== total;
  console.log('FIXTURE ' + JSON.stringify({ key, metrics, cases, pass, total }));
}
process.exitCode = Number(failed);
