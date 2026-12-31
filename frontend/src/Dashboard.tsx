import { BlogDraftEditor } from './BlogDraftEditor';
import type { BlogDraftAvailability } from './BlogDraftEditor';
import { lazy, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage, statusLabels, type Campaign, type CampaignInput, type Draft, type DraftField, type Status } from './api';
import type { PhotoAnalysisInput } from './ExtractionForm';
import { DeferredScreen } from './DeferredScreen';
import { ReminderInquiry } from './ReminderInquiry';
import { CommunityRequests } from './CommunityRequests';
import { SearchAnswer } from './SearchAnswer';
import { CampaignSearch } from './CampaignSearch';

const SchedulePanel = lazy(() => import('./SchedulePanel'));
const Statistics = lazy(() => import('./Statistics').then(({ Statistics }) => ({ default: Statistics })));
const AccountSettings = lazy(() => import('./AccountSettings').then(({ AccountSettings }) => ({ default: AccountSettings })));
const ExtractionForm = lazy(() => import('./ExtractionForm').then(({ ExtractionForm }) => ({ default: ExtractionForm })));

type Editor = 'new' | Campaign | null;
type ReviewedDraft = Draft & { source: 'cloud' | 'device'; photo?: PhotoAnalysisInput };
type CampaignPage = { items: Campaign[]; nextBefore: number | null };

async function loadCampaignPage(before: number | null, signal: AbortSignal) {
  const suffix = before === null ? '' : '&before=' + before;
  const page = await api<CampaignPage>('/campaigns/page?limit=50' + suffix, { signal });
  if (!page || !Array.isArray(page.items) ||
      (page.nextBefore !== null && (!Number.isSafeInteger(page.nextBefore) || page.nextBefore < 1 ||
        (before !== null && page.nextBefore >= before)))) {
    throw new Error('Invalid campaign page');
  }
  return page;
}

function Evidence({ field }: { field?: DraftField }) {
  if (!field) return null;
  if (!field.evidence) return <span className="field-evidence">AI가 확인하지 못했습니다.</span>;
  return <span className="field-evidence">{field.value ? '근거' : '확인 필요'} · {field.evidence}</span>;
}

function CampaignField({ id, label, draft, children }: {
  id: string;
  label: string;
  draft?: DraftField;
  children: ReactNode;
}) {
  if (draft) {
    return (
      <tr>
        <th scope="row"><label htmlFor={id}>{label}</label></th>
        <td>{children}<Evidence field={draft} /></td>
      </tr>
    );
  }
  return <div className="field"><label htmlFor={id}>{label}</label>{children}</div>;
}

// v1 field order is shared with the registration metrics collector.
function draftReview(draft: Draft, payload: CampaignInput) {
  const disposition = (suggested: string | null, confirmed: string | null) => {
    if (suggested === confirmed) return suggested === null ? 'A' : 'K';
    if (suggested === null) return 'F';
    return confirmed === null ? 'R' : 'C';
  };
  // The text input removes line breaks before presenting the suggested name.
  const displayedName = draft.name.value?.replace(/[\r\n]/g, '').trim() || null;
  return 'v1.' + disposition(displayedName, payload.name)
    + disposition(draft.status.value, payload.status)
    + disposition(draft.visitDate.value, payload.visitDate)
    + disposition(draft.reviewDueDate.value, payload.reviewDueDate)
    + disposition(draft.reapplyDate.value, payload.reapplyDate);
}

function CampaignForm({ campaign, draft, checkingMatches, onSuccess, onReload, onReanalyzed, onCancel, onSignedOut }: {
  campaign: Campaign | null;
  draft: ReviewedDraft | null;
  checkingMatches: boolean;
  onSuccess: (campaign: Campaign) => void;
  onReload: (campaign: Campaign) => void;
  onReanalyzed: (draft: Draft) => void;
  onCancel: () => void;
  onSignedOut: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const inFlight = useRef(false);
  const registrationKey = useRef<string | null>(null);
  const photoRequest = useRef<AbortController | null>(null);
  const [reanalyzing, setReanalyzing] = useState(false);
  useEffect(() => () => photoRequest.current?.abort(), []);
  const editTag = campaign ? campaign.editTag ?? campaign.version : undefined;
  const needsRefresh = Boolean(campaign && editTag === undefined);
  const registrationDraft = campaign ? null : draft;
  const reviewField = draft?.reviewDueDate;
  const reviewProposal = campaign && reviewField?.value && reviewField.evidence?.trim() ? reviewField : null;

  useLayoutEffect(() => {
    if ((!campaign && !registrationDraft) || !editorHeading.current) return;
    editorHeading.current.focus({ preventScroll: true });
    editorHeading.current.scrollIntoView({ block: 'start' });
  }, [campaign, registrationDraft]);

  async function reanalyzePhoto() {
    if (!registrationDraft?.photo || inFlight.current || photoRequest.current) return;
    const { image, referenceDate } = registrationDraft.photo;
    const request = new AbortController();
    photoRequest.current = request;
    const data = new FormData();
    data.set('image', image);
    if (referenceDate) data.set('referenceDate', referenceDate);
    data.set('reanalyze', 'true');
    setReanalyzing(true);
    setError('');
    try {
      const next = await api<Draft>('/campaigns/extract', { method: 'POST', body: data, signal: request.signal });
      if (!request.signal.aborted) onReanalyzed(next);
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else if (cause instanceof ApiError && cause.status === 429) setError('AI 분석 요청 한도에 도달했습니다. 현재 초안을 수정하거나 저장할 수 있습니다.');
      else setError('사진을 재분석하지 못했습니다. 현재 초안을 수정하거나 다시 시도할 수 있습니다.');
    } finally {
      photoRequest.current = null;
      if (!request.signal.aborted) setReanalyzing(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || photoRequest.current || stale || needsRefresh || checkingMatches) return;
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name'));
    // The date proposal leaves the stored name intact when the displayed name was left alone.
    const unchangedDraftName = campaign && draft && name === campaign.name.replace(/[\r\n]/g, '');
    const payload: CampaignInput = {
      name: unchangedDraftName ? campaign.name : name.trim(),
      status: form.get('status') as Status,
      visitDate: String(form.get('visitDate')) || null,
      reviewDueDate: String(form.get('reviewDueDate')) || null,
      reapplyDate: String(form.get('reapplyDate')) || null,
    };
    if (!payload.name) {
      setError('체험단 이름을 입력해 주세요.');
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const headers = new Headers();
      if (campaign) headers.set('If-Match', '"' + editTag + '"');
      else {
        registrationKey.current ??= crypto.randomUUID();
        headers.set('Idempotency-Key', registrationKey.current);
        if (draft?.source === 'cloud') headers.set('X-SnapFlow-Draft-Review', draftReview(draft, payload));
      }
      const saved = await api<Campaign>(campaign ? '/campaigns/' + campaign.id : '/campaigns', {
        method: campaign ? 'PUT' : 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      onSuccess(saved);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else if (cause instanceof ApiError && cause.status === 409 && !campaign) {
        setError('앞서 저장을 요청한 내용과 다릅니다. 목록에서 저장 여부를 확인해 주세요.');
      } else if (cause instanceof ApiError && cause.status === 412 && campaign) {
        setStale(true);
        setError('다른 화면에서 먼저 저장했습니다. 최신 내용을 불러오면 현재 입력이 바뀝니다.');
      }
      else setError(errorMessage(cause));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function reload() {
    if (!campaign || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      onReload(await api<Campaign>('/campaigns/' + campaign.id));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError(errorMessage(cause));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const fields = (
    <>
      <CampaignField id="campaign-name" label="체험단 이름" draft={registrationDraft?.name}>
        <input id="campaign-name" name="name" defaultValue={registrationDraft?.name.value ?? campaign?.name ?? ''} required maxLength={150} />
      </CampaignField>
      <CampaignField id="campaign-status" label="상태" draft={registrationDraft?.status}>
        <select id="campaign-status" name="status" defaultValue={registrationDraft?.status.value ?? campaign?.status ?? (registrationDraft ? '' : 'APPLIED')} required>
          {registrationDraft && <option value="" disabled>상태 선택</option>}
          {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </CampaignField>
      <CampaignField id="campaign-visit" label="방문일" draft={registrationDraft?.visitDate}>
        <input id="campaign-visit" name="visitDate" type="date" min="1000-01-01" max="9999-12-31" defaultValue={registrationDraft?.visitDate.value ?? campaign?.visitDate ?? ''} />
      </CampaignField>
      <CampaignField id="campaign-review" label="리뷰 마감일" draft={registrationDraft?.reviewDueDate}>
        <input id="campaign-review" name="reviewDueDate" type="date" min="1000-01-01" max="9999-12-31"
          aria-describedby={reviewProposal ? 'campaign-review-proposal' : undefined}
          defaultValue={reviewProposal?.value ?? registrationDraft?.reviewDueDate.value ?? campaign?.reviewDueDate ?? ''} />
        {reviewProposal && <div id="campaign-review-proposal" className="field-evidence">
          <div>기존 마감일 {campaign?.reviewDueDate ?? '없음'} · 제안 마감일 {reviewProposal.value}</div>
          <div>근거 · {reviewProposal.evidence}</div>
        </div>}
      </CampaignField>
      <CampaignField id="campaign-reapply" label="재지원 가능일" draft={registrationDraft?.reapplyDate}>
        <input id="campaign-reapply" name="reapplyDate" type="date" min="1000-01-01" max="9999-12-31" defaultValue={registrationDraft?.reapplyDate.value ?? campaign?.reapplyDate ?? ''} />
      </CampaignField>
    </>
  );

  return (
    <section className="panel" aria-labelledby="editor-title">
      <h2 id="editor-title" ref={editorHeading} tabIndex={campaign || registrationDraft ? -1 : undefined}>{registrationDraft ? 'AI 초안 확인' : campaign ? '체험단 수정' : '체험단 등록'}</h2>
      {registrationDraft && <p className="muted draft-note">원문과 비교해 필요한 값을 수정한 뒤 저장하세요.</p>}
      <form onSubmit={save}>
        {registrationDraft ? <table className="draft-table" aria-label="등록 초안" inert={reanalyzing}><tbody>{fields}</tbody></table>
          : <div className="form-grid">{fields}</div>}
        {error && <p role="alert" className="error">{error}</p>}
        {registrationDraft?.photo && <p id="photo-reanalysis-note" className="muted">
          분석 결과가 다르면 사진을 재분석할 수 있습니다. 성공하면 수정 중인 값을 새 분석 결과로 바꿉니다.
        </p>}
        {reanalyzing && <p role="status">사진 재분석 중…</p>}
        {needsRefresh && <p role="alert" className="error">현재 연결에서는 수정 내용을 확인할 수 없습니다. 최신 내용을 다시 불러와 주세요.</p>}
        <div className="actions">
          {stale || needsRefresh
            ? <button type="button" className="primary" disabled={busy} onClick={reload}>최신 내용 불러오기</button>
            : <button className="primary" disabled={busy || checkingMatches || reanalyzing}>{busy ? '저장 중…' : '저장'}</button>}
          {registrationDraft?.photo && <button type="button" disabled={busy || reanalyzing}
            aria-describedby="photo-reanalysis-note" onClick={() => { void reanalyzePhoto(); }}>사진 재분석</button>}
          <button type="button" disabled={busy} onClick={onCancel}>취소</button>
        </div>
      </form>
    </section>
  );
}

function compareName(name: string) {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function Dashboard({ email, onSignedOut }: { email: string; onSignedOut: () => void }) {
  const [tab, setTab] = useState<'campaigns' | 'schedule' | 'stats' | 'community' | 'account'>('campaigns');
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loadingNext, setLoadingNext] = useState(false);
  const [nextError, setNextError] = useState(false);
  const nextRequest = useRef<AbortController | null>(null);
  const [blogAvailability, setBlogAvailability] = useState<
    (Omit<BlogDraftAvailability, 'connected'> & { connected: boolean | null }) | null
  >(null);
  const blogAvailabilityRequest = useRef<AbortController | null>(null);
  const [oauthResult] = useState<'connected' | 'failed' | null>(() => location.hash === '#blog-openrouter-connected' ? 'connected'
    : location.hash === '#blog-openrouter-error' ? 'failed' : null);
  const [returnedToPhoto] = useState(() => Boolean(oauthResult && sessionStorage.getItem('snapflow-photo-openrouter') === 'pending'));
  const [photoConnection, setPhotoConnection] = useState(returnedToPhoto ? oauthResult : null);
  const blogOAuthResult = returnedToPhoto ? null : oauthResult;
  const [blogCampaignId, setBlogCampaignId] = useState<number | null>(null);
  const [blogStyleExample, setBlogStyleExample] = useState('');
  const [editor, setEditor] = useState<Editor>(null);
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  const [editorReloadCount, setEditorReloadCount] = useState(0);
  const [extracting, setExtracting] = useState(Boolean(photoConnection));
  const [draft, setDraft] = useState<ReviewedDraft | null>(null);
  const [historicalMatches, setHistoricalMatches] = useState<Campaign[] | 'failed' | null>(null);
  const [matchRetry, setMatchRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [logoutError, setLogoutError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);
  const [notice, setNotice] = useState('');
  const [searchRevision, setSearchRevision] = useState(0);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const draftName = editor === 'new' ? draft?.name.value : null;
  const matchName = draftName ? compareName(draftName) : null;
  const hasOlderPages = nextBefore !== null;
  const hasCampaigns = campaigns.length > 0;

  useEffect(() => {
    if (location.hash === '#blog-openrouter-connected' || location.hash === '#blog-openrouter-error') {
      sessionStorage.removeItem('snapflow-photo-openrouter');
      history.replaceState(history.state, '', location.pathname + location.search);
    }
  }, []);

  useEffect(() => {
    if (!hasCampaigns) return;
    const request = new AbortController();
    blogAvailabilityRequest.current = request;
    api<BlogDraftAvailability>('/campaigns/blog-draft/availability', { signal: request.signal })
      .then((availability) => { if (!request.signal.aborted) setBlogAvailability(availability); })
      .catch(() => {
        if (request.signal.aborted) return;
        setBlogAvailability((current) => current?.openRouter ? { ...current, connected: null } : current);
      });
    return () => request.abort();
  }, [hasCampaigns, retry, blogCampaignId]);
  const checkingMatches = Boolean(matchName && hasOlderPages && historicalMatches === null);
  const matchLookupFailed = Boolean(matchName && hasOlderPages && historicalMatches === 'failed');
  const possibleMatches = matchName
    ? (Array.isArray(historicalMatches) ? historicalMatches : campaigns)
        .filter((campaign) => compareName(campaign.name) === matchName)
    : [];

  useEffect(() => {
    const request = new AbortController();
    loadCampaignPage(null, request.signal)
      .then((page) => {
        if (request.signal.aborted) return;
        setCampaigns(page.items);
        setNextBefore(page.nextBefore);
      })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setError(errorMessage(cause));
      })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => {
      request.abort();
      nextRequest.current?.abort();
    };
  }, [onSignedOut, retry]);

  useEffect(() => {
    if (!draftName || !hasOlderPages) return;
    const request = new AbortController();
    api<Campaign[]>('/campaigns', { signal: request.signal })
      .then((data) => {
        if (!request.signal.aborted) setHistoricalMatches(data.filter((campaign) =>
          compareName(campaign.name) === compareName(draftName)));
      })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setHistoricalMatches('failed');
      });
    return () => request.abort();
  }, [draft, draftName, hasOlderPages, matchRetry, onSignedOut]);

  useLayoutEffect(() => {
    if (editor !== null || tab !== 'campaigns') return;
    editTrigger.current?.focus();
    editTrigger.current = null;
  }, [editor, tab]);

  async function loadMore() {
    if (nextBefore === null || nextRequest.current || editor !== null || extracting || deleteId !== null) return;
    const request = new AbortController();
    nextRequest.current = request;
    setLoadingNext(true);
    setNextError(false);
    try {
      const page = await loadCampaignPage(nextBefore, request.signal);
      if (request.signal.aborted) return;
      setCampaigns((previous) => {
        const present = new Set(previous.map((item) => item.id));
        return [...previous, ...page.items.filter((item) => !present.has(item.id))]
          .sort((left, right) => right.id - left.id);
      });
      setNextBefore(page.nextBefore);
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setNextError(true);
    } finally {
      if (nextRequest.current === request) nextRequest.current = null;
      if (!request.signal.aborted) setLoadingNext(false);
    }
  }

  function clearDraft() {
    setDraft(null);
    setHistoricalMatches(null);
  }

  async function logout() {
    setLoggingOut(true);
    setLogoutError('');
    try {
      await api('/auth/logout', { method: 'POST' });
      onSignedOut();
    } catch (cause) {
      setLogoutError(errorMessage(cause));
    } finally {
      setLoggingOut(false);
    }
  }

  function rememberCampaign(campaign: Campaign) {
    setCampaigns((previous) => previous.some((item) => item.id === campaign.id)
      ? previous.map((item) => item.id === campaign.id ? campaign : item)
      : [...previous, campaign].sort((left, right) => right.id - left.id));
  }

  function saved(campaign: Campaign) {
    rememberCampaign(campaign);
    setSearchRevision((current) => current + 1);
    setEditor(null);
    clearDraft();
    setNotice('저장했습니다.');
  }

  async function remove(id: number) {
    setDeleting(true);
    setDeleteError('');
    try {
      await api('/campaigns/' + id, { method: 'DELETE' });
      setCampaigns((previous) => previous.filter((item) => item.id !== id));
      setSearchRevision((current) => current + 1);
      setDeleteId(null);
      setNotice('삭제했습니다.');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setDeleteError(errorMessage(cause));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <header className="topbar">
        <div className="shell header-inner">
          <span className="brand">체험단 일정</span>
          <div className="account"><span>{email}</span><button disabled={loggingOut} onClick={logout}>로그아웃</button></div>
        </div>
      </header>
      <main className="shell workspace">
        {logoutError && <p role="alert" className="error">{logoutError}</p>}
        {blogOAuthResult === 'connected' && blogAvailability?.connected &&
          <p role="status">OpenRouter에 연결했어요. 체험단 카드에서 블로그 초안을 만들 수 있어요.</p>}
        {blogOAuthResult === 'failed' &&
          <p role="alert" className="error">OpenRouter에 연결하지 못했어요. 체험단 카드에서 다시 연결해 주세요.</p>}
        <nav className="view-switch" aria-label="보기 선택">
          <button aria-pressed={tab === 'campaigns'} onClick={() => setTab('campaigns')}>내 체험단</button>
          <button aria-pressed={tab === 'schedule'} onClick={() => setTab('schedule')}>월간 일정</button>
          <button aria-pressed={tab === 'stats'} onClick={() => setTab('stats')}>기본 통계</button>
          <button aria-pressed={tab === 'community'} onClick={() => setTab('community')}>커뮤니티</button>
          <button aria-pressed={tab === 'account'} onClick={() => setTab('account')}>계정 관리</button>
        </nav>
        <div hidden={tab !== 'campaigns'}>
          <div className="section-heading">
            <h1>내 체험단</h1>
            {editor === null && !extracting && <div className="campaign-actions">
              <button className="primary" disabled={loading || loadingNext || Boolean(error)}
                onClick={() => { setNotice(''); setPhotoConnection(null); setExtracting(true); }}>스크린샷으로 등록</button>
              <button disabled={loading || loadingNext || Boolean(error)}
                onClick={() => { setNotice(''); setEditor('new'); }}>체험단 등록</button>
            </div>}
          </div>
          {notice && <p role="status" className="notice">{notice}</p>}
          {extracting && <DeferredScreen screen="extraction"><ExtractionForm photoConnection={photoConnection}
            onRouterDisconnected={() => setBlogAvailability(current => current && { ...current, connected: false })}
            onDraft={(next, source, photo) => {
            setDraft({ ...next, source, photo });
            setHistoricalMatches(null);
            setExtracting(false);
            setEditor('new');
          }} onManual={() => { setExtracting(false); setEditor('new'); }}
            onCancel={() => setExtracting(false)} onSignedOut={onSignedOut} /></DeferredScreen>}
          {checkingMatches && <p role="status">이전 체험단에서 같은 이름을 확인 중…</p>}
          {matchLookupFailed && <div className="panel">
            <p role="alert" className="error">이전 체험단에서 이름을 확인하지 못했어요.</p>
            <button type="button" onClick={() => {
              setHistoricalMatches(null);
              setMatchRetry((attempt) => attempt + 1);
            }}>이전 체험단 다시 확인</button>
          </div>}
          {possibleMatches.length > 0 && <section className="panel duplicate-warning" aria-label="기존 등록 확인">
            <p>이름이 같은 체험단이 있습니다.</p>
            {possibleMatches.map((match) => <button key={match.id} onClick={() => setEditor(match)}>
              {match.name} 수정 · {statusLabels[match.status]}{match.visitDate ? ' · 방문 ' + match.visitDate : ''}
              {match.reviewDueDate ? ' · 리뷰 마감 ' + match.reviewDueDate : ''}
            </button>)}
          </section>}
          {editor && <CampaignForm key={editor === 'new' ? `new:${editorReloadCount}` : `${editor.id}:${editor.editTag ?? editor.version}:${editorReloadCount}`}
            campaign={editor === 'new' ? null : editor} draft={draft} checkingMatches={checkingMatches} onSuccess={saved}
            onReanalyzed={(next) => {
              setDraft({ ...next, source: 'cloud' });
              setHistoricalMatches(null);
              setEditorReloadCount((count) => count + 1);
            }}
            onReload={(latest) => {
              rememberCampaign(latest);
              clearDraft();
              setEditor(latest);
              setEditorReloadCount((count) => count + 1);
            }}
            onCancel={() => { setEditor(null); clearDraft(); }} onSignedOut={onSignedOut} />}
          {tab === 'campaigns' && <SearchAnswer onSignedOut={onSignedOut} />}
          <CampaignSearch key={searchRevision} editingLocked={editor !== null || extracting || deleting || deleteId !== null}
            onSignedOut={onSignedOut} onOpen={(campaign, button) => {
              editTrigger.current = button;
              setNotice('');
              setEditor(campaign);
            }} />
          {loading && <p role="status">체험단 불러오는 중…</p>}
          {error && <div className="panel"><p role="alert" className="error">{error}</p><button onClick={() => {
            setError('');
            setLoading(true);
            setRetry(retry + 1);
          }}>다시 시도</button></div>}
          {!loading && !error && campaigns.length === 0 && !editor && !extracting && (
            <p className="panel muted">등록한 체험단이 없습니다.</p>
          )}
          {campaigns.length > 0 && <ul className="campaign-list">
            {campaigns.map((campaign) => (
              <li key={campaign.id} className="panel campaign">
                <div className="campaign-title">
                  <h2>{campaign.name}</h2>
                  <span className={`status ${campaign.status}`}>{statusLabels[campaign.status]}</span>
                </div>
                <dl className="dates">
                  <div><dt>방문일</dt><dd>{campaign.visitDate ?? '미정'}</dd></div>
                  <div><dt>리뷰 마감</dt><dd>{campaign.reviewDueDate ?? '미정'}</dd></div>
                  <div><dt>재지원 가능일</dt><dd>{campaign.reapplyDate ?? '미정'}</dd></div>
                </dl>
                <ReminderInquiry key={[campaign.status, campaign.visitDate, campaign.reviewDueDate, campaign.reapplyDate].join("|")}
                  campaignId={campaign.id} active={tab === 'campaigns'} onSignedOut={onSignedOut} />
                <div className="campaign-actions">
                  {deleteId !== campaign.id && <button type="button"
                    disabled={editor !== null || extracting || deleting}
                    aria-expanded={blogCampaignId === campaign.id}
                    aria-controls={blogCampaignId === campaign.id ? 'campaign-blog-draft' : undefined}
                    onClick={() => {
                        const opening = blogCampaignId !== campaign.id;
                        if (opening) {
                          setBlogAvailability((current) => current?.openRouter ? { ...current, connected: null } : current);
                        }
                        setBlogCampaignId(opening ? campaign.id : null);
                      }}>
                    {blogCampaignId === campaign.id ? '블로그 초안 닫기' : '블로그 초안 만들기'}
                  </button>}
                  {deleteId === campaign.id ? <>
                    <button className="danger" disabled={deleting} aria-label={campaign.name + ' 삭제 확인'}
                      onClick={() => { void remove(campaign.id); }}>삭제 확인</button>
                    <button disabled={deleting} onClick={() => setDeleteId(null)}>취소</button>
                    {deleteError && <p role="alert" className="error">{deleteError}</p>}
                  </> : <>
                    <button disabled={editor !== null || extracting || loadingNext || deleting} aria-label={campaign.name + ' 수정'}
                      onClick={(event) => {
                        editTrigger.current = event.currentTarget;
                        setNotice('');
                        setDeleteId(null);
                        setEditor(campaign);
                      }}>수정</button>
                    <button disabled={editor !== null || extracting || loadingNext || deleting} aria-label={campaign.name + ' 삭제'}
                      onClick={() => { setNotice(''); setDeleteError(''); if (blogCampaignId === campaign.id) setBlogCampaignId(null); setDeleteId(campaign.id); }}>삭제</button>
                  </>}
                </div>
                {blogCampaignId === campaign.id && <div id="campaign-blog-draft" className="campaign-blog-draft">
                  <BlogDraftEditor campaignId={campaign.id} campaignName={campaign.name} example={blogStyleExample}
                    onExampleChange={setBlogStyleExample} onSignedOut={onSignedOut}
                    cloudEnabled={blogAvailability?.enabled === true} openRouter={blogAvailability?.openRouter === true}
                    connected={blogAvailability?.connected ?? null}
                    onAvailabilityChange={(availability) => {
                      blogAvailabilityRequest.current?.abort();
                      setBlogAvailability((current) => current && { ...current, ...availability });
                    }} />
                </div>}
              </li>
            ))}
          </ul>}
          {hasOlderPages && !editor && !extracting && <div className="actions">
            {nextError && <p role="alert" className="error">이전 체험단을 불러오지 못했어요.</p>}
            <button type="button" disabled={loadingNext || deleteId !== null} onClick={() => { void loadMore(); }}>
              {loadingNext ? '불러오는 중…' : nextError ? '이전 체험단 다시 불러오기' : '이전 체험단 더 보기'}
            </button>
          </div>}
        </div>
        {tab === 'community' && <CommunityRequests onSignedOut={onSignedOut} />}
        {tab !== 'campaigns' && tab !== 'community' && <DeferredScreen key={tab} screen={tab}>
          {tab === 'stats' && <Statistics onSignedOut={onSignedOut} />}
          {tab === 'account' && <AccountSettings email={email} onSignedOut={onSignedOut} />}
          {tab === 'schedule' && <SchedulePanel onSignedOut={onSignedOut} />}
        </DeferredScreen>}
      </main>
    </>
  );
}
