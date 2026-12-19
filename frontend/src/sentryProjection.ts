export const screenKeys = ['dashboard', 'schedule', 'stats', 'account', 'extraction'] as const;
export type ScreenKey = typeof screenKeys[number];

type InputFrame = { filename?: string; lineno?: number; colno?: number };
type EventInput = {
  event_id?: string;
  timestamp?: number;
  tags?: Record<string, unknown>;
  exception?: { values?: { stacktrace?: { frames?: InputFrame[] } }[] };
};

export function projectScreenEvent(event: EventInput, origin: string, release: string) {
  const screen = screenKeys.find(key => event.tags?.screen === key);
  if (!screen) return null;
  const frames = (event.exception?.values?.at(-1)?.stacktrace?.frames ?? []).slice(-12).flatMap(frame => {
    if (!frame.filename) return [];
    try {
      const url = new URL(frame.filename, origin);
      if (url.origin !== origin || !/^\/assets\/[\w-]+\.js$/.test(url.pathname)) return [];
      return [{ filename: url.pathname, lineno: frame.lineno, colno: frame.colno, in_app: true }];
    } catch {
      return [];
    }
  });
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: 'javascript',
    level: 'error' as const,
    release,
    tags: { screen },
    fingerprint: ['snapflow-deferred-screen', screen],
    exception: {
      values: [{
        type: 'DeferredScreenError',
        value: 'Deferred screen failure',
        stacktrace: frames.length ? { frames } : undefined,
      }],
    },
  };
}
