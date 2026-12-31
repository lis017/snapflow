import { useEffect, useRef, useState, type FormEvent, type PointerEvent, type RefObject } from 'react';
import { ApiError, api, errorMessage, requestCsrf, type Draft } from './api';
import { deviceDraft, MAX_DEVICE_SOURCE_LENGTH } from './device-dates';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const unavailableMessages = {
  disabled: 'AI 분석이 현재 비활성화되어 있습니다. 직접 등록할 수 있습니다.',
  quota_exhausted: 'AI 분석 요청 한도에 도달했습니다. 직접 등록할 수 있습니다.',
  failed: '지금은 AI 분석 가능 여부를 확인할 수 없습니다. 직접 등록할 수 있습니다.',
};
export type PhotoAnalysisInput = { image: File; referenceDate: string };

type Availability = 'checking' | 'ready' | keyof typeof unavailableMessages;

function drawScreenshot(canvas: HTMLCanvasElement, image: ImageBitmap) {
  const scale = Math.min(1, 3400 / Math.max(image.width, image.height));
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas context');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}

function validImage(file: File) {
  return ['image/png', 'image/jpeg'].includes(file.type) && file.size <= MAX_FILE_BYTES;
}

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
    if (!validImage(next)) {
      setError('5MB 이하의 PNG 또는 JPEG를 선택해 주세요.');
      return;
    }
    const canvas = canvasRef.current;
    try {
      const image = await createImageBitmap(next);
      try {
        if (!canvas || canvas !== canvasRef.current || selection !== selected.current) return;
        drawScreenshot(canvas, image);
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

export function ExtractionForm({ onDraft, onManual, onCancel, onSignedOut, onRouterDisconnected, photoConnection }: {
  onDraft: (draft: Draft, source: 'cloud' | 'device', photo?: PhotoAnalysisInput) => void;
  onManual: () => void;
  onCancel: () => void;
  onSignedOut: () => void;
  onRouterDisconnected: () => void;
  photoConnection?: 'connected' | 'failed' | null;
}) {
  const [mode, setMode] = useState<'photo' | 'text' | 'image' | 'device'>('photo');
  const [imageReady, setImageReady] = useState(false);
  const [retryImage, setRetryImage] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);
  const [availability, setAvailability] = useState<Availability>('checking');
  const [attempt, setAttempt] = useState(0);
  const [router, setRouter] = useState({ enabled: false, connected: false });
  const [useRouter, setUseRouter] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState(photoConnection === 'failed' ? 'OpenRouter 연결을 완료하지 못했습니다.' : '');
  const photoMode = mode === 'photo' || mode === 'image';
  const accountPhoto = photoMode && useRouter;
  const ready = accountPhoto ? router.connected : availability === 'ready';

  const pending = useRef<AbortController | null>(null);
  const connectionRequest = useRef<AbortController | null>(null);
  const cloudMode = mode !== 'device';

  useEffect(() => () => {
    pending.current?.abort();
    connectionRequest.current?.abort();
  }, []);

  useEffect(() => {
    if (!cloudMode) return;
    const request = new AbortController();
    api<{ state?: string; openRouter?: boolean; openRouterConnected?: boolean }>('/campaigns/extract/availability', { signal: request.signal })
      .then((response) => {
        if (request.signal.aborted) return;
        const state = response?.state;
        setRouter({ enabled: response?.openRouter === true, connected: response?.openRouterConnected === true });
        setAvailability(state === 'ready' || state === 'disabled' || state === 'quota_exhausted' ? state : 'failed');
      })
      .catch((cause: unknown) => {
        if (request.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onSignedOut();
        else setAvailability('failed');
      });
    return () => request.abort();
  }, [attempt, cloudMode, onSignedOut]);

  function leave(action: () => void) {
    pending.current?.abort();
    connectionRequest.current?.abort();
    action();
  }

  async function disconnectPhotoAccount() {
    if (connectionRequest.current) return;
    const request = new AbortController();
    connectionRequest.current = request;
    setConnectionError('');
    setConnecting(true);
    try {
      await api('/campaigns/blog-draft/openrouter', { method: 'DELETE', signal: request.signal });
      if (request.signal.aborted) return;
      setRouter(current => ({ ...current, connected: false }));
      setUseRouter(false);
      setRetryImage(null);
      if (availability !== 'ready') setImageReady(false);
      setError('');
      onRouterDisconnected();
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setConnectionError('OpenRouter 연결을 해제하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      connectionRequest.current = null;
      if (!request.signal.aborted) setConnecting(false);
    }
  }

  async function connectPhotoAccount() {
    if (connectionRequest.current) return;
    const request = new AbortController();
    connectionRequest.current = request;
    setConnectionError('');
    setConnecting(true);
    try {
      const { url } = await api<{ url: string }>('/campaigns/blog-draft/openrouter?photo=true', {
        method: 'POST', signal: request.signal,
      });
      if (request.signal.aborted) return;
      const authorization = new URL(url);
      if (authorization.origin !== 'https://openrouter.ai' || authorization.pathname !== '/auth') {
        throw new Error('Invalid authorization URL');
      }
      location.assign(authorization.href);
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setConnectionError('OpenRouter 연결을 시작하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      connectionRequest.current = null;
      if (!request.signal.aborted) setConnecting(false);
    }
  }

  const accountControls = photoMode && router.enabled && (
    <div className="extraction-fields">
      {router.connected ? <>
      <p id="openrouter-photo-notice" className="muted">사진은 OpenRouter와 모델 제공사로 전송되며 악용 방지 목적으로 보관될 수 있습니다. 개인정보는 ‘사진 가리기’에서 가릴 수 있습니다.</p>
      <label>
        <input type="checkbox" aria-describedby="openrouter-photo-notice" checked={useRouter} disabled={busy || connecting} onChange={event => {
          setUseRouter(event.target.checked);
          if (!event.target.checked && availability !== 'ready') setImageReady(false);
          setRetryImage(null);
          setError('');
        }} />
        내 OpenRouter 무료 한도로 사진 분석
      </label>
        <button type="button" disabled={connecting || busy} onClick={() => void disconnectPhotoAccount()}>
          OpenRouter 연결 해제
        </button>
      </> : <button type="button" disabled={connecting || busy} onClick={() => void connectPhotoAccount()}>
        {connecting ? 'OpenRouter 연결 중…' : '내 OpenRouter 무료 계정 연결'}
      </button>}
      {connectionError && <p role="alert" className="error">{connectionError}</p>}
    </div>
  );

  async function extract(data: FormData, photo?: File | HTMLCanvasElement) {
    if (pending.current || connectionRequest.current) return;
    const request = new AbortController();
    pending.current = request;
    setRetryImage(null);
    setBusy(true);
    setError('');
    // Keep image errors and the retry attachment in the same order as the upload path.
    const csrf = photo && requestCsrf(request.signal).then(
      token => ({ token }),
      error => ({ error }),
    );
    try {
      if (photo) {
        let image: HTMLCanvasElement;
        if (photo instanceof File) {
          const bitmap = await createImageBitmap(photo).catch(() => null);
          if (!bitmap) {
            if (!request.signal.aborted) setError('이미지를 열 수 없습니다.');
            return;
          }
          try {
            if (request.signal.aborted) return;
            image = document.createElement('canvas');
            drawScreenshot(image, bitmap);
          } finally {
            bitmap.close();
          }
        } else {
          image = photo;
        }
        let blob = await encodeImage(image, 'image/png');
        if (request.signal.aborted) return;
        if (blob.size > MAX_FILE_BYTES) blob = await encodeImage(image, 'image/jpeg');
        if (request.signal.aborted) return;
        if (blob.size > MAX_FILE_BYTES) {
          setError('전송할 이미지가 너무 큽니다. 필요한 영역만 잘라 다시 선택해 주세요.');
          return;
        }
        data.set('image', blob, blob.type === 'image/png' ? 'screenshot.png' : 'screenshot.jpg');
      }
      if (request.signal.aborted) return;
      if (accountPhoto) {
        data.set('provider', 'openrouter');
        data.set('openRouterPhotoConsent', 'true');
      }
      const prepared = csrf ? await csrf : undefined;
      if (request.signal.aborted) return;
      if (prepared && 'error' in prepared) throw prepared.error;
      const draft = await api<Draft>('/campaigns/extract', {
        method: 'POST', body: data, signal: request.signal,
      }, prepared?.token);
      if (!request.signal.aborted) {
        const image = data.get('image');
        const photoInput = image instanceof File ? { image, referenceDate: String(data.get('referenceDate') ?? '') } : undefined;
        onDraft(draft, 'cloud', accountPhoto ? undefined : photoInput);
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else if (accountPhoto && cause instanceof ApiError && cause.status === 412) {
        setRouter(current => ({ ...current, connected: false }));
        setImageReady(false);
        onRouterDisconnected();
        setConnectionError('OpenRouter 연결이 만료되었습니다. 다시 연결해 주세요.');
      } else if (cause instanceof ApiError && cause.status === 429) {
        setError(accountPhoto ? 'OpenRouter 무료 사용 한도에 도달했습니다. 나중에 다시 시도해 주세요.'
          : unavailableMessages.quota_exhausted);
      }
      else {
        if (mode === 'photo' && cause instanceof ApiError && cause.status === 502) {
          const image = data.get('image');
          if (image instanceof File) setRetryImage(image);
        }
        setError(errorMessage(cause));
      }
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setBusy(false);
      // Local image failures can leave the concurrent token request in flight.
      if (csrf) request.abort();
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (mode === 'text') {
      if (!String(data.get('text') ?? '').trim()) {
        setError('분석할 문자를 입력해 주세요.');
        return;
      }
      void extract(data);
    } else if (mode === 'image' && imageReady && canvas.current) {
      void extract(data, canvas.current);
    }
  }

  function selectMode(next: typeof mode) {
    if (mode === next) return;
    setImageReady(false);
    setRetryImage(null);
    if (mode === 'device') setAvailability('checking');
    setMode(next);
    setError('');
  }

  const tabs = (
    <div className="view-switch extraction-tabs" aria-label="분석 입력 종류">
      <button type="button" aria-pressed={mode === 'photo'} disabled={busy || connecting}
        onClick={() => selectMode('photo')}>사진</button>
      <button type="button" aria-pressed={mode === 'image'} disabled={busy || connecting}
        onClick={() => selectMode('image')}>사진 가리기</button>
      <button type="button" aria-pressed={mode === 'text'} disabled={busy || connecting}
        onClick={() => selectMode('text')}>텍스트</button>
      <button type="button" aria-pressed={mode === 'device'} disabled={busy || connecting}
        onClick={() => selectMode('device')}>기기에서 분석</button>
    </div>
  );

  if (mode === 'device') {
    return (
      <section className="panel" aria-labelledby="extraction-title">
        <h2 id="extraction-title">AI로 등록 초안 만들기</h2>
        {tabs}
        <form onSubmit={(event) => {
          event.preventDefault();
          const source = String(new FormData(event.currentTarget).get('text') ?? '');
          if (source.length > MAX_DEVICE_SOURCE_LENGTH) {
            setError('안내문이 6,000자를 넘습니다. 내용을 확인한 뒤 직접 등록할 수 있습니다.');
            return;
          }
          const draft = deviceDraft(source);
          if (draft) onDraft(draft, 'device');
          else setError('확실한 날짜를 찾지 못했습니다. 직접 등록하거나 텍스트 탭에서 서버 분석을 선택할 수 있습니다.');
        }}>
          <div className="extraction-fields">
            <label>문자 내용
              <textarea name="text" rows={5} required
                placeholder="체험단 안내를 붙여넣어 주세요." onChange={() => setError('')} />
            </label>
            <p className="muted">기기에서 연도가 있는 방문일, 리뷰 마감일, 재지원 가능일을 찾아요. 입력한 문자는 전송하지 않아요.</p>
            {error && <p role="alert" className="error">{error}</p>}
          </div>
          <div className="actions">
            <button className="primary">기기에서 초안 만들기</button>
            <button type="button" onClick={onManual}>직접 등록</button>
            <button type="button" onClick={onCancel}>취소</button>
          </div>
        </form>
      </section>
    );
  }

  if (!ready) {
    return (
      <section className="panel" aria-labelledby="extraction-title">
        <h2 id="extraction-title">AI로 등록 초안 만들기</h2>
        {tabs}
        {accountControls}
        {availability === 'checking' ? <p role="status">AI 분석 가능 여부 확인 중…</p>
          : availability !== 'ready' && <p role="alert" className="error">{unavailableMessages[availability]}</p>}
        {accountPhoto && availability === 'ready' && <button type="button" onClick={() => setUseRouter(false)}>
          기본 사진 분석 선택
        </button>}
        <div className="actions">
          {availability === 'failed' && <button type="button" onClick={() => {
            setAvailability('checking');
            setAttempt(value => value + 1);
          }}>다시 확인</button>}
          <button type="button" onClick={onManual}>직접 등록</button>
          <button type="button" onClick={onCancel}>취소</button>
        </div>
      </section>
    );
  }

  return (
    <section className="panel" aria-labelledby="extraction-title">
      <h2 id="extraction-title">AI로 등록 초안 만들기</h2>
      {tabs}
      {accountControls}
      <form onSubmit={submit}>
        <div className="extraction-fields">
          {mode === 'photo' ? <>
            <p id="photo-send-note" className="muted">선택한 사진은 바로 {accountPhoto ? 'OpenRouter' : 'OpenAI'}로 전송됩니다. 개인정보를 가리려면 ‘사진 가리기’를 선택하세요.</p>
            <label>사진 선택하고 분석
              <input type="file" accept="image/png,image/jpeg" disabled={busy || connecting} aria-describedby="photo-send-note"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (!file) return;
                  setRetryImage(null);
                  if (validImage(file)) void extract(new FormData(), file);
                  else setError('5MB 이하의 PNG 또는 JPEG를 선택해 주세요.');
                }} />
            </label>
            {busy && <p role="status">사진 분석 중…</p>}
          </> : mode === 'text' ? <label>문자 내용
            <textarea name="text" rows={5} maxLength={6000} required readOnly={busy}
              placeholder="체험단 안내를 붙여넣고 개인정보를 지워 주세요." />
          </label> : <ScreenshotEditor canvasRef={canvas} ready={imageReady} onReady={setImageReady} busy={busy} />}
          {mode !== 'photo' && <>
            <label>메시지 작성일 (선택)
              <input name="referenceDate" type="date" min="1000-01-01" max="9999-12-31" readOnly={busy} />
            </label>
            <p className="muted">작성일은 ‘내일’ 같은 표현의 기준으로 사용합니다. 입력한 내용은 분석을 위해 {accountPhoto ? 'OpenRouter' : 'OpenAI'}로 전송됩니다.</p>
          </>}
          {error && <p role="alert" className="error">{error}</p>}
        </div>
        <div className="actions">
          {retryImage && <button type="button" className="primary" disabled={busy || connecting} onClick={() => {
            const data = new FormData();
            data.set('image', retryImage);
            void extract(data);
          }}>사진 분석 다시 시도</button>}
          {mode !== 'photo' && <button className="primary" disabled={busy || connecting || (mode === 'image' && !imageReady)}>
            {busy ? '분석 중…' : '분석하고 검토하기'}
          </button>}
          <button type="button" onClick={() => leave(onManual)}>직접 등록</button>
          <button type="button" onClick={() => leave(onCancel)}>취소</button>
        </div>
      </form>
    </section>
  );
}
