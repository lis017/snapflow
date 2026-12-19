# Sentry 지연 화면 장애 추적

React 오류 경계가 일정·통계 청크 실패를 가렸지만 같은 장애를 운영에서 구분할 전송 기록은 없었다. 화면의 오류 경계에서만 수집을 시작한다. 활성화는 Vite의 공개 DSN과 정해진 릴리스 문자열 두 값을 필요로 한다. 브라우저 SDK는 최초 관측할 오류가 난 뒤 지연 로드한다.

| 고정된 모바일 브라우저 시나리오 3회 | 기존 UI | Sentry 연결 |
| --- | ---: | ---: |
| 일정 중복·통계 실패의 정규화된 화면 사건 | 0/6 | 6/6 |
| 같은 일정 오류의 추가 전송 | 해당 없음 | 0/3 |
| 오류 뒤 미저장 값 유지 | 9/9 | 9/9 |
| 합성 개인정보 표식이 포함된 Sentry envelope | 해당 없음 | 0/6 |

공식 Sentry Browser SDK 11.28.0의 HTTP envelope를 Chromium에서 가로채 응답을 고정했다. 503을 반환하는 별도 3회에서 전송 시도 6건과 UI 입력 유지 9/9를 확인했다. 503 시도는 서버 저장 성공으로 집계하지 않는다. 사용자·요청·breadcrumb 등 원본 이벤트는 명시적 허용 목록으로 치환한다. 원본 예외 메시지는 고정 문구로, 스택은 같은 출처의 정적 JS 파일 경로와 행·열 번호로 제한한다. 릴리스와 유한한 화면 키를 남기고, 화면별 30초 중복 억제를 적용한다. 이 정책은 같은 화면의 다른 오류도 제한 시간 동안 억제할 수 있다.

Sentry SaaS를 사용하지 않은 재생으로 서버 측 이슈 생성, 중앙 알림, 소스맵 매핑과 운영 MTTR은 미측정이다. 실제 호스팅 DSN을 넣어 기능을 켤 때는 별도의 운영 설정이 필요하다.

```sh
# 공개 기준선 6f54ec6의 생산 빌드
BROWSER_EXECUTABLE=/usr/bin/google-chrome node frontend/scripts/sentry-screen.mjs baseline frontend/dist
# 브라우저 테스트용 대역 DSN으로 생산 빌드
(cd frontend && VITE_SENTRY_DSN=http://fixture@127.0.0.1:18463/42 VITE_SENTRY_RELEASE=snapflow-local-observation npm run build)
BROWSER_EXECUTABLE=/usr/bin/google-chrome node frontend/scripts/sentry-screen.mjs sentry frontend/dist
BROWSER_EXECUTABLE=/usr/bin/google-chrome node frontend/scripts/sentry-screen.mjs unavailable frontend/dist
node --test frontend/scripts/sentry-policy.test.mjs
```

[고정 시나리오별 실측](evidence/sentry-screen.jsonl) · [Sentry beforeSend 옵션](https://docs.sentry.io/platforms/javascript/configuration/options/#beforeSend)
