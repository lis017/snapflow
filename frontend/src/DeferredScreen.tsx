import { Component, Suspense, type PropsWithChildren } from 'react';

class ScreenLoadBoundary extends Component<PropsWithChildren, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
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

export function DeferredScreen({ children }: PropsWithChildren) {
  return (
    <ScreenLoadBoundary>
      <Suspense fallback={<p role="status" className="panel">화면 불러오는 중…</p>}>{children}</Suspense>
    </ScreenLoadBoundary>
  );
}
