import { lazy, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage, statusLabels, type Campaign, type CampaignInput, type Draft, type DraftField, type Status } from './api';
import type { SubmittedPhoto } from './ExtractionForm';
import { DeferredScreen } from './DeferredScreen';
import { ReminderInquiry } from './ReminderInquiry';
import { BlogDraftEditor, type BlogDraftAvailability } from './BlogDraftEditor';

const SchedulePanel = lazy(() => import('./SchedulePanel'));
const Statistics = lazy(() => import('./Statistics').then(({ Statistics }) => ({ default: Statistics })));
const AccountSettings = lazy(() => import('./AccountSettings').then(({ AccountSettings }) => ({ default: AccountSettings })));
const ExtractionForm = lazy(() => import('./ExtractionForm').then(({ ExtractionForm }) => ({ default: ExtractionForm })));

type Editor = 'new' | Campaign | null;

function Evidence({ field }: { field?: DraftField }) {
  if (!field) return null;
  if (!field.evidence) return <span className="field-evidence">AI가 확인하지 못했습니다.</span>;
  return <span className="field-evidence">{field.value ? '근거' : '확인 필요'} · {field.evidence}</span>;
}

function DateSuggestion({ field, name }: { field?: DraftField; name: keyof Draft }) {
  const value = field?.suggestedValue;
  if (!value || field?.value) return null;
  return <button type="button" className="secondary" onClick={event => {
    const input = event.currentTarget.form?.elements.namedItem(name);
    if (input instanceof HTMLInputElement) {
      input.value = value;
      input.focus();
    }
  }}>연도 확인 후 {value} 입력</button>;
}

type ReviewedDraft = Draft & { photo?: SubmittedPhoto };

function CampaignForm({ campaign, draft, onSuccess, onReanalyzed, onCancel, onSignedOut }: {
  campaign: Campaign | null;
  draft: ReviewedDraft | null;
  onSuccess: (campaign: Campaign) => void;
  onReanalyzed: (draft: Draft) => void;
  onCancel: () => void;
  onSignedOut: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const inFlight = useRef(false);
  const registrationKey = useRef<string | null>(null);
  const reanalysis = useRef<AbortController | null>(null);
  const [reanalyzing, setReanalyzing] = useState(false);
  useEffect(() => () => reanalysis.current?.abort(), []);

  useLayoutEffect(() => {
    if ((!campaign && !draft) || !editorHeading.current) return;
    editorHeading.current.focus({ preventScroll: true });
    editorHeading.current.scrollIntoView({ block: 'start' });
  }, [campaign, draft]);

  async function reanalyzePhoto() {
    if (!draft?.photo || campaign || inFlight.current || reanalysis.current) return;
    const request = new AbortController();
    reanalysis.current = request;
    setReanalyzing(true);
    setError('');
    const data = new FormData();
    data.set('image', draft.photo.image);
    if (draft.photo.referenceDate) data.set('referenceDate', draft.photo.referenceDate);
    data.set('reanalyze', 'true');
    try {
      const next = await api<Draft>('/campaigns/extract', { method: 'POST', body: data, signal: request.signal });
      if (!request.signal.aborted) onReanalyzed(next);
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError('사진을 재분석하지 못했습니다. 현재 초안을 수정하거나 다시 시도할 수 있습니다.');
    } finally {
      reanalysis.current = null;
      if (!request.signal.aborted) setReanalyzing(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || reanalysis.current) return;
    const form = new FormData(event.currentTarget);
    const payload: CampaignInput = {
      name: String(form.get('name')).trim(),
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
      if (!campaign) registrationKey.current ??= crypto.randomUUID();
      const saved = await api<Campaign>(campaign ? '/campaigns/' + campaign.id : '/campaigns', {
        method: campaign ? 'PUT' : 'POST',
        headers: registrationKey.current ? { 'Idempotency-Key': registrationKey.current } : undefined,
        body: JSON.stringify(payload),
      });
      onSuccess(saved);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else if (cause instanceof ApiError && cause.status === 409 && !campaign) {
        setError('앞서 저장을 요청한 내용과 다릅니다. 목록에서 저장 여부를 확인해 주세요.');
      }
      else setError(errorMessage(cause));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="editor-title">
      <h2 id="editor-title" ref={editorHeading} tabIndex={campaign || draft ? -1 : undefined}>{draft ? 'AI 초안 확인' : campaign ? '체험단 수정' : '체험단 등록'}</h2>
      {draft && <p className="muted draft-note">원문과 비교해 필요한 값을 수정한 뒤 저장하세요.</p>}
      <form onSubmit={save}>
        <div className="form-grid" inert={reanalyzing}>
          <div className="field">
            <label htmlFor="campaign-name">체험단 이름</label>
            <input id="campaign-name" name="name" defaultValue={draft?.name.value ?? campaign?.name ?? ''} required maxLength={150} />
            <Evidence field={draft?.name} />
          </div>
          <div className="field">
            <label htmlFor="campaign-status">상태</label>
            <select id="campaign-status" name="status" defaultValue={draft?.status.value ?? campaign?.status ?? (draft ? '' : 'APPLIED')} required>
              {draft && <option value="" disabled>상태 선택</option>}
              {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <Evidence field={draft?.status} />
          </div>
          <div className="field">
            <label htmlFor="campaign-visit">방문일</label>
            <input id="campaign-visit" name="visitDate" type="date" min="1000-01-01" max="9999-12-31" defaultValue={draft?.visitDate.value ?? campaign?.visitDate ?? ''} />
            <Evidence field={draft?.visitDate} />
            <DateSuggestion field={draft?.visitDate} name="visitDate" />
          </div>
          <div className="field">
            <label htmlFor="campaign-review">리뷰 마감일</label>
            <input id="campaign-review" name="reviewDueDate" type="date" min="1000-01-01" max="9999-12-31" defaultValue={draft?.reviewDueDate.value ?? campaign?.reviewDueDate ?? ''} />
            <Evidence field={draft?.reviewDueDate} />
            <DateSuggestion field={draft?.reviewDueDate} name="reviewDueDate" />
          </div>
          <div className="field">
            <label htmlFor="campaign-reapply">재지원 가능일</label>
            <input id="campaign-reapply" name="reapplyDate" type="date" min="1000-01-01" max="9999-12-31" defaultValue={draft?.reapplyDate.value ?? campaign?.reapplyDate ?? ''} />
            <Evidence field={draft?.reapplyDate} />
            <DateSuggestion field={draft?.reapplyDate} name="reapplyDate" />
          </div>
        </div>
        {error && <p role="alert" className="error">{error}</p>}
        {draft?.photo && !campaign && <p id="photo-reanalysis-note" className="muted">
          분석 결과가 다르면 사진을 재분석할 수 있습니다. 성공하면 입력값을 새 초안으로 바꿉니다.
        </p>}
        {reanalyzing && <p role="status">사진 재분석 중…</p>}
        <div className="actions">
          <button className="primary" disabled={busy || reanalyzing}>{busy ? '저장 중…' : '저장'}</button>
          {draft?.photo && !campaign && <button type="button" disabled={busy || reanalyzing}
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

export function Dashboard({ email, kakaoOnly, onSignedOut }: { email: string; kakaoOnly: boolean; onSignedOut: () => void }) {
  const [tab, setTab] = useState<'campaigns' | 'schedule' | 'stats' | 'account'>('campaigns');
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [editor, setEditor] = useState<Editor>(null);
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  const [oauthResult] = useState<'connected' | 'failed' | null>(() => location.hash === '#blog-openrouter-connected' ? 'connected'
    : location.hash === '#blog-openrouter-error' ? 'failed' : null);
  const [photoResult] = useState<'connected' | 'failed' | null>(() => location.hash === '#photo-openrouter-connected' ? 'connected'
    : location.hash === '#photo-openrouter-error' ? 'failed' : null);
  const [photoConnection, setPhotoConnection] = useState(photoResult);
  const [extracting, setExtracting] = useState(Boolean(photoConnection));
  const [draft, setDraft] = useState<ReviewedDraft | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [blogAvailability, setBlogAvailability] = useState<BlogDraftAvailability | null>(null);
  const blogAvailabilityRequest = useRef<AbortController | null>(null);
  const [blogStatusFailed, setBlogStatusFailed] = useState(false);
  const [blogStatusRetry, setBlogStatusRetry] = useState(0);
  const [blogOAuthResult, setBlogOAuthResult] = useState(oauthResult);
  const [blogCampaignId, setBlogCampaignId] = useState<number | null>(null);
  const [blogStyleExample, setBlogStyleExample] = useState('');
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [logoutError, setLogoutError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);
  const [notice, setNotice] = useState('');
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const draftName = draft?.name.value;
  const possibleMatches = draftName && editor === 'new'
    ? campaigns.filter((campaign) => compareName(campaign.name) === compareName(draftName))
    : [];

  useEffect(() => {
    const request = new AbortController();
    api<Campaign[]>('/campaigns', { signal: request.signal })
      .then((data) => { if (!request.signal.aborted) setCampaigns(data); })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setError(errorMessage(cause));
      })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [onSignedOut, retry]);

  useEffect(() => {
    if (oauthResult || photoResult) {
      history.replaceState(history.state, '', location.pathname + location.search);
    }
  }, [oauthResult, photoResult]);

  useEffect(() => {
    if (blogCampaignId === null) return;
    setBlogStatusFailed(false);
    const request = new AbortController();
    blogAvailabilityRequest.current = request;
    api<BlogDraftAvailability>('/campaigns/blog-draft/availability', { signal: request.signal })
      .then((availability) => { if (!request.signal.aborted) setBlogAvailability(availability); })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onSignedOut();
          return;
        }
        setBlogStatusFailed(true);
        setBlogAvailability((current) => current && { ...current, connected: null });
      });
    return () => request.abort();
  }, [blogCampaignId, blogStatusRetry, onSignedOut]);

  useLayoutEffect(() => {
    if (editor !== null || tab !== 'campaigns') return;
    editTrigger.current?.focus();
    editTrigger.current = null;
  }, [editor, tab]);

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

  function saved(campaign: Campaign) {
    setCampaigns((previous) => previous.some((item) => item.id === campaign.id)
      ? previous.map((item) => item.id === campaign.id ? campaign : item)
      : [campaign, ...previous]);
    setEditor(null);
    setDraft(null);
    setNotice('저장했습니다.');
  }

  async function remove(id: number) {
    setDeleting(true);
    setDeleteError('');
    try {
      await api('/campaigns/' + id, { method: 'DELETE' });
      setCampaigns((previous) => previous.filter((item) => item.id !== id));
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
        <nav className="view-switch" aria-label="보기 선택">
          <button aria-pressed={tab === 'campaigns'} onClick={() => setTab('campaigns')}>내 체험단</button>
          <button aria-pressed={tab === 'schedule'} onClick={() => setTab('schedule')}>월간 일정</button>
          <button aria-pressed={tab === 'stats'} onClick={() => setTab('stats')}>기본 통계</button>
          <button aria-pressed={tab === 'account'} onClick={() => setTab('account')}>계정 관리</button>
        </nav>
        <div hidden={tab !== 'campaigns'}>
          <div className="section-heading">
            <h1>내 체험단</h1>
            {editor === null && !extracting && <div className="campaign-actions">
              <button disabled={loading || Boolean(error)}
                onClick={() => { setNotice(''); setEditor('new'); }}>체험단 등록</button>
              <button className="primary" disabled={loading || Boolean(error)}
                onClick={() => { setNotice(''); setPhotoConnection(null); setExtracting(true); }}>AI로 등록</button>
            </div>}
          </div>
          {notice && <p role="status" className="notice">{notice}</p>}
          {blogOAuthResult === 'connected' && <p role="status">OpenRouter에 연결했어요. 체험단 카드에서 블로그 초안을 만들 수 있어요.</p>}
          {blogOAuthResult === 'failed' && <p role="alert">OpenRouter에 연결하지 못했어요. 원래 탭에서 다시 연결해 주세요.</p>}
          {extracting && <DeferredScreen screen="extraction"><ExtractionForm photoConnection={photoConnection}
            onRouterDisconnected={() => {
              blogAvailabilityRequest.current?.abort();
              setBlogAvailability(current => current && { ...current, connected: false });
            }} onDraft={(next, photo) => {
            setDraft({ ...next, photo });
            setExtracting(false);
            setEditor('new');
          }} onManual={() => { setExtracting(false); setEditor('new'); }}
            onCancel={() => setExtracting(false)} onSignedOut={onSignedOut} /></DeferredScreen>}
          {possibleMatches.length > 0 && <section className="panel duplicate-warning" aria-label="기존 등록 확인">
            <p>이름이 같은 체험단이 있습니다.</p>
            {possibleMatches.map((match) => <button key={match.id} onClick={() => setEditor(match)}>
              {match.name} 수정 · {statusLabels[match.status]}{match.visitDate ? ' · ' + match.visitDate : ''}
            </button>)}
          </section>}
          {editor && <CampaignForm key={editor === 'new' ? `new:${draftRevision}` : editor.id}
            campaign={editor === 'new' ? null : editor} draft={draft} onSuccess={saved}
            onReanalyzed={(next) => { setDraft(next); setDraftRevision(value => value + 1); }}
            onCancel={() => { setEditor(null); setDraft(null); }} onSignedOut={onSignedOut} />}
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
                  {deleteId !== campaign.id && <button type="button" disabled={editor !== null || extracting || deleting}
                    aria-expanded={blogCampaignId === campaign.id} aria-controls={blogCampaignId === campaign.id ? 'campaign-blog-draft' : undefined}
                    onClick={() => {
                      setBlogOAuthResult(null);
                      setBlogAvailability((current) => current && { ...current, connected: null });
                      setBlogCampaignId(blogCampaignId === campaign.id ? null : campaign.id);
                    }}>
                    {blogCampaignId === campaign.id ? '블로그 초안 닫기' : '블로그 초안 만들기'}
                  </button>}
                  {deleteId === campaign.id ? <>
                    <button className="danger" disabled={deleting} aria-label={campaign.name + ' 삭제 확인'}
                      onClick={() => { void remove(campaign.id); }}>삭제 확인</button>
                    <button disabled={deleting} onClick={() => setDeleteId(null)}>취소</button>
                    {deleteError && <p role="alert" className="error">{deleteError}</p>}
                  </> : <>
                    <button disabled={editor !== null || extracting || deleting} aria-label={campaign.name + ' 수정'}
                      onClick={(event) => {
                        editTrigger.current = event.currentTarget;
                        setNotice('');
                        setDeleteId(null);
                        setEditor(campaign);
                      }}>수정</button>
                    <button disabled={editor !== null || extracting || deleting} aria-label={campaign.name + ' 삭제'}
                      onClick={() => { setNotice(''); setDeleteError(''); setDeleteId(campaign.id); }}>삭제</button>
                  </>}
                </div>
                {blogCampaignId === campaign.id && <div id="campaign-blog-draft" className="campaign-blog-draft">
                  {blogStatusFailed && blogAvailability === null &&
                    <button type="button" onClick={() => setBlogStatusRetry((count) => count + 1)}>
                      OpenRouter 연결 상태 다시 확인
                    </button>}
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
        </div>
        {tab !== 'campaigns' && <DeferredScreen key={tab} screen={tab}>
          {tab === 'stats' && <Statistics onSignedOut={onSignedOut} />}
          {tab === 'account' && <AccountSettings email={email} kakaoOnly={kakaoOnly} onSignedOut={onSignedOut} />}
          {tab === 'schedule' && <SchedulePanel onSignedOut={onSignedOut} />}
        </DeferredScreen>}
      </main>
    </>
  );
}
