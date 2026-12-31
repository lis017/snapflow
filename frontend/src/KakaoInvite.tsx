import type { ReactNode } from 'react';

export function KakaoInvite({ children, loading, ready, enabled, optionsError, error, busy, onCancel }: {
  children: ReactNode;
  loading: boolean;
  ready: boolean;
  enabled: boolean;
  optionsError: ReactNode;
  error: string;
  busy: boolean;
  onCancel: () => void;
}) {
  return (
    <main className="auth-page">
      <section className="panel auth-panel">
        <span className="brand">체험단 일정</span>
        <h1>카카오 계정 연결</h1>
        <p className="muted">본인 카카오 계정을 연결하면 기존 일정을 그대로 볼 수 있어요.</p>
        {loading && <p role="status">로그인 설정 확인 중…</p>}
        {optionsError}
        {ready && (enabled ? <div className="kakao-controls">{children}</div>
          : <p className="error" role="alert">현재 카카오 로그인 연결을 사용할 수 없어요.</p>)}
        {error && <p role="alert" className="error">{error}</p>}
        <button className="text-button" type="button" disabled={busy} onClick={onCancel}>일반 로그인으로 돌아가기</button>
      </section>
    </main>
  );
}
