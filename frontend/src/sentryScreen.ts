import { projectScreenEvent, type ScreenKey } from './sentryProjection';

const dsn = import.meta.env.VITE_SENTRY_DSN as string | undefined;
const release = import.meta.env.VITE_SENTRY_RELEASE as string | undefined;
const lastReported = new Map<ScreenKey, number>();
const WINDOW_MS = 30_000;
let capture: Promise<typeof import('@sentry/browser').captureException> | undefined;

export function reportDeferredScreen(screen: ScreenKey, error: Error) {
  if (!dsn || !release || !/^[\w.-]{1,100}$/.test(release)) return;

  const now = performance.now();
  const previous = lastReported.get(screen);
  if (previous !== undefined && now - previous < WINDOW_MS) return;
  lastReported.set(screen, now);

  capture ??= import('@sentry/browser').then(({ init, captureException }) => {
    init({
      dsn,
      release,
      defaultIntegrations: false,
      sendClientReports: false,
      beforeSend: event => projectScreenEvent(event, window.location.origin, release),
    });
    return captureException;
  });
  void capture.then(send => send(error, { tags: { screen } })).catch(() => {
    capture = undefined;
    lastReported.delete(screen);
  });
}
