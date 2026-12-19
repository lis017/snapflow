# React 알림 문의 응답 순서와 화면 수명주기

[사전 수용 기준](react-inquiry-lifecycle-plan.md) · [Chromium 24개 결과](evidence/react-inquiry-lifecycle.jsonl)

| 모바일 브라우저 수용 조건 | 개선 전 | 개선 후 |
| --- | ---: | ---: |
| 다른 탭으로 이동한 뒤 이전 요청의 401이 와도 로그인 유지 | 0/3 | 3/3 |
| 문의를 닫았다 열었을 때 이전 응답이 화면에 나타나지 않음 | 0/3 | 3/3 |
| 새 종류를 선택하면 마지막 요청만 표시 | 0/3 | 3/3 |
| 현재 요청의 401은 기존과 같이 로그인 화면으로 이동 | 3/3 | 3/3 |
| 전체 | 3/12 | 12/12 |

탭이 바뀌어도 체험단 카드 DOM은 숨긴 상태로 남았다. 요청 종류와 컴포넌트 수명만 보더라도 숨긴 카드의 401이 다른 탭의 로그인까지 닫을 수 있었다. 활성 탭과 문의 열림 여부에 요청 수명을 연결하고, 종류 변경 때 이전 브라우저 요청을 취소했다. 성공·실패 반영 시에는 signal을 확인하고 완료 단계는 여전히 소유권이 있는 요청만 화면의 대기 상태를 해제하도록 했다.

같은 React 앱을 Chrome 390×844로 실행했다. Playwright가 API의 정상 응답과 401을 정한 순서로 재생했다. 응답·취소 순서를 확인한 실험이며 서버 처리량, 실제 세션 장애율과 시간 단축은 미측정이다.

```sh
cd frontend
npm ci
npm run dev -- --host 127.0.0.1 --port 4542 --strictPort
# 다른 셸
SMOKE_BASE_URL=http://127.0.0.1:4542/ BROWSER_EXECUTABLE=/usr/bin/google-chrome node scripts/inquiry-lifecycle.mjs guarded
```

[React Effect 취소와 늦은 응답](https://react.dev/learn/synchronizing-with-effects)
