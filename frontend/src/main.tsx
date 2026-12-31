import { lazy, useCallback, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError, api, errorMessage } from './api';
import { DeferredScreen } from './DeferredScreen';
import './style.css';

const Dashboard = lazy(() => import('./Dashboard').then(({ Dashboard }) => ({ default: Dashboard })));

type LoginOptions = { registrationEnabled: boolean; kakaoEnabled: boolean };
type LoginOptionsResult = { state: 'loading' | 'failed' } | { state: 'ready'; options: LoginOptions };

function Login({ onLogin }: { onLogin: (email: string) => void }) {
  const [claimCode, setClaimCode] = useState(landingClaim);
  const [kakaoSignup, setKakaoSignup] = useState(landingKakaoSignup);
  const [loginOptions, setLoginOptions] = useState<LoginOptionsResult>({ state: 'loading' });
  const [optionsAttempt, setOptionsAttempt] = useState(0);
  const [rememberDevice, setRememberDevice] = useState(false);
  const [kakaoLink, setKakaoLink] = useState(landingKakao);
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => location.hash === '#kakao-error'
    ? '카카오 로그인 또는 연결을 완료하지 못했어요. 카카오 로그인을 다시 시도해 주세요. 연결 초대를 받았다면 해당 링크에서 다시 시작해 주세요.' : '');
  const claiming = claimCode !== null;
  const creating = claiming || register || kakaoSignup !== null;

  useEffect(() => {
    const request = new AbortController();
    api<LoginOptions | null>('/auth/options', { signal: request.signal })
      .then((options) => {
        if (request.signal.aborted) return;
        if (typeof options?.registrationEnabled !== 'boolean' || typeof options.kakaoEnabled !== 'boolean') {
          setLoginOptions({ state: 'failed' });
          return;
        }
        setLoginOptions({ state: 'ready', options });
      })
      .catch(() => {
        if (!request.signal.aborted) setLoginOptions({ state: 'failed' });
      });
    return () => request.abort();
  }, [optionsAttempt]);

  const kakaoEnabled = loginOptions.state === 'ready' && loginOptions.options.kakaoEnabled;
  const registrationEnabled = loginOptions.state === 'ready' && loginOptions.options.registrationEnabled;
  const optionsError = loginOptions.state === 'failed' && (
    <div>
      <p className="error" role="alert">로그인 설정을 불러오지 못했어요.</p>
      <button className="text-button" type="button" disabled={busy} onClick={() => {
        setLoginOptions({ state: 'loading' });
        setOptionsAttempt((attempt) => attempt + 1);
      }}>로그인 설정 다시 시도</button>
    </div>
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email')).trim();
    const password = String(fields.get('password'));
    let remember = rememberDevice;
    if (creating && new TextEncoder().encode(password).length > 72) {
      setError('비밀번호는 UTF-8 기준 72바이트 이하로 입력해 주세요.');
      return;
    }
    if ((claiming || kakaoSignup) && password !== fields.get('confirm-password')) {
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
      } else if (kakaoSignup) {
        const signup = await api<{ remember: boolean }>('/auth/kakao/signup', {
          method: 'POST', body: JSON.stringify({ nonce: kakaoSignup, email, password }),
        });
        remember = signup.remember;
        discardClaim();
        setKakaoSignup(null);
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
      } else if (kakaoSignup && cause instanceof ApiError && cause.status === 404) {
        setError('카카오 인증 시간이 지났어요. 로그인 화면으로 돌아가 다시 시작해 주세요.');
      } else if (kakaoSignup && cause instanceof ApiError && cause.status === 409) {
        setError('이미 사용 중인 이메일 또는 연결된 카카오 계정이에요. 다른 이메일을 쓰거나 로그인 화면으로 돌아가 주세요.');
      } else if (cause instanceof ApiError && cause.status === 401) {
        setError('이메일 또는 비밀번호를 확인해 주세요.');
      } else {
        setError(errorMessage(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  async function startKakao() {
    setBusy(true);
    setError('');
    try {
      await api('/auth/kakao/start', {
        method: 'POST', body: JSON.stringify({ remember: rememberDevice, linkCode: kakaoLink }),
      });
      discardClaim();
      location.assign('/oauth2/authorization/kakao');
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 404
        ? '연결 링크가 만료됐거나 카카오 로그인 설정을 사용할 수 없어요.' : errorMessage(cause));
      setBusy(false);
    }
  }

  const rememberOption = (
    <label className="remember-device">
      <input type="checkbox" name="remember-device" checked={rememberDevice}
        onChange={(event) => setRememberDevice(event.currentTarget.checked)} /> 이 기기에서 30일 로그인 유지
    </label>
  );

  if (kakaoLink) {
    return (
      <main className="auth-page">
        <section className="panel auth-panel">
          <span className="brand">체험단 일정</span>
          <h1>카카오 계정 연결</h1>
          <p className="muted">본인 카카오 계정을 연결하면 기존 일정을 그대로 볼 수 있어요.</p>
          {loginOptions.state === 'loading' && <p role="status">로그인 설정 확인 중…</p>}
          {optionsError}
          {loginOptions.state === 'ready' && (kakaoEnabled ? (
            <div className="kakao-controls">
              {rememberOption}
              <KakaoButton disabled={busy} onClick={startKakao} />
            </div>
          ) : <p className="error" role="alert">현재 카카오 로그인 연결을 사용할 수 없어요.</p>)}
          {error && <p role="alert" className="error">{error}</p>}
          <button className="text-button" type="button" disabled={busy} onClick={() => {
            discardClaim();
            setKakaoLink(null);
            setError('');
          }}>일반 로그인으로 돌아가기</button>
        </section>
      </main>
    );
  }

  return (
    <main className="auth-page">
      <section className="panel auth-panel">
        <span className="brand">체험단 일정</span>
        <h1>{claiming ? '내 계정 설정' : kakaoSignup ? '카카오 첫 계정 설정' : register ? '계정 만들기' : '로그인'}</h1>
        {claiming && <p className="muted">본인 이메일과 새 비밀번호를 정해 주세요. 기존 일정은 유지됩니다.</p>}
        {kakaoSignup && <p className="muted">처음 한 번 이메일과 비밀번호를 정해 주세요. 다음부터 카카오로 바로 로그인할 수 있어요.</p>}
        {!creating && (
          <div className="kakao-controls">
            {loginOptions.state === 'loading' && <p role="status">카카오 로그인 설정 확인 중…</p>}
            {optionsError}
            {loginOptions.state === 'ready' && (kakaoEnabled
              ? <KakaoButton disabled={busy} onClick={startKakao} />
              : <p className="muted" role="status">현재 카카오 로그인을 사용할 수 없어요.</p>)}
          </div>
        )}
        <form onSubmit={submit}>
          <label>이메일<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
          <label>
            비밀번호
            <input name="password" type="password" autoComplete={creating ? 'new-password' : 'current-password'}
              minLength={creating ? 12 : undefined} maxLength={72} required aria-describedby={creating ? 'password-hint' : undefined} />
          </label>
          {creating && <p className="muted" id="password-hint">12자 이상 입력해 주세요.</p>}
          {(claiming || kakaoSignup) && <label>비밀번호 확인<input name="confirm-password" type="password" autoComplete="new-password"
            minLength={12} maxLength={72} required /></label>}
          {!kakaoSignup && rememberOption}
          {error && <p role="alert" className="error">{error}</p>}
          <button className="primary" disabled={busy}>
            {busy ? '처리 중…' : claiming ? '내 계정으로 시작하기' : creating ? '가입하고 시작하기' : '로그인'}
          </button>
        </form>
        {kakaoSignup ? <button type="button" className="text-button" disabled={busy} onClick={() => {
          discardClaim();
          setKakaoSignup(null);
          setError('');
        }}>로그인으로 돌아가기</button> : claiming ? <button type="button" className="text-button" disabled={busy} onClick={() => {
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

function KakaoButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button className="kakao-login" type="button" disabled={disabled} onClick={onClick}>
      <img src="/icons/kakao-login-ko.svg" alt="카카오 로그인" width="224" height="46" />
    </button>
  );
}

function landingKakaoSignup() {
  return /^#kakao-signup=([a-f0-9-]{36})$/.exec(location.hash)?.[1] ?? null;
}

function landingKakao() {
  const code = new URLSearchParams(location.hash.slice(1)).get('kakao-link');
  return code && /^[A-Za-z0-9_-]{43}$/.test(code) ? code : null;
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
    if (landingClaim() || landingKakao() || landingKakaoSignup()) {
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
