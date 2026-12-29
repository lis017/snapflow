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

export function CampaignSearch({ editingLocked, onOpen, onPrepare, onSignedOut }: {
  editingLocked: boolean;
  onOpen: (campaign: Campaign, button: HTMLButtonElement) => void;
  onPrepare: () => void;
  onSignedOut: () => void;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Campaign | null>(null);
  const [actionError, setActionError] = useState('');
  const [loadingDetails, setLoadingDetails] = useState<number | null>(null);
  const request = useRef<AbortController | null>(null);
  const details = useRef<AbortController | null>(null);

  function clearDetails() {
    details.current?.abort();
    details.current = null;
    setSelected(null);
    setLoadingDetails(null);
    setActionError('');
  }

  async function open(campaign: Campaign) {
    if (editingLocked || details.current) return;
    clearDetails();
    const active = new AbortController();
    details.current = active;
    setLoadingDetails(campaign.id);
    try {
      const latest = await api<Campaign>('/campaigns/' + campaign.id, { signal: active.signal });
      if (active.signal.aborted) return;
      const previousVersion = campaign.editTag ?? campaign.version;
      const newestVersion = latest.editTag ?? latest.version;
      if (latest.id !== campaign.id || previousVersion == null || previousVersion !== newestVersion) {
        setActionError('검색한 뒤 일정이 변경되었습니다. 다시 검색해 주세요.');
        return;
      }
      setSelected(latest);
    } catch (cause) {
      if (active.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setActionError(cause instanceof ApiError && [403, 404].includes(cause.status)
        ? '일정을 확인할 수 없습니다. 다시 검색해 주세요.' : errorMessage(cause));
    } finally {
      if (details.current === active) {
        details.current = null;
        setLoadingDetails(null);
      }
    }
  }

  useEffect(() => () => {
    request.current?.abort();
    details.current?.abort();
  }, []);
  useEffect(() => {
    if (editingLocked) clearDetails();
  }, [editingLocked]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!query.trim()) return;
    request.current?.abort();
    clearDetails();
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
        clearDetails();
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
      {result.matches.length === 0 && !result.limited && result.failedBranches.length === 0 &&
        <button type="button" disabled={editingLocked} onClick={onPrepare}>직접 등록 준비</button>}
      {actionError && <p role="alert" className="error">{actionError}</p>}
      {loadingDetails !== null && <p role="status">일정 확인 중…</p>}
      {result.matches.length > 0 && <ul className="campaign-list">
        {result.matches.map(({ campaign, matchedBranches }) => <li key={campaign.id}>
          <button type="button" disabled={editingLocked || loadingDetails !== null} onClick={() => { void open(campaign); }}>
            {campaign.name} · {statusLabels[campaign.status]}
          </button>
          <small> 일치 조건 {matchedBranches.map((number) => filterLabel(result.filters[number - 1])).join(' / ')}</small>
          {selected?.id === campaign.id && <section aria-label="일정 확인">
            <dl className="dates">
              <div><dt>방문일</dt><dd>{selected.visitDate ?? '미정'}</dd></div>
              <div><dt>리뷰 마감</dt><dd>{selected.reviewDueDate ?? '미정'}</dd></div>
              <div><dt>재지원 가능일</dt><dd>{selected.reapplyDate ?? '미정'}</dd></div>
            </dl>
            <button type="button" disabled={editingLocked}
              onClick={(event) => {
                const trigger = event.currentTarget.closest('li')?.querySelector('button');
                if (trigger) onOpen(selected, trigger);
              }}>수정 준비</button>
            <button type="button" onClick={clearDetails}>닫기</button>
          </section>}
        </li>)}
      </ul>}
    </>}
  </section>;
}
