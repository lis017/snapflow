import { useCallback, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage, eventLabels } from './api';

type Kind = keyof typeof eventLabels;
type Check = 'PROVIDER_LOG' | 'SCHEDULER_HEALTH' | 'SCHEDULE_CHANGE';
type Diagnosis = {
  verdict: 'OBSERVED' | 'UNCONFIRMED';
  message: string;
  evidence: { attempts: number | null; nextAttemptAt: string | null };
  nextChecks: Check[];
};

const checks: Record<Check, string> = {
  PROVIDER_LOG: '메일 공급자 발송 기록',
  SCHEDULER_HEALTH: '예약 처리 상태',
  SCHEDULE_CHANGE: '최근 일정·설정 변경 내역',
};
const koreanTime = new Intl.DateTimeFormat('ko-KR', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul',
});

export function ReminderInquiry({ campaignId, active, onSignedOut }: {
  campaignId: number; active: boolean; onSignedOut: () => void;
}) {
  const [kind, setKind] = useState<Kind>('VISIT');
  const [result, setResult] = useState<Diagnosis>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef<AbortController | null>(null);

  const clear = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setBusy(false);
    setResult(undefined);
    setError('');
  }, []);

  useLayoutEffect(() => {
    if (!active) clear();
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, [active, clear]);

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!active || current.current) return;
    const request = new AbortController();
    current.current = request;
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      const diagnosis = await api<Diagnosis>(`/campaigns/${campaignId}/reminder-diagnosis/${kind}`, { signal: request.signal });
      if (!request.signal.aborted) setResult(diagnosis);
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError(errorMessage(cause));
    } finally {
      if (current.current === request) {
        current.current = null;
        setBusy(false);
      }
    }
  }

  return <details onToggle={(event) => { if (!event.currentTarget.open) clear(); }}>
    <summary>알림이 왜 안 왔나요?</summary>
    <form onSubmit={ask} className="actions">
      <label>알림 종류{' '}
        <select value={kind} onChange={(event) => {
          clear();
          setKind(event.target.value as Kind);
        }}>
          {Object.entries(eventLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <button disabled={busy}>{busy ? '확인 중…' : '원인 확인'}</button>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    {result && <div role="status">
      <p>{result.message}</p>
      {result.evidence.nextAttemptAt && <p>다음 예정 시각 · {koreanTime.format(new Date(result.evidence.nextAttemptAt))} KST</p>}
      {result.evidence.attempts !== null && <p>발송 시도 · {result.evidence.attempts}회</p>}
      {result.verdict === 'UNCONFIRMED' && <p>추가 확인 · {result.nextChecks.map((check) => checks[check]).join(', ')}</p>}
    </div>}
  </details>;
}
