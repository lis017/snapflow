import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from './api';

type Fact = { value: string | number | null; state: 'SUPPORTED' | 'MISSING' | 'CONFLICT' | 'REVIEW'; evidence: { quote: string }[] };
type Compared = { number: number; name: string; costWon: Fact; deadline: Fact; requirement: Fact };
type Offer = { name: string; source: string };

const sourceLimit = 2400;
const empty = () => ({ name: '', source: '' });

const unresolvedLabels = {
  MISSING: '확인 필요',
  CONFLICT: '서로 다른 조건 확인 필요',
  REVIEW: '원문 확인 필요',
} as const;

function FactValue({ fact, currency = false }: { fact: Fact; currency?: boolean }) {
  const value = currency ? Number(fact.value).toLocaleString('ko-KR') + '원' : String(fact.value);
  const label = fact.state === 'SUPPORTED' ? value : unresolvedLabels[fact.state];
  return <>{label}{fact.evidence.map(({ quote }) => <small key={quote}> · {quote}</small>)}</>;
}

export function OfferComparison({ onSignedOut }: { onSignedOut: () => void }) {
  const [offers, setOffers] = useState<Offer[]>(() => [empty(), empty()]);
  const [busy, setBusy] = useState(false);
  const tooLong = offers.some(offer => offer.source.length > sourceLimit);
  const [result, setResult] = useState<Compared[] | null>(null);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  function revise(value: Offer[]) {
    request.current?.abort();
    setBusy(false);
    setOffers(value);
    setResult(null);
    setError('');
  }

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (tooLong) return;
    const invalidIndex = offers.findIndex(({ name, source }) => !name.trim() || !source.trim());
    if (invalidIndex !== -1) {
      const field = !offers[invalidIndex].name.trim() ? '이름' : '공지 내용';
      setError(`공지 ${invalidIndex + 1}의 ${field}을 공백만으로 입력할 수 없습니다.`);
      return;
    }
    const active = new AbortController();
    request.current?.abort();
    request.current = active;
    setBusy(true);
    setResult(null);
    setError('');
    try {
      const data = await api<{ offers: Compared[] }>('/campaigns/offer-comparison', {
        method: 'POST', body: JSON.stringify({ offers }), signal: active.signal,
      });
      if (!active.signal.aborted) setResult(data.offers);
    } catch (cause) {
      if (active.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else setError(cause instanceof ApiError && cause.status === 429
        ? '비교 요청이 많습니다. 잠시 후 다시 시도해 주세요.' : errorMessage(cause));
    } finally {
      if (!active.signal.aborted) setBusy(false);
    }
  }

  return <details className="panel">
    <summary>체험단 공지 비교</summary>
    <form onSubmit={(event) => { void compare(event); }}>
      <p>공지 2~4개를 붙여 넣으세요. 본인 부담금, 신청 마감일, 참여 조건이 명시된 줄을 비교합니다.</p>
      {offers.map((offer, index) => <fieldset key={index}>
        <legend>공지 {index + 1}</legend>
        <label htmlFor={`offer-name-${index}`}>이름</label>
        <input id={`offer-name-${index}`} required maxLength={120} value={offer.name}
          onChange={(event) => revise(offers.map((item, pos) => pos === index ? { ...item, name: event.target.value } : item))} />
        <label htmlFor={`offer-source-${index}`}>공지 내용</label>
        <textarea id={`offer-source-${index}`} required value={offer.source}
          aria-invalid={offer.source.length > sourceLimit}
          aria-describedby={offer.source.length > sourceLimit ? `offer-length-${index}` : undefined}
          onChange={(event) => revise(offers.map((item, pos) => pos === index ? { ...item, source: event.target.value } : item))} />
        {offer.source.length > sourceLimit && <p id={`offer-length-${index}`} role="alert">
          공지 전체가 2,400자를 넘습니다. 비교할 공지 내용을 확인해 줄여 주세요.
        </p>}
        {index >= 2 && <button type="button" onClick={() => revise(offers.filter((_, pos) => pos !== index))}>공지 {index + 1} 제거</button>}
      </fieldset>)}
      {offers.length < 4 && <button type="button" onClick={() => revise([...offers, empty()])}>공지 추가</button>}
      <button type="submit" disabled={busy || tooLong}>{busy ? '비교 중…' : '공지 비교'}</button>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    {result && <section aria-label="공지 비교 결과">
      <p role="status">공지 {result.length}개 비교 결과</p>
      <p className="muted">근거가 표시된 항목을 원문과 대조해 주세요.</p>
      {result.map((item) => <article key={item.number}>
        <h3>{item.name}</h3>
        <dl>
          <dt>본인 부담금</dt><dd><FactValue fact={item.costWon} currency /></dd>
          <dt>신청 마감일</dt><dd><FactValue fact={item.deadline} /></dd>
          <dt>참여 조건</dt><dd><FactValue fact={item.requirement} /></dd>
        </dl>
      </article>)}
    </section>}
  </details>;
}
