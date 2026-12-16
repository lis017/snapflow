import { useEffect, useState } from 'react';
import { ApiError, api, errorMessage } from './api';

type Preference = { enabled: boolean };
const endpoint = '/campaigns/email-reminders';

export function EmailReminderSettings({ onSignedOut }: { onSignedOut: () => void }) {
  const [preference, setPreference] = useState<Preference | null>(null);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const request = new AbortController();
    api<Preference>(endpoint, { signal: request.signal })
      .then((value) => { if (!request.signal.aborted) setPreference(value); })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setError(errorMessage(cause));
      });
    return () => request.abort();
  }, [attempt, onSignedOut]);

  async function save(enabled: boolean) {
    const previous = preference;
    setPreference({ enabled });
    setSaving(true);
    setNotice('');
    setError('');
    try {
      setPreference(await api<Preference>(endpoint, { method: 'PUT', body: JSON.stringify({ enabled }) }));
      setNotice(enabled ? '이메일 알림을 켰습니다.' : '이메일 알림을 껐습니다.');
    } catch (cause) {
      setPreference(previous);
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel reminder-settings" aria-labelledby="email-reminder-title">
      <h2 id="email-reminder-title">이메일 알림</h2>
      {preference ? (
        <label className="notification-checkbox">
          <input type="checkbox" checked={preference.enabled} disabled={saving}
            onChange={(event) => { void save(event.currentTarget.checked); }} />
          계정 이메일로 일정 알림 받기
        </label>
      ) : !error && <p role="status">알림 설정 확인 중…</p>}
      <p className="muted">방문·리뷰는 하루 전, 재지원은 당일 오전 9시(한국 시간)에 발송합니다. 파일럿에서 허용한 주소로 받을 수 있습니다.</p>
      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {error && !preference && <button onClick={() => { setError(''); setAttempt(attempt + 1); }}>다시 시도</button>}
    </section>
  );
}
