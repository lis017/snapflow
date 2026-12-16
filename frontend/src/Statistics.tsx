import { useEffect, useState } from 'react';
import { ApiError, api, errorMessage, statusLabels, type Status } from './api';

type Totals = {
  monthlyRegistered: number;
  unknownRegistration: number;
  statusCounts: Record<Status, number>;
};

type View = { totals: Totals } | { error: string };

function monthInSeoul() {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit',
  }).formatToParts(new Date());
  return parts.filter((part) => part.type === 'year' || part.type === 'month')
    .sort((a, b) => b.type.localeCompare(a.type)).map((part) => part.value).join('-');
}

export function Statistics({ onSignedOut }: { onSignedOut: () => void }) {
  const [month, setMonth] = useState(monthInSeoul);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<View | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api<Totals>('/campaigns/statistics?month=' + encodeURIComponent(month), { signal: controller.signal })
      .then((totals) => { if (!controller.signal.aborted) setView({ totals }); })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setView({ error: errorMessage(cause) });
      });
    return () => controller.abort();
  }, [month, retry, onSignedOut]);

  return (
    <section aria-labelledby="statistics-title">
      <div className="section-heading">
        <h1 id="statistics-title">기본 통계</h1>
        <label>등록월<input type="month" value={month} min="1000-01" max="9999-12"
          onChange={(event) => {
            if (!event.currentTarget.value || event.currentTarget.value === month) return;
            setView(null);
            setMonth(event.currentTarget.value);
          }} /></label>
      </div>
      {!view && <p role="status">통계 불러오는 중…</p>}
      {view && ('error' in view ? <section className="panel">
        <p role="alert" className="error">{view.error}</p>
        <button onClick={() => { setView(null); setRetry(retry + 1); }}>다시 시도</button>
      </section> : <section className="panel statistics-card">
        <p data-testid="monthly-registered">월 등록 건수 <strong>{view.totals.monthlyRegistered}</strong></p>
        {view.totals.unknownRegistration > 0 && <p className="muted">등록월 미기록 {view.totals.unknownRegistration}건</p>}
        <ul aria-label="현재 상태별 건수" className="status-totals">
          {(Object.keys(statusLabels) as Status[]).map((status) => (
            <li key={status}><span>{statusLabels[status]}</span><strong>{view.totals.statusCounts[status]}</strong></li>
          ))}
        </ul>
      </section>)}
    </section>
  );
}
