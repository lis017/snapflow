import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, api } from './api';

type Draft = { title: string; body: string };

function generationError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 404) return '체험단을 찾을 수 없어요. 목록을 새로고침해 주세요.';
    if (error.status === 429) return '오늘의 AI 사용 한도에 도달했어요. 내일 다시 시도해 주세요.';
    if (error.status === 503) return '블로그 초안 기능을 지금 사용할 수 없어요.';
    if (error.status === 422) return '이 입력으로 초안을 만들 수 없어요. 내용을 바꿔 다시 시도해 주세요.';
  }
  return '초안을 만들지 못했어요. 입력은 그대로 있으니 다시 시도해 주세요.';
}

export function BlogDraftEditor({ campaignId, example, onExampleChange, onSignedOut }: {
  campaignId: number;
  example: string;
  onExampleChange: (value: string) => void;
  onSignedOut: () => void;
}) {
  const [notes, setNotes] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [generating, setGenerating] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || !example.trim() || !notes.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setGenerating(true);
    setError('');
    setNotice('');
    try {
      const result = await api<Draft>(`/campaigns/${campaignId}/blog-draft`, {
        method: 'POST',
        body: JSON.stringify({ styleExample: example, visitNotes: notes }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setDraft(result);
      setNotice('초안이 준비됐어요.');
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError(generationError(cause));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setGenerating(false);
    }
  }

  async function copy() {
    if (!draft) return;
    try {
      await navigator.clipboard.writeText(draft.title + '\n\n' + draft.body);
      setNotice('제목과 본문을 복사했어요.');
    } catch {
      setNotice('자동 복사를 할 수 없어요. 제목과 본문을 직접 선택해 복사해 주세요.');
    }
  }

  return (
    <div className="blog-draft">
      <form className="blog-draft-fields" onSubmit={generate}>
        <p className="muted">본인이 작성한 글만 예시로 넣어 주세요. 예시, 이번 메모와 일정의 이름·상태·방문 예정일은 초안 생성을 위해 OpenAI로 전송돼요. 예시는 이 화면에서 다시 쓸 수 있어요.</p>
        <label>내 글 문체 예시
          <textarea value={example} onChange={(event) => onExampleChange(event.target.value)}
            rows={4} required maxLength={3000} disabled={generating} />
        </label>
        <label>이번 체험 메모
          <textarea value={notes} onChange={(event) => setNotes(event.target.value)}
            rows={3} required maxLength={1500} disabled={generating} />
        </label>
        <button className="primary" type="submit" disabled={generating || !example.trim() || !notes.trim()}>
          {generating ? '초안 만드는 중…' : error ? '초안 다시 시도' : draft ? '새 초안 만들기' : '초안 생성'}
        </button>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
      {draft && <div className="blog-draft-fields">
        <p className="muted">복사하기 전에 사실과 [확인 필요] 표시를 검토해 주세요.</p>
        <label>초안 제목
          <input value={draft.title} disabled={generating}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
        </label>
        <label>초안 본문
          <textarea value={draft.body} rows={8} disabled={generating}
            onChange={(event) => setDraft({ ...draft, body: event.target.value })} />
        </label>
        <button type="button" disabled={generating} onClick={() => void copy()}>제목과 본문 복사</button>
      </div>}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
