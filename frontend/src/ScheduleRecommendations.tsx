import { useEffect, useState } from 'react';
import { ApiError, api, eventLabels } from './api';

type Theme = keyof typeof eventLabels;
type Item = { campaignId: number; name: string; theme: Theme; date: string; daysRemaining: number };
type Response = {
  asOf: string;
  through: string;
  refreshAfterMs: number;
  items: Item[];
  status?: 'complete' | 'partial' | 'unavailable';
  title?: string;
  description?: string;
};
const themes = ['ALL', 'REVIEW', 'VISIT', 'REAPPLY'] as const;
const dayMs = 24 * 60 * 60 * 1000;

export function ScheduleRecommendations({ onSignedOut }: { onSignedOut: () => void }) {
  const [theme, setTheme] = useState<(typeof themes)[number]>('ALL');
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Response | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry = Number.POSITIVE_INFINITY;
    let wallExpiry = Number.POSITIVE_INFINITY;
    function refresh() {
      if (request.signal.aborted) return;
      request.abort();
      setFailed(false);
      setRetry(value => value + 1);
    }
    function resume() {
      if (!document.hidden && (performance.now() >= expiry || Date.now() >= wallExpiry)) {
        refresh();
      }
    }
    function checkExpiry() {
      if (request.signal.aborted) return;
      const remaining = Math.min(expiry - performance.now(), wallExpiry - Date.now());
      if (remaining <= 0) {
        refresh();
      } else {
        // Bound the wait after wake when the timer clock pauses during sleep.
        timer = setTimeout(checkExpiry, Math.min(remaining, 1_000));
      }
    }
    const requestedAt = performance.now();
    const wallRequestedAt = Date.now();
    api<Response>('/campaigns/recommendations?theme=' + theme, { signal: request.signal })
      .then((value) => {
        if (request.signal.aborted) return;
        const ttl = Number.isFinite(value.refreshAfterMs) ? value.refreshAfterMs : 60_000;
        const lifetime = Math.max(0, Math.min(dayMs, ttl));
        expiry = requestedAt + lifetime;
        wallExpiry = wallRequestedAt + lifetime;
        const remaining = Math.min(expiry - performance.now(), wallExpiry - Date.now());
        if (remaining <= 0) {
          // Keep retries paced when the server repeatedly returns expired responses.
          timer = setTimeout(refresh, 250);
          return;
        }
        setResult(value);
        timer = setTimeout(checkExpiry, Math.min(remaining, 1_000));
      })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        setResult(null);
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setFailed(true);
      });
    document.addEventListener('visibilitychange', resume);
    document.addEventListener('resume', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      request.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      document.removeEventListener('resume', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [theme, retry, onSignedOut]);

  function select(next: (typeof themes)[number]) {
    if (next === theme) return;
    setResult(null);
    setFailed(false);
    setTheme(next);
  }

  const needsRetry = failed || result?.status === 'partial' || result?.status === 'unavailable';
  return <section className="panel schedule-list" aria-labelledby="schedule-recommendations">
    <div className="section-heading">
      <h2 id="schedule-recommendations">앞으로 7일 먼저 확인할 일정</h2>
    </div>
    <label htmlFor="recommendation-theme">추천 종류</label>
    <select id="recommendation-theme" value={theme}
      onChange={(event) => select(event.target.value as (typeof themes)[number])}>
      {themes.map((value) => <option key={value} value={value}>
        {value === 'ALL' ? '전체' : eventLabels[value]}
      </option>)}
    </select>
    {needsRetry && <>
      <p role="alert">{result?.status === 'partial'
        ? '일부 추천을 불러오지 못했습니다. 확인한 일정을 표시합니다.'
        : '추천을 불러오지 못했습니다. 아래 월간 일정은 계속 이용할 수 있습니다.'}</p>
      <button type="button" onClick={() => { setFailed(false); setRetry((value) => value + 1); }}>추천 다시 받기</button>
    </>}
    {!failed && !result && <p role="status">추천을 불러오는 중…</p>}
    {result && result.status !== 'unavailable' && <>
      {result.title && <h3>{result.title}</h3>}
      {result.description && <p>{result.description}</p>}
      <p className="muted">{result.asOf} ~ {result.through} · 날짜가 가까운 일정순</p>
      {result.items.length === 0 ? (result.status === 'partial' ? null : <p role="status">해당 기간에 추천할 일정이 없습니다.</p>) :
        <ul className="event-list">{result.items.map((item) => <li key={item.campaignId + '-' + item.theme}>
          <strong>{item.name}</strong>
          <span>{eventLabels[item.theme]} · {item.date} ({item.daysRemaining === 0 ? '오늘' : `${item.daysRemaining}일 남음`})</span>
        </li>)}</ul>}
    </>}
  </section>;
}
