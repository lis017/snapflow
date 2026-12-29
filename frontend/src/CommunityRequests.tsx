import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from './api';

const originLabels = {
  ACCOUNT: '로그인 계정 직접 작성',
  OPERATOR: '운영자 작성',
  PILOT: '확인된 파일럿 계정 직접 작성',
};

type Entry = {
  id: number;
  title: string;
  body: string;
  origin: keyof typeof originLabels;
  createdAt: string;
};
type Page = { items: Entry[]; nextBefore: number | null };

export function CommunityRequests({ onSignedOut }: { onSignedOut: () => void }) {
  const [page, setPage] = useState<Page | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [postError, setPostError] = useState('');
  const [posting, setPosting] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const request = new AbortController();
    const suffix = cursor === null ? '' : '?before=' + cursor;
    api<Page>('/community/requests' + suffix, { signal: request.signal })
      .then((result) => { if (!request.signal.aborted) setPage(result); })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setLoadError(errorMessage(cause));
      })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [cursor, revision, onSignedOut]);

  function openPage(before: number | null) {
    setCursor(before);
    setRevision((value) => value + 1);
    setLoading(true);
    setLoadError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const title = String(data.get('title')).trim();
    const body = String(data.get('body')).trim();
    setNotice('');
    if (!title || !body) {
      setPostError('제목과 내용을 입력해 주세요.');
      return;
    }
    setPostError('');
    setPosting(true);
    try {
      await api<void>('/community/requests', { method: 'POST', body: JSON.stringify({ title, body }) });
      form.reset();
      setNotice('요청사항을 등록했습니다.');
      openPage(null);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setPostError(errorMessage(cause));
    } finally {
      setPosting(false);
    }
  }

  return <section className="panel community-requests" aria-labelledby="community-heading">
    <h2 id="community-heading">요청사항 게시판</h2>
    <form onSubmit={submit}>
      <p id="community-visibility">글은 로그인한 사용자에게 공개됩니다. 이름이나 연락처 같은 개인정보를 적지 마세요.</p>
      <label>제목<input name="title" disabled={posting} required maxLength={100} /></label>
      <label>내용<textarea name="body" disabled={posting} required maxLength={2000} rows={4} aria-describedby="community-visibility" /></label>
      {postError && <p role="alert" className="error">{postError}</p>}
      <button type="submit" disabled={posting}>{posting ? '등록 중…' : '요청 등록'}</button>
      {notice && <p role="status">{notice}</p>}
    </form>
    {loading && <p role="status">요청사항을 불러오는 중…</p>}
    {loadError && <div><p role="alert" className="error">{loadError}</p>
      <button type="button" onClick={() => openPage(cursor)}>다시 시도</button></div>}
    {!loading && !loadError && page && <>
      {!page.items.length && <p>등록된 요청사항이 없습니다.</p>}
      {page.items.map((entry) => <article key={entry.id}>
        <h3>{entry.title}</h3>
        <p className="muted">{originLabels[entry.origin]} · <time dateTime={entry.createdAt}>
          {new Date(entry.createdAt).toLocaleDateString('ko-KR')}
        </time></p>
        <p className="community-request-body">{entry.body}</p>
      </article>)}
      {cursor !== null && <button type="button" onClick={() => openPage(null)}>최신 요청</button>}
      {page.nextBefore !== null && <button type="button" onClick={() => openPage(page.nextBefore)}>이전 요청</button>}
    </>}
  </section>;
}
