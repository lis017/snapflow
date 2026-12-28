import { useEffect, useState } from 'react';
import { ApiError, api, eventLabels } from './api';

type Theme = keyof typeof eventLabels;
type Item = { campaignId: number; name: string; theme: Theme; date: string; daysRemaining: number };
type Response = { asOf: string; through: string; items: Item[] };
const themes = ['ALL', 'REVIEW', 'VISIT', 'REAPPLY'] as const;
const dayMs = 24 * 60 * 60 * 1000;
const seoulOffsetMs = 9 * 60 * 60 * 1000;

function seoulDay(now: number) {
  return Math.floor((now + seoulOffsetMs) / dayMs);
}

export function ScheduleRecommendations({ onSignedOut }: { onSignedOut: () => void }) {
  const [theme, setTheme] = useState<(typeof themes)[number]>('ALL');
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Response | null>(null);
  const [failed, setFailed] = useState(false);
  const [day, setDay] = useState(() => seoulDay(Date.now()));

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;

    function checkDay() {
      clearTimeout(timer);
      const now = Date.now();
      const currentDay = seoulDay(now);
      if (currentDay !== day) {
        setResult(null);
        setFailed(false);
        setDay(currentDay);
      }
      const nextMidnight = (currentDay + 1) * dayMs - seoulOffsetMs;
      timer = setTimeout(checkDay, nextMidnight - now);
    }

    checkDay();
    document.addEventListener('visibilitychange', checkDay);
    window.addEventListener('focus', checkDay);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', checkDay);
      window.removeEventListener('focus', checkDay);
    };
  }, [day]);

  useEffect(() => {
    const request = new AbortController();
    api<Response>('/campaigns/recommendations?theme=' + theme, { signal: request.signal })
      .then((value) => {
        if (!request.signal.aborted && seoulDay(Date.now()) === day) setResult(value);
      })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else if (seoulDay(Date.now()) === day) setFailed(true);
      });
    return () => request.abort();
  }, [theme, retry, onSignedOut, day]);

  function select(next: (typeof themes)[number]) {
    if (next === theme) return;
    setResult(null);
    setFailed(false);
    setTheme(next);
  }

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
    {failed && <>
      <p role="alert">추천을 불러오지 못했습니다. 아래 월간 일정은 계속 이용할 수 있습니다.</p>
      <button type="button" onClick={() => { setFailed(false); setRetry((value) => value + 1); }}>추천 다시 받기</button>
    </>}
    {!failed && !result && <p role="status">추천을 불러오는 중…</p>}
    {result && <>
      <p className="muted">{result.asOf} ~ {result.through} · 날짜가 가까운 일정순</p>
      {result.items.length === 0 ? <p role="status">해당 기간에 추천할 일정이 없습니다.</p> :
        <ul className="event-list">{result.items.map((item) => <li key={item.campaignId + '-' + item.theme}>
          <strong>{item.name}</strong>
          <span>{eventLabels[item.theme]} · {item.date} ({item.daysRemaining === 0 ? '오늘' : `${item.daysRemaining}일 남음`})</span>
        </li>)}</ul>}
    </>}
  </section>;
}
