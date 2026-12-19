import { lazy, useCallback, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError, api, errorMessage } from './api';
import { DeferredScreen } from './DeferredScreen';
import './style.css';

const Dashboard = lazy(() => import('./Dashboard').then(({ Dashboard }) => ({ default: Dashboard })));

function Login({ onLogin }: { onLogin: (email: string) => void }) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email')).trim();
    const password = String(fields.get('password'));

    if (register && new TextEncoder().encode(password).length > 72) {
      setError('비밀번호는 UTF-8 기준 72바이트 이하로 입력해 주세요.');
      return;
    }

    setBusy(true);
    setError('');
    try {
      if (register) {
        await api('/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) });
      }
      try {
        await api('/auth/login', { method: 'POST', body: new URLSearchParams({ email, password }) });
      } catch (loginError) {
        if (loginError instanceof ApiError && loginError.status === 401) {
          setError('이메일 또는 비밀번호를 확인해 주세요.');
          return;
        }
        throw loginError;
      }
      const session = await api<{ email: string }>('/auth/me');
      onLogin(session.email);
    } catch (submitError) {
      setError(errorMessage(submitError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <section className="panel auth-panel">
        <span className="brand">체험단 일정</span>
        <h1>{register ? '계정 만들기' : '로그인'}</h1>
        <form onSubmit={submit}>
          <label>이메일<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
          <label>
            비밀번호
            <input name="password" type="password" autoComplete={register ? 'new-password' : 'current-password'}
              minLength={register ? 12 : undefined} maxLength={72} required aria-describedby={register ? 'password-hint' : undefined} />
          </label>
          {register && <p className="muted" id="password-hint">12자 이상 입력해 주세요.</p>}
          {error && <p role="alert" className="error">{error}</p>}
          <button className="primary" disabled={busy}>{busy ? '처리 중…' : register ? '가입하고 시작하기' : '로그인'}</button>
        </form>
        <button type="button" className="text-button" disabled={busy} onClick={() => {
          setError('');
          setRegister(!register);
        }}>{register ? '이미 계정이 있어요' : '새 계정 만들기'}</button>
      </section>
    </main>
  );
}

function App() {
  const [email, setEmail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const onSignedOut = useCallback(() => setEmail(null), []);

  useEffect(() => {
    const request = new AbortController();
    api<{ email: string }>('/auth/me', { signal: request.signal })
      .then((user) => { if (!request.signal.aborted) setEmail(user.email); })
      .catch((cause: unknown) => {
        if (!request.signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
          setError(errorMessage(cause));
        }
      })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [attempt]);

  if (loading || error) {
    return (
      <main className="auth-page">
        <section className="panel auth-panel">
          <h1>체험단 일정</h1>
          {loading ? <p role="status">로그인 상태 확인 중…</p> : <>
            <p role="alert" className="error">{error}</p>
            <button onClick={() => {
              setError('');
              setLoading(true);
              setAttempt(attempt + 1);
            }}>다시 시도</button>
          </>}
        </section>
      </main>
    );
  }
  if (!email) return <Login onLogin={setEmail} />;
  return <DeferredScreen screen="dashboard"><Dashboard email={email} onSignedOut={onSignedOut} /></DeferredScreen>;
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing application root');
}

createRoot(container).render(<App />);

if (import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      console.warn('PWA worker registration failed', error);
    });
  });
}
