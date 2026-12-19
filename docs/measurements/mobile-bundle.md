# 모바일 초기 JavaScript 지연 로딩

비로그인 진입에서도 전체 대시보드와 보조 화면을 정적으로 받았다. 세션 확인 뒤에 대시보드를 받고 일정·통계·계정·AI 추출은 처음 선택할 때 코드가 내려오게 분리했다. 수동 등록 화면은 대시보드 초기 경로에 둔다. 일정의 번들이 끊겨도 탭 전환과 작성 화면이 유지되게 오류 경계를 분리했다.

| 390×844 Chromium, gzip JavaScript 본문 | 정적 로딩 | 지연 로딩 |
| --- | ---: | ---: |
| 콜드 로그인 | 76,421B / 1요청 | 70,760B / 1요청 |
| 인증 상태의 콜드 체험단 화면 | 76,421B / 1요청 | 74,793B / 2요청 |
| 일정 첫 진입 추가 | 0B | 2,631B |
| 같은 페이지의 일정 재진입 추가 | 0B | 0B |
| 기본·일정·통계·계정을 모두 연 누적 | 76,421B / 1요청 | 79,651B / 6요청 |
| 모든 탭 이후 AI 추출의 추가 | 0B | 2,325B |

로그인 첫 화면 gzip JS 5,661B(7.4%) 감소. 인증된 첫 화면은 1,628B(2.1%) 감소하고 요청 한 건이 늘었다. 모든 탭 방문 시에는 3,230B가 늘었다. 고정 3회에서 같은 결과를 확인했고, 일정 탭에서 청크 차단을 주입했을 때 오류 영역만 표시되고 체험단에 입력하던 이름이 남았다. 등록·직접 입력 전환도 검증했다.

Node 24 Linux·Vite 8.4.3으로 동일 잠금 파일에서 생산 빌드를 만들었다. 로컬 HTTP 서버가 실제로 응답한 gzip JavaScript 본문만 집계하며 API는 합성 응답, 서비스 워커는 이 비교에서 차단했다. 별도의 실제 MySQL·Chromium 등록 및 PWA 브라우저 검증은 서비스 워커를 사용한다. 실사용 로딩 시간과 CSS·이미지 전송량은 미측정이다. CI는 콜드 로그인 JavaScript 예산 72,000B, 최초 지연 로딩, 재진입 재다운로드 0B와 청크 실패 경로를 검사한다.

```sh
# 고정 기준선 e9cd0d3에서 생산 빌드를 만든 뒤
BROWSER_EXECUTABLE=/usr/bin/google-chrome node frontend/scripts/mobile-bundle.mjs eager /path/to/eager-dist
# 개선 후 생산 빌드를 만든 뒤
BROWSER_EXECUTABLE=/usr/bin/google-chrome node frontend/scripts/mobile-bundle.mjs split frontend/dist
```

[수용 기준](mobile-bundle-plan.md) · [브라우저 실측 JSONL](evidence/mobile-bundle.jsonl)
