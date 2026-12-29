export const statusLabels = {
  APPLIED: '신청',
  SELECTED: '선정',
  VISITED: '방문',
  REVIEW_COMPLETED: '리뷰 완료',
} as const;

export type Status = keyof typeof statusLabels;
export type CampaignInput = {
  name: string;
  status: Status;
  visitDate: string | null;
  reviewDueDate: string | null;
  reapplyDate: string | null;
};
export type Campaign = CampaignInput & { id: number; version?: number; editTag?: string };
export type DraftField<T = string> = { value: T | null; evidence: string | null };
export type Draft = {
  name: DraftField;
  status: DraftField<Status>;
  visitDate: DraftField;
  reviewDueDate: DraftField;
  reapplyDate: DraftField;
};
export const eventLabels = { VISIT: '방문', REVIEW: '리뷰 마감', REAPPLY: '재지원 가능' } as const;
export type ScheduleEntry = {
  campaignId: number;
  campaignName: string;
  status: Status;
  type: keyof typeof eventLabels;
  date: string;
};

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type CsrfToken = { headerName: string; token: string };

export async function requestCsrf(signal?: AbortSignal): Promise<CsrfToken> {
  const csrf = await api<CsrfToken>('/auth/csrf', { signal });
  if (typeof csrf?.headerName !== 'string' || !csrf.headerName ||
      typeof csrf.token !== 'string' || !csrf.token) {
    throw new Error('Invalid CSRF response');
  }
  return csrf;
}

export async function api<T>(path: string, options: RequestInit = {}, preparedCsrf?: CsrfToken): Promise<T> {
  const headers = new Headers(options.headers);
  const method = options.method ?? 'GET';
  if (method !== 'GET') {
    const csrf = preparedCsrf ?? await requestCsrf();
    headers.set(csrf.headerName, csrf.token);
    if (typeof options.body === 'string') {
      headers.set('Content-Type', 'application/json');
    }
  }

  const response = await fetch('/api' + path, { ...options, headers });
  if (!response.ok) {
    const messages: Record<number, string> = {
      400: '입력값을 확인해 주세요.',
      401: '로그인이 필요합니다.',
      403: '요청을 확인할 수 없습니다. 다시 시도해 주세요.',
      404: '항목을 찾을 수 없습니다.',
      409: '이미 사용 중인 이메일입니다.',
      413: '이미지가 너무 큽니다. 작은 파일로 다시 시도해 주세요.',
      415: 'PNG 또는 JPEG 이미지를 사용해 주세요.',
      422: '이 입력에서 초안을 만들 수 없습니다. 직접 등록할 수 있습니다.',
      502: '분석에 실패했습니다. 다시 시도하거나 직접 등록해 주세요.',
      503: 'AI 분석이 현재 비활성화되어 있습니다. 직접 등록할 수 있습니다.',
    };
    throw new ApiError(response.status, messages[response.status] ?? '요청을 처리할 수 없습니다.');
  }
  if (response.status === 204 || response.headers.get('Content-Length') === '0') {
    return undefined as T;
  }
  const body = await response.text();
  return body ? JSON.parse(body) as T : undefined as T;
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : '서버에 연결할 수 없습니다. 다시 시도해 주세요.';
}
