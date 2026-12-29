import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from './api';
import { SearchFollowUp, toolLabels, type FollowUpTool } from './SearchFollowUp';

type Source = { id: number; kind: 'web' | 'image'; title: string; url: string; snippet: string; imageUrl: string };
type Answer = {
  status: 'complete' | 'partial' | 'sources_only' | 'empty' | 'unavailable';
  sections: { text: string; sourceIds: number[]; nextTool?: { tool: FollowUpTool; sourceIds: number[] } }[];
  sources: Source[];
};
const messages = {
  complete: '검색 답변',
  partial: '일부 검색을 마치지 못했습니다. 확인된 출처를 표시합니다.',
  sources_only: '출처를 찾았습니다. 아래 원문에서 내용을 확인해 주세요.',
  empty: '질문과 관련된 출처를 찾지 못했습니다.',
  unavailable: '검색을 마치지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
};

export function SearchAnswer({ onSignedOut }: { onSignedOut: () => void }) {
  const [enabled, setEnabled] = useState(false);
  const [followUp, setFollowUp] = useState<{ tool: FollowUpTool; selection: number }>();
  const [question, setQuestion] = useState('');
  const [consent, setConsent] = useState(false);
  const [image, setImage] = useState<File>();
  const [answer, setAnswer] = useState<Answer>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const submitted = useRef(false);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    const statusRequest = new AbortController();
    api<{ enabled: boolean }>('/campaigns/search-answer/availability', { signal: statusRequest.signal })
      .then(value => { if (!statusRequest.signal.aborted) setEnabled(value.enabled); })
      .catch((cause: unknown) => {
        if (!statusRequest.signal.aborted && cause instanceof ApiError && cause.status === 401) onSignedOut();
      });
    return () => statusRequest.abort();
  }, [onSignedOut]);

  function clearImage() {
    if (imageInput.current) imageInput.current.value = '';
    setImage(undefined);
    setFollowUp(undefined);
    setConsent(false);
    setAnswer(undefined);
    setError('');
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !consent || !question.trim()) return;
    if (image && (!['image/jpeg', 'image/png'].includes(image.type) || image.size > 2_000_000)) {
      setError('2MB 이하의 PNG 또는 JPEG를 선택해 주세요.');
      return;
    }
    const request = new AbortController();
    pending.current = request;
    submitted.current = true;
    setBusy(true);
    setFollowUp(undefined);
    setError('');
    setAnswer(undefined);
    const form = new FormData();
    form.set('question', question);
    form.set('consent', 'true');
    if (image) form.set('image', image);
    try {
      const result = await api<Answer>('/campaigns/search-answer', { method: 'POST', body: form, signal: request.signal });
      if (!request.signal.aborted) setAnswer(result);
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError(cause instanceof ApiError && cause.status === 429
        ? '검색 한도에 도달했습니다. 잠시 뒤 다시 시도해 주세요.' : errorMessage(cause));
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }


  return <>
    {enabled && <details className="panel">
    <summary>웹·이미지 질문 검색</summary>
    <form onSubmit={event => { void search(event); }}>
      <fieldset disabled={busy}>
        <p className="muted">질문과 사진에서 이름, 연락처와 같은 개인정보를 먼저 지워 주세요.</p>
        <label>검색 질문
          <textarea rows={3} required maxLength={500} value={question}
            onChange={event => {
              setQuestion(event.target.value);
              setFollowUp(undefined);
              setAnswer(undefined);
              setError('');
              if (submitted.current) {
                clearImage();
                submitted.current = false;
              }
            }} />
        </label>
        <label>참고 이미지 (선택)
          <input ref={imageInput} type="file" accept="image/png,image/jpeg" onChange={event => {
            submitted.current = false;
            setFollowUp(undefined);
            setImage(event.target.files?.[0]); setConsent(false); setAnswer(undefined); setError('');
          }} />
        </label>
        {image && <button type="button" onClick={clearImage}>사진 제거</button>}
        <label><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />
          질문과 이미지가 Gemini에, 생성한 검색어가 Brave에 전송되는 데 동의합니다.
        </label>
        <button disabled={!consent || !question.trim()}>출처와 함께 검색</button>
      </fieldset>
    </form>
    {busy && <p role="status">검색 중…</p>}
    {error && <p role="alert">{error}</p>}
    {answer && <section aria-label="웹·이미지 검색 답변">
      <p role="status">{messages[answer.status]}</p>
      <p className="muted">웹 출처는 일반 참고 정보입니다. 실시간 예약 가능 시간은 별도 조회에서 확인할 수 있습니다.</p>
      {answer.sections.map((section, index) => <div key={index}>
        <p>{section.text} {section.sourceIds.map(id => <a key={id} href={'#answer-source-' + id} aria-label={'출처 ' + id}>[{id}] </a>)}</p>
        {section.nextTool && <button type="button" onClick={() => {
          const tool = section.nextTool?.tool;
          if (tool) setFollowUp(previous => ({ tool, selection: (previous?.selection ?? 0) + 1 }));
        }}>{toolLabels[section.nextTool.tool]} 준비</button>}
      </div>)}
      {answer.sources.length > 0 && <ol>{answer.sources.map(source => <li key={source.id} id={'answer-source-' + source.id}>
        <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>
        {source.kind === 'image' && ' · 이미지 결과'}
        {source.imageUrl && <> · <a href={source.imageUrl} target="_blank" rel="noreferrer">이미지 열기</a></>}
        {source.snippet && <p>{source.snippet}</p>}
      </li>)}</ol>}

    </section>}
    </details>}
    <SearchFollowUp key={followUp?.selection ?? 0} suggested={followUp?.tool} onSignedOut={onSignedOut} />
  </>;
}
