import { useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from './api';

export default function KakaoSignup({ nonce, onLogin, onCancel }: {
  nonce: string;
  onLogin: (email: string) => void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [registered, setRegistered] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email')).trim();
    const password = String(fields.get('password'));
    if (new TextEncoder().encode(password).length > 72) {
      setError('비밀번호는 UTF-8 기준 72바이트 이하로 입력해 주세요.');
      return;
    }
    if (password !== fields.get('confirm-password')) {
      setError('비밀번호 확인이 일치하지 않습니다.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { remember } = await api<{ remember: boolean }>('/auth/kakao/signup', {
        method: 'POST', body: JSON.stringify({ nonce, email, password }),
      });
      setRegistered(true);
      const login = new URLSearchParams({ email, password });
      if (remember) login.set('remember-device', 'true');
      await api('/auth/login', { method: 'POST', body: login });
      const user = await api<{ email: string }>('/auth/me');
      onLogin(user.email);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        setError('로그인 화면으로 돌아가 카카오 로그인을 다시 눌러 주세요. 이미 계정을 만들었다면 바로 로그인돼요.');
      } else if (cause instanceof ApiError && cause.status === 409) {
        setError('이미 사용 중인 이메일 또는 연결된 카카오 계정이에요. 다른 이메일을 쓰거나 로그인 화면으로 돌아가 주세요.');
      } else {
        setError(errorMessage(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <section className="panel auth-panel">
        <span className="brand">체험단 일정</span>
        <h1>카카오 첫 계정 설정</h1>
        <p className="muted">처음 한 번 이메일과 비밀번호를 정해 주세요. 다음부터 카카오로 바로 로그인할 수 있어요.</p>
        {registered ? (
          <p role="status">계정을 만들었어요. 로그인에 실패하면 로그인 화면으로 돌아가 다시 시도해 주세요.</p>
        ) : (
          <form onSubmit={submit}>
            <label>이메일<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
            <label>비밀번호<input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={72} required /></label>
            <p className="muted">12자 이상 입력해 주세요.</p>
            <label>비밀번호 확인<input name="confirm-password" type="password" autoComplete="new-password"
              minLength={12} maxLength={72} required /></label>
            <button className="primary" disabled={busy}>{busy ? '처리 중…' : '가입하고 시작하기'}</button>
          </form>
        )}
        {error && <p role="alert" className="error">{error}</p>}
        <button type="button" className="text-button" disabled={busy} onClick={onCancel}>로그인으로 돌아가기</button>
      </section>
    </main>
  );
}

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
