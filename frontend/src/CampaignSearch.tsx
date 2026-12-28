import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage, statusLabels, type Campaign, type Status } from './api';

type SearchFilter = {
  keyword: string | null;
  status: Status | null;
  dateField: 'VISIT' | 'REVIEW' | 'REAPPLY' | null;
  from: string | null;
  through: string | null;
};
type SearchResult = {
  matches: { campaign: Campaign; matchedBranches: number[] }[];
  mode: 'planned' | 'keyword';
  filters: SearchFilter[];
  failedBranches: number[];
  limited: boolean;
};

const dateLabels = { VISIT: '방문일', REVIEW: '리뷰 마감', REAPPLY: '재지원일' };

function filterLabel(filter: SearchFilter) {
  return [
    filter.keyword,
    filter.status && statusLabels[filter.status],
    filter.dateField && `${dateLabels[filter.dateField]} ${filter.from}~${filter.through}`,
  ].filter(Boolean).join(' · ');
}

export function CampaignSearch({ editingLocked, onOpen, onSignedOut }: {
  editingLocked: boolean;
  onOpen: (campaign: Campaign, button: HTMLButtonElement) => void;
  onSignedOut: () => void;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!query.trim()) return;
    request.current?.abort();
    const active = new AbortController();
    request.current = active;
    setBusy(true);
    setResult(null);
    setError('');
    try {
      const found = await api<SearchResult>('/campaigns/search', {
        method: 'POST', body: JSON.stringify({ query }), signal: active.signal,
      });
      if (!active.signal.aborted) setResult(found);
    } catch (cause) {
      if (active.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError(cause instanceof ApiError && cause.status === 503
        ? '일정을 검색하지 못했습니다. 다시 시도해 주세요.' : errorMessage(cause));
    } finally {
      if (request.current === active && !active.signal.aborted) setBusy(false);
    }
  }

  return <section className="panel" aria-label="체험단 일정 검색">
    <form onSubmit={(event) => { void submit(event); }}>
      <label htmlFor="campaign-search-query">체험단 일정 검색</label>
      <input id="campaign-search-query" value={query} onChange={(event) => {
        request.current?.abort();
        setQuery(event.target.value);
        setResult(null);
        setError('');
        setBusy(false);
      }}
        placeholder="예: 카페 또는 맛집" maxLength={150} required />
      <button type="submit" disabled={busy || !query.trim()}>{busy ? '검색 중…' : '검색'}</button>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    {result && <>
      <p role="status">{result.mode === 'keyword' ? '이름으로 검색 · ' : ''}
        {result.matches.length ? `검색 결과 ${result.matches.length}개` : result.failedBranches.length ? '확인한 조건에서 일치하는 일정 없음' : '일치하는 일정 없음'}
        {result.limited ? ' · 검색 범위를 좁혀 더 확인하세요.' : ''}</p>
      {result.mode === 'planned' && <p>검색 조건 {result.filters.map(filterLabel).join(' / ')}</p>}
      {result.failedBranches.length > 0 && <p role="alert">일부 조건을 조회하지 못했습니다. 다시 검색해 주세요.</p>}
      {result.matches.length > 0 && <ul className="campaign-list">
        {result.matches.map(({ campaign, matchedBranches }) => <li key={campaign.id}>
          <button type="button" disabled={editingLocked} onClick={(event) => onOpen(campaign, event.currentTarget)}>
            {campaign.name} · {statusLabels[campaign.status]}
          </button>
          <small> 일치 조건 {matchedBranches.map((number) => filterLabel(result.filters[number - 1])).join(' / ')}</small>
        </li>)}
      </ul>}
    </>}
  </section>;
}
