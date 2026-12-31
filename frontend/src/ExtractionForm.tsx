import { useEffect, useRef, useState, type FormEvent, type PointerEvent, type RefObject } from 'react';
import { ApiError, api, errorMessage, type Draft } from './api';

import { deviceDraft, MAX_DEVICE_SOURCE_LENGTH } from './device-dates';

const MAX_FILE_BYTES = 5 * 1024 * 1024;

function ScreenshotEditor({ canvasRef, ready, onReady, busy }: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  ready: boolean;
  onReady: (ready: boolean) => void;
  busy: boolean;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState('');
  const selected = useRef(0);
  const anchor = useRef<{ x: number; y: number } | null>(null);

  async function load(next: File | null) {
    const selection = ++selected.current;
    setFile(next);
    setError('');
    onReady(false);
    if (!next) return;
    if (!['image/png', 'image/jpeg'].includes(next.type) || next.size > MAX_FILE_BYTES) {
      setError('5MB 이하의 PNG 또는 JPEG를 선택해 주세요.');
      return;
    }
    try {
      const image = await createImageBitmap(next);
      try {
        const canvas = canvasRef.current;
        if (!canvas || selection !== selected.current) return;
        const scale = Math.min(1, 3400 / Math.max(image.width, image.height));
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('No canvas context');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        onReady(true);
      } finally {
        image.close();
      }
    } catch {
      if (selection === selected.current) setError('이미지를 열 수 없습니다.');
    }
  }

  function position(event: PointerEvent<HTMLCanvasElement>) {
    const canvas = event.currentTarget;
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX - bounds.left - canvas.clientLeft) * canvas.width / canvas.clientWidth;
    const y = (event.clientY - bounds.top - canvas.clientTop) * canvas.height / canvas.clientHeight;
    return {
      x: Math.max(0, Math.min(canvas.width, x)),
      y: Math.max(0, Math.min(canvas.height, y)),
    };
  }

  function mask(event: PointerEvent<HTMLCanvasElement>) {
    const start = anchor.current;
    anchor.current = null;
    if (!start || busy) return;
    const end = position(event);
    const context = event.currentTarget.getContext('2d');
    if (!context) return;
    context.fillStyle = '#000';
    context.fillRect(Math.min(start.x, end.x), Math.min(start.y, end.y),
      Math.abs(end.x - start.x), Math.abs(end.y - start.y));
  }

  return (
    <div className="extraction-fields">
      <label>스크린샷<input type="file" accept="image/png,image/jpeg" disabled={busy}
        onChange={(event) => { void load(event.target.files?.[0] ?? null); }} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      {ready && <div className="mask-controls">
        <p className="muted">보낼 이미지에서 이름이나 연락처 등 가릴 영역을 드래그하세요. 키보드 사용 시 가린 파일로 바꿔 올릴 수 있습니다.</p>
        <button type="button" disabled={busy} onClick={() => { void load(file); }}>가림 초기화</button>
      </div>}
      <canvas ref={canvasRef} className="screenshot-preview" hidden={!ready} aria-label="전송할 스크린샷"
        onPointerDown={(event) => {
          if (ready && !busy && event.isPrimary && event.button === 0) {
            event.currentTarget.setPointerCapture(event.pointerId);
            anchor.current = position(event);
          }
        }}
        onPointerUp={(event) => { if (event.isPrimary) mask(event); }}
        onPointerCancel={() => { anchor.current = null; }}
        onLostPointerCapture={() => { anchor.current = null; }} />
    </div>
  );
}

function encodeImage(canvas: HTMLCanvasElement, type: string) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Image encoding failed')), type, 0.92);
  });
}

export type SubmittedPhoto = {image: File; referenceDate: string};

export function ExtractionForm({ onDraft, onManual, onCancel, onSignedOut, photoConnection, onRouterDisconnected }: {
  onDraft: (draft: Draft, photo?: SubmittedPhoto) => void;
  onManual: () => void;
  onCancel: () => void;
  onSignedOut: () => void;
  photoConnection: 'connected' | 'failed' | null;
  onRouterDisconnected: () => void;
}) {
  const [mode, setMode] = useState<'text' | 'image' | 'device'>(photoConnection ? 'image' : 'text');
  const [imageReady, setImageReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);

  const [photoAccount, setPhotoAccount] = useState({ enabled: false, connected: false });
  const [useRouter, setUseRouter] = useState(false);
  const [changingAccount, setChangingAccount] = useState(false);
  const accountRequest = useRef<AbortController | null>(null);
  const accountPhoto = mode === 'image' && useRouter;
  const unavailableAccount = accountPhoto && !photoAccount.connected;

  useEffect(() => {
    const request = new AbortController();
    api<{ enabled: boolean; connected: boolean }>('/campaigns/extract/openrouter', { signal: request.signal })
      .then(value => { if (!request.signal.aborted) setPhotoAccount(value); })
      .catch((cause: unknown) => {
        if (!request.signal.aborted && cause instanceof ApiError && cause.status === 401) onSignedOut();
      });
    return () => { request.abort(); accountRequest.current?.abort(); };
  }, [onSignedOut]);

  async function changePhotoAccount(disconnect: boolean) {
    if (accountRequest.current) return;
    const request = new AbortController();
    accountRequest.current = request;
    setChangingAccount(true);
    setError('');
    try {
      const endpoint = '/campaigns/blog-draft/openrouter';
      if (disconnect) {
        await api(endpoint, { method: 'DELETE', signal: request.signal });
        if (request.signal.aborted) return;
        setPhotoAccount(current => ({ ...current, connected: false }));
        setUseRouter(false);
        onRouterDisconnected();
      } else {
        const { url } = await api<{ url: string }>(endpoint + '?photo=true', { method: 'POST', signal: request.signal });
        if (request.signal.aborted) return;
        const authorization = new URL(url);
        if (authorization.origin !== 'https://openrouter.ai' || authorization.pathname !== '/auth') {
          throw new Error('Unexpected OpenRouter authorization location');
        }
          location.assign(authorization.href);
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError('OpenRouter 연결 상태를 바꾸지 못했어요. 다시 시도해 주세요.');
    } finally {
      accountRequest.current = null;
      if (!request.signal.aborted) setChangingAccount(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || changingAccount || unavailableAccount) return;
    const data = new FormData(event.currentTarget);
    if (mode === 'device') {
      const source = String(data.get('text') ?? '');
      if (source.length > MAX_DEVICE_SOURCE_LENGTH) {
        setError('안내문이 6,000자를 넘습니다. 내용을 확인한 뒤 직접 등록할 수 있습니다.');
        return;
      }
      const draft = deviceDraft(source);
      if (draft) onDraft(draft);
      else setError('확실한 날짜를 찾지 못했습니다. 직접 등록하거나 텍스트 탭에서 서버 분석을 선택할 수 있습니다.');
      return;
    }
    if (mode === 'text' && !String(data.get('text') ?? '').trim()) {
      setError('분석할 문자를 입력해 주세요.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (mode === 'image') {
        if (!imageReady || !canvas.current) return;
        let blob = await encodeImage(canvas.current, 'image/png');
        if (blob.size > MAX_FILE_BYTES) blob = await encodeImage(canvas.current, 'image/jpeg');
        if (blob.size > MAX_FILE_BYTES) {
          setError('전송할 이미지가 너무 큽니다. 필요한 영역만 잘라 다시 선택해 주세요.');
          return;
        }
        data.set('image', blob, blob.type === 'image/png' ? 'screenshot.png' : 'screenshot.jpg');
      }
      if (accountPhoto) {
        data.set('provider', 'openrouter');
        data.set('openRouterPhotoConsent', 'true');
      }
      const draft = await api<Draft>('/campaigns/extract', { method: 'POST', body: data });
      const image = data.get('image');
      onDraft(draft, !accountPhoto && image instanceof File ? { image, referenceDate: String(data.get('referenceDate') ?? '') } : undefined);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else if (accountPhoto && cause instanceof ApiError && cause.status === 412) {
        setPhotoAccount(current => ({ ...current, connected: false }));
        onRouterDisconnected();
        setError('OpenRouter 연결이 만료됐어요. 다시 연결하거나 기본 분석을 선택해 주세요.');
      } else if (accountPhoto && cause instanceof ApiError && cause.status === 429) {
        setError('OpenRouter 무료 사용 한도에 도달했습니다. 나중에 다시 시도해 주세요.');
      } else setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="extraction-title">
      <h2 id="extraction-title">AI로 등록 초안 만들기</h2>
      <div className="view-switch extraction-tabs" aria-label="분석 입력 종류">
        <button type="button" aria-pressed={mode === 'text'} disabled={busy} onClick={() => {
          setMode('text');
          setError('');
        }}>텍스트</button>
        <button type="button" aria-pressed={mode === 'image'} disabled={busy} onClick={() => {
          if (mode !== 'image') setImageReady(false);
          setMode('image');
          setError('');
        }}>스크린샷</button>
        <button type="button" aria-pressed={mode === 'device'} disabled={busy} onClick={() => {
          setMode('device');
          setError('');
        }}>기기에서 분석</button>
      </div>
      {mode === 'image' && photoConnection === 'failed' && <p role="alert">OpenRouter 연결을 완료하지 못했어요.</p>}
      <form onSubmit={submit}>
        <div className="extraction-fields">
          {mode === 'device' ? <label>문자 내용
            <textarea key="device" name="text" rows={5} required
              placeholder="체험단 안내를 붙여넣어 주세요." onChange={() => setError('')} />
          </label> : mode === 'text' ? <label>문자 내용
            <textarea key="cloud" name="text" rows={5} maxLength={6000} required readOnly={busy}
              placeholder="체험단 안내를 붙여넣고 개인정보를 지워 주세요." />
          </label> : <ScreenshotEditor canvasRef={canvas} ready={imageReady} onReady={setImageReady} busy={busy} />}
          {mode === 'image' && photoAccount.enabled && <div>
            {photoAccount.connected ? <>
              <p id="openrouter-photo-notice" className="muted">사진은 OpenRouter와 모델 제공사로 전송되며 악용 방지 목적으로 보관될 수 있습니다. 개인정보는 위 사진에서 가릴 수 있습니다.</p>
              <label><input type="checkbox" aria-describedby="openrouter-photo-notice" checked={useRouter}
                disabled={busy || changingAccount} onChange={event => { setUseRouter(event.target.checked); setError(''); }} />
                내 OpenRouter 무료 한도로 사진 분석
              </label>
              <button type="button" disabled={busy || changingAccount} onClick={() => void changePhotoAccount(true)}>OpenRouter 연결 해제</button>
            </> : <>
              <button type="button" disabled={busy || changingAccount} onClick={() => void changePhotoAccount(false)}>내 OpenRouter 무료 계정 연결</button>
              {useRouter && <button type="button" disabled={busy || changingAccount} onClick={() => { setUseRouter(false); setError(''); }}>
                기본 분석 선택
              </button>}
            </>}
          </div>}
          {mode === 'device' ? <p className="muted">기기에서 연도가 있는 날짜를 찾아요. 입력한 문자는 전송하지 않아요.</p> : <>
          <label>메시지 작성일 (선택)
            <input name="referenceDate" type="date" min="1000-01-01" max="9999-12-31" readOnly={busy} />
          </label>
          <p className="muted">작성일은 ‘내일’ 같은 표현의 기준으로 사용합니다. 입력한 내용은 분석을 위해 {accountPhoto ? 'OpenRouter' : 'OpenAI'}로 전송됩니다.</p>
          </>}
          {error && <p role="alert" className="error">{error}</p>}
        </div>
        <div className="actions">
          <button className="primary" disabled={busy || changingAccount || unavailableAccount || (mode === 'image' && !imageReady)}>
            {mode === 'device' ? '기기에서 초안 만들기' : (busy ? '분석 중…' : '분석하고 검토하기')}
          </button>
          <button type="button" disabled={busy} onClick={onManual}>직접 등록</button>
          <button type="button" disabled={busy} onClick={onCancel}>취소</button>
        </div>
      </form>
    </section>
  );
}
