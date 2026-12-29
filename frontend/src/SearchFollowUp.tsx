import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api } from './api';

export const toolLabels = { compare: '후보 조건 비교', place: '지도에서 장소 찾기', reservation: '예약 가능 시간 확인' };
export type FollowUpTool = keyof typeof toolLabels;

type Result =
  | { tool: 'compare'; criterion: string; candidates: { name: string; evidence: string }[] }
  | { tool: 'place'; name: string; address: string; mapUrl: string }
  | { tool: 'reservation'; status: 'available' | 'unavailable' | 'unconfigured' | 'invalid_date' | 'unconfirmed' | 'consent_required' | 'no_slots';
      zone: string | null; asOf: string | null; slots: { start: string; expiresAt: string }[] };

const reservationMessages = {
  invalid_date: '오늘부터 90일 안의 날짜를 선택해 주세요.',
  unconfigured: '예약 공급자가 연결되지 않아 가능 시간을 확인할 수 없습니다.',
  unavailable: '예약 정보를 가져오지 못했습니다. 잠시 뒤 다시 확인해 주세요.',
  unconfirmed: '이 조건에서 예약 가능한 시간을 확인하지 못했습니다.',
  no_slots: '공급자 조회 결과, 이 조건의 예약 가능 시간이 없습니다.',
  consent_required: '예약 공급자에 조회 조건을 전달하려면 동의해 주세요.',
};

export function SearchFollowUp({ suggested, onSignedOut }: { suggested?: FollowUpTool; onSignedOut: () => void }) {
  const [tool, setTool] = useState<FollowUpTool>(suggested ?? 'compare');
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const resultStart = useRef(0);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => () => active.current?.abort(), []);

  const showingSlots = result?.tool === 'reservation' && result.status === 'available';
  useEffect(() => {
    if (!showingSlots) return;
    const timer = window.setInterval(() => setElapsed(performance.now() - resultStart.current), 1000);
    return () => window.clearInterval(timer);
  }, [showingSlots]);

  function clearResult() {
    setResult(undefined);
    setError('');
  }

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => (fields.get(name)?.toString() ?? '').trim();
    const place = { name: value('placeName'), address: value('address') };
    const args = tool === 'compare'
      ? { criterion: value('criterion'), candidates: [
          { name: value('name1'), evidence: value('evidence1') },
          { name: value('name2'), evidence: value('evidence2') },
        ] }
      : tool === 'place' ? place : { ...place, date: value('date'), partySize: Number(value('partySize')), consent: fields.has('reservationConsent') };
    const request = new AbortController();
    active.current = request;
    const start = performance.now();
    setBusy(true);
    clearResult();
    try {
      const response = await api<Result>('/campaigns/search-answer/follow-up', {
        method: 'POST',
        body: JSON.stringify({ tool, arguments: args }),
        signal: request.signal,
      });
      if (!request.signal.aborted) {
        resultStart.current = start;
        setElapsed(performance.now() - start);
        setResult(response);
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSignedOut();
      else if (cause instanceof ApiError && cause.status === 400) setError('비교·장소에 필요한 정보를 확인해 주세요.');
      else setError('요청을 처리하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      if (active.current === request) active.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }

  const asOf = result?.tool === 'reservation' && result.asOf ? Date.parse(result.asOf) : NaN;
  const liveSlots = result?.tool === 'reservation'
    ? result.slots.filter(slot => Date.parse(slot.expiresAt) - asOf > elapsed)
    : [];
  return <details className="panel" open={suggested ? true : undefined}>
    <summary>비교·장소·예약 확인</summary>
    <form onSubmit={event => { void run(event); }} onChange={clearResult}>
      <fieldset disabled={busy}>
        <label>확인할 항목
          <select value={tool} onChange={event => setTool(event.target.value as FollowUpTool)}>
            <option value="compare">{toolLabels.compare}</option>
            <option value="place">{toolLabels.place}</option>
            <option value="reservation">{toolLabels.reservation}</option>
          </select>
        </label>
        {tool === 'compare' ? <>
          <label>비교 항목<input name="criterion" placeholder="예: 제공 내역" maxLength={80} required /></label>
          <label>첫 후보 이름<input name="name1" maxLength={80} required /></label>
          <label>첫 후보 자료<textarea name="evidence1" maxLength={500} required /></label>
          <label>두 번째 후보 이름<input name="name2" maxLength={80} required /></label>
          <label>두 번째 후보 자료<textarea name="evidence2" maxLength={500} required /></label>
        </> : <>
          <label>장소 이름<input name="placeName" maxLength={80} required /></label>
          <label>주소 또는 지역<input name="address" maxLength={150} required /></label>
          {tool === 'reservation' && <>
            <label>방문 날짜<input type="date" name="date" required /></label>
            <label>방문 인원<input type="number" name="partySize" min={1} max={20} defaultValue={2} required /></label>
            <label><input type="checkbox" name="reservationConsent" /> 연결된 예약 공급자에 장소·날짜·인원 전달에 동의합니다.</label>
          </>}
        </>}
        <button type="submit">{toolLabels[tool]}</button>
      </fieldset>
    </form>
    {busy && <p role="status">확인 중…</p>}
    {error && <p role="alert">{error}</p>}
    {result?.tool === 'compare' && <section aria-label="입력 자료 비교">
      <p>{result.criterion} · 입력한 자료</p>
      <dl>{result.candidates.map(candidate => <div key={candidate.name}>
        <dt>{candidate.name}</dt><dd>{candidate.evidence}</dd>
      </div>)}</dl>
    </section>}
    {result?.tool === 'place' && <section aria-label="장소 확인">
      <p>{result.name} · {result.address}</p>
      <a href={result.mapUrl} target="_blank" rel="noreferrer">네이버 지도에서 검색 결과 열기</a>
    </section>}
    {result?.tool === 'reservation' && <section aria-label="예약 조회 결과">
      {result.status === 'available' ? liveSlots.length > 0 ? <>
        <p role="status">조회 시점의 예약 가능 시간 · {result.zone}</p>
        <ul>{liveSlots.map(slot => <li key={slot.start}>{slot.start.slice(0, 16).replace('T', ' ')}</li>)}</ul>
      </> : <p role="status">조회한 시간이 만료되었습니다. 다시 확인해 주세요.</p>
        : <p role="status">{reservationMessages[result.status]}</p>}
    </section>}
  </details>;
}