import { lazy, useCallback, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError, api, errorMessage } from './api';
import { DeferredScreen } from './DeferredScreen';
import './style.css';

const Dashboard = lazy(() => import('./Dashboard').then(({ Dashboard }) => ({ default: Dashboard })));

function Login({ onLogin }: { onLogin: (email: string) => void }) {
  const [claimCode, setClaimCode] = useState(landingClaim);
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const claiming = claimCode !== null;
  const creating = claiming || register;

  useEffect(() => {
    const request = new AbortController();
    api<{ registrationEnabled: boolean }>('/auth/options', { signal: request.signal })
      .then((options) => setRegistrationEnabled(options.registrationEnabled))
      .catch(() => {});
    return () => request.abort();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email')).trim();
    const password = String(fields.get('password'));
    const remember = fields.has('remember-device');
    if (creating && new TextEncoder().encode(password).length > 72) {
      setError('비밀번호는 UTF-8 기준 72바이트 이하로 입력해 주세요.');
      return;
    }
    if (claiming && password !== fields.get('confirm-password')) {
      setError('비밀번호 확인이 일치하지 않습니다.');
      return;
    }

    setBusy(true);
    setError('');
    try {
      if (claiming) {
        await api('/auth/claim', { method: 'POST', body: JSON.stringify({ code: claimCode, email, password }) });
        discardClaim();
        setClaimCode(null);
      } else if (register) {
        await api('/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) });
      }
      const login = new URLSearchParams({ email, password });
      if (remember) login.set('remember-device', 'true');
      await api('/auth/login', { method: 'POST', body: login });
      const session = await api<{ email: string }>('/auth/me');
      onLogin(session.email);
    } catch (cause) {
      if (claiming && cause instanceof ApiError && cause.status === 404) {
        setError('이미 사용했거나 만료된 초대 링크입니다. 계정을 설정했다면 로그인해 주세요.');
      } else if (cause instanceof ApiError && cause.status === 401) {
        setError('이메일 또는 비밀번호를 확인해 주세요.');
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
        <h1>{claiming ? '내 계정 설정' : register ? '계정 만들기' : '로그인'}</h1>
        {claiming && <p className="muted">본인 이메일과 새 비밀번호를 정해 주세요. 기존 일정은 유지됩니다.</p>}
        <form onSubmit={submit}>
          <label>이메일<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
          <label>
            비밀번호
            <input name="password" type="password" autoComplete={creating ? 'new-password' : 'current-password'}
              minLength={creating ? 12 : undefined} maxLength={72} required aria-describedby={creating ? 'password-hint' : undefined} />
          </label>
          {creating && <p className="muted" id="password-hint">12자 이상 입력해 주세요.</p>}
          {claiming && <label>비밀번호 확인<input name="confirm-password" type="password" autoComplete="new-password"
            minLength={12} maxLength={72} required /></label>}
          <label className="remember-device"><input type="checkbox" name="remember-device" /> 이 기기에서 30일 로그인 유지</label>
          {error && <p role="alert" className="error">{error}</p>}
          <button className="primary" disabled={busy}>
            {busy ? '처리 중…' : claiming ? '내 계정으로 시작하기' : register ? '가입하고 시작하기' : '로그인'}
          </button>
        </form>
        {claiming ? <button type="button" className="text-button" disabled={busy} onClick={() => {
          discardClaim();
          setClaimCode(null);
          setError('');
        }}>이미 설정했어요. 로그인</button> : registrationEnabled && (
          <button type="button" className="text-button" disabled={busy} onClick={() => {
            setError('');
            setRegister(!register);
          }}>{register ? '이미 계정이 있어요' : '새 계정 만들기'}</button>
        )}
      </section>
    </main>
  );
}

function landingClaim() {
  const code = new URLSearchParams(location.hash.slice(1)).get('claim');
  return code && /^[A-Za-z0-9_-]{43}$/.test(code) ? code : null;
}

function discardClaim() {
  history.replaceState(history.state, '', location.pathname + location.search);
}

function App() {
  const [email, setEmail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const onSignedOut = useCallback(() => setEmail(null), []);

  useEffect(() => {
    const request = new AbortController();
    if (landingClaim()) {
      setLoading(false);
      return;
    }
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
