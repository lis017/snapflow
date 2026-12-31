import { useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from './api';
import { EmailReminderSettings } from './EmailReminderSettings';

export function AccountSettings({ email, kakaoOnly, onSignedOut }: { email: string; kakaoOnly: boolean; onSignedOut: () => void }) {
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ action: 'password' | 'delete'; message: string } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>, action: 'password' | 'delete') {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const currentPassword = String(fields.get('currentPassword'));
    const newPassword = String(fields.get('newPassword') ?? '');
    if (action === 'password' && newPassword !== fields.get('confirmation')) {
      setFeedback({ action, message: '새 비밀번호 확인이 일치하지 않습니다.' });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      if (action === 'password') {
        await api('/auth/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
      } else {
        await api('/auth/me', { method: 'DELETE', body: JSON.stringify(kakaoOnly ? { confirmKakao: true } : { currentPassword }) });
      }
      onSignedOut();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setFeedback({
        action,
        message: cause instanceof ApiError && cause.status === 403
          ? (kakaoOnly ? '카카오로 다시 로그인한 다음 계정 삭제를 진행해 주세요.' : '현재 비밀번호를 확인해 주세요.') : errorMessage(cause),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="account-title">
      <h1 id="account-title">계정 관리</h1>
      <div className="panel account-settings">
        <h2>{kakaoOnly ? '로그인 방식' : '로그인 이메일'}</h2><p>{email}</p>
      </div>
      {!kakaoOnly && <>
      <EmailReminderSettings onSignedOut={onSignedOut} />
      <section className="panel account-settings" aria-labelledby="change-password-title">
        <h2 id="change-password-title">비밀번호 변경</h2>
        <p className="muted">변경하면 로그인 상태가 해제됩니다.</p>
        <form onSubmit={(event) => { void submit(event, 'password'); }}>
          <label>현재 비밀번호<input name="currentPassword" type="password" autoComplete="current-password" required maxLength={72} /></label>
          <label>새 비밀번호<input name="newPassword" type="password" autoComplete="new-password" required minLength={12} maxLength={72} /></label>
          <label>새 비밀번호 확인<input name="confirmation" type="password" autoComplete="new-password" required minLength={12} maxLength={72} /></label>
          {feedback?.action === 'password' && <p className="error" role="alert">{feedback.message}</p>}
          <button className="primary" disabled={busy}>비밀번호 변경</button>
        </form>
      </section>
      </>}
      <section className="panel account-settings" aria-labelledby="delete-account-title">
        <h2 id="delete-account-title">계정 삭제</h2>
        <p className="muted">계정, 체험단, 알림 기록이 삭제됩니다.</p>
        {!deleteOpen ? <button type="button" className="danger" disabled={busy}
          onClick={() => setDeleteOpen(true)}>계정 삭제 진행</button> :
          <form onSubmit={(event) => { void submit(event, 'delete'); }}>
            {kakaoOnly ? <p>최근 카카오 로그인으로 본인 확인을 한 경우에 삭제할 수 있어요.</p>
              : <label>삭제 확인 비밀번호<input name="currentPassword" type="password" autoComplete="current-password" required maxLength={72} /></label>}
            {feedback?.action === 'delete' && <p className="error" role="alert">{feedback.message}</p>}
            <div className="actions">
              <button className="danger" disabled={busy}>계정 영구 삭제</button>
              <button type="button" disabled={busy} onClick={() => { setFeedback(null); setDeleteOpen(false); }}>취소</button>
            </div>
          </form>}
      </section>
    </section>
  );
}
