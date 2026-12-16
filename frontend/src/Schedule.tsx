import { useEffect, useState } from 'react';
import { ApiError, api, errorMessage, eventLabels, statusLabels, type ScheduleEntry } from './api';

const dateParts = new Intl.DateTimeFormat('en', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
});
const weekdays = ['일', '월', '화', '수', '목', '금', '토'];

function todayInSeoul() {
  const parts = dateParts.formatToParts(new Date());
  return ['year', 'month', 'day'].map((field) => parts.find((part) => part.type === field)?.value).join('-');
}

function moveMonth(year: number, month: number, offset: number) {
  const date = new Date(Date.UTC(year, month - 1 + offset, 1));
  return date.toISOString().slice(0, 7);
}

export function Schedule({ onSignedOut }: { onSignedOut: () => void }) {
  const today = todayInSeoul();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [day, setDay] = useState<number | null>(null);
  const [retry, setRetry] = useState(0);
  const [events, setEvents] = useState<ScheduleEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const request = new AbortController();
    api<ScheduleEntry[]>('/campaigns/schedule?month=' + encodeURIComponent(month), { signal: request.signal })
      .then((entries) => { if (!request.signal.aborted) setEvents(entries); })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setError(errorMessage(cause));
      })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [month, retry, onSignedOut]);

  function changeMonth(next: string) {
    if (next === month) return;
    setDay(null);
    setEvents([]);
    setError('');
    setLoading(true);
    setMonth(next);
  }

  const [year, monthNumber] = month.split('-').map(Number);
  const leadingDays = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const eventsByDay = new Map<number, ScheduleEntry[]>();
  for (const entry of events) {
    const date = Number(entry.date.slice(8));
    const dayEvents = eventsByDay.get(date) ?? [];
    dayEvents.push(entry);
    eventsByDay.set(date, dayEvents);
  }
  const visibleEvents = day === null ? events : eventsByDay.get(day) ?? [];

  return (
    <section aria-labelledby="schedule-title">
      <div className="section-heading">
        <h1 id="schedule-title">월간 일정</h1>
        <button onClick={() => { changeMonth(today.slice(0, 7)); setDay(null); }}>이번 달</button>
      </div>
      <div className="panel">
        <div className="calendar-heading">
          <button aria-label="이전 달" disabled={month === '1000-01'} onClick={() => changeMonth(moveMonth(year, monthNumber, -1))}>‹</button>
          <h2 aria-live="polite">{year}년 {monthNumber}월</h2>
          <button aria-label="다음 달" disabled={month === '9999-12'} onClick={() => changeMonth(moveMonth(year, monthNumber, 1))}>›</button>
        </div>
        <div className="calendar">
          {weekdays.map((weekday) => <span className="weekday" key={weekday}>{weekday}</span>)}
          {Array.from({ length: leadingDays }, (_, index) => <span aria-hidden="true" key={'blank-' + index} />)}
          {Array.from({ length: days }, (_, index) => {
            const date = index + 1;
            const count = eventsByDay.get(date)?.length ?? 0;
            const dateKey = month + '-' + String(date).padStart(2, '0');
            return (
              <button key={date} aria-label={`${monthNumber}월 ${date}일, 일정 ${count}건`} aria-pressed={date === day}
                aria-current={dateKey === today ? 'date' : undefined}
                onClick={() => setDay(date === day ? null : date)}>
                <span>{date}</span>
                {count > 0 && <small>{count}건</small>}
              </button>
            );
          })}
        </div>
      </div>
      <section className="panel schedule-list" aria-labelledby="date-list">
        <div className="section-heading">
          <h2 id="date-list">{day === null ? '이달의 일정' : monthNumber + '월 ' + day + '일 일정'}</h2>
          {day !== null && <button onClick={() => setDay(null)}>이달 전체</button>}
        </div>
        {loading && <p role="status">일정 불러오는 중…</p>}
        {error && <><p role="alert" className="error">{error}</p><button onClick={() => {
          setError('');
          setLoading(true);
          setRetry(retry + 1);
        }}>다시 시도</button></>}
        {!loading && !error && (visibleEvents.length === 0 ? <p className="muted">등록된 일정이 없습니다.</p> :
          <ul className="event-list">{visibleEvents.map((entry) => (
            <li key={entry.campaignId + '-' + entry.type}>
              <time dateTime={entry.date}>{entry.date.slice(5).replace('-', '.')}</time>
              <div><strong>{entry.campaignName}</strong><span>{eventLabels[entry.type]}</span></div>
              <span className={`status ${entry.status}`}>{statusLabels[entry.status]}</span>
            </li>
          ))}</ul>)}
      </section>
    </section>
  );
}
