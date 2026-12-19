import { Component, Suspense, type PropsWithChildren } from 'react';
import { reportDeferredScreen } from './sentryScreen';
import type { ScreenKey } from './sentryProjection';

type ScreenProps = PropsWithChildren<{ screen: ScreenKey }>;

class ScreenLoadBoundary extends Component<ScreenProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    reportDeferredScreen(this.props.screen, error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="panel">
        <p role="alert" className="error">화면을 불러오지 못했습니다.</p>
        <button onClick={() => window.location.reload()}>페이지 새로고침</button>
      </section>
    );
  }
}

export function DeferredScreen({ children, screen }: ScreenProps) {
  return (
    <ScreenLoadBoundary screen={screen}>
      <Suspense fallback={<p role="status" className="panel">화면 불러오는 중…</p>}>{children}</Suspense>
    </ScreenLoadBoundary>
  );
}
