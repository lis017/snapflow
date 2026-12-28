# OpenRouter 계정 기반 블로그 초안

[Issue #89](https://github.com/lis017/snapflow/issues/89)의 기능 작업이다. 난이도 L, 2026-12-28 17:26:50 KST에 착수했다. 기준은 원격 `main`의 `b3881260b730b7a5b16da6232823bd7496219adf`다.

기존 블로그 초안은 앱 OpenAI 키와 사진 추출 할당량을 사용한다. OpenRouter 모드를 켜면 카드에서 로그인 사용자의 계정을 공식 OAuth PKCE S256으로 연결한다. 검증된 state는 계정과 HTTP 세션에 묶여 5분 안에 한 번 교환할 수 있다. 키는 서버 세션에 최대 30분간 보관하며, 연결을 해제하면 다음 초안 요청부터 차단한다. 공급자 측 키 폐기는 카드의 관리 링크에서 할 수 있다. 다중 인스턴스에서 같은 세션을 유지하는 배치는 이번 범위 밖이다.

텍스트 초안은 `openrouter/free`로만 보내고 요청·입력·출력의 가격 상한을 각각 0으로 설정한다. 로그인, 세션 쿠키와 CSRF를 기존 인증 체계가 처리한다. 네트워크 클라이언트는 3xx를 실패로 처리한다. 기존 블로그 기능 플래그가 꺼져 있으면 두 모드 모두 비활성이다. OpenRouter 모드는 별도 기본 비활성 설정이다. 활성 구성에는 `BLOG_DRAFT_ENABLED=true`, `BLOG_OPENROUTER_ENABLED=true`, `SESSION_COOKIE_SECURE=true`, `BLOG_OPENROUTER_CALLBACK_URL=https://<canonical-host>/api/campaigns/blog-draft/openrouter/callback`이 필요하다.

- [OAuth PKCE](https://openrouter.ai/docs/guides/overview/auth/oauth)
- [무료 라우터](https://openrouter.ai/docs/guides/routing/routers/free-router)
- [공급자 가격 상한](https://openrouter.ai/docs/guides/routing/provider-selection)

## 재현

저장소 루트에서 `node scripts/verify.mjs`를 실행한다. 대상 HTTP 확인은 백엔드 디렉터리에서 다음 명령으로 재현한다.

```sh
./mvnw -Dtest=BlogOpenRouterFlowTests,BlogDraftFlowTests test
```

390px 모바일 수용 확인은 프런트엔드 빌드 후 `BROWSER_EXECUTABLE`에 설치 Chrome의 절대 경로를 설정하고 같은 명령에 `-Dsnapflow.blogDraft.browser=true`를 붙인다. 브라우저의 승인 이동은 자동화에서 가로채며 공급자 요청은 127.0.0.1의 HTTP fixture가 처리한다. 프런트엔드 테스트는 화면 폭, 연결과 해제, 초안 편집, DOM·웹 저장소에서 합성 키 미노출을 확인한다. 서버 테스트는 계정·세션·CSRF·재사용·만료와 HTTP 리디렉션 차단, 공급자 오류·한도·재연결, 가격 상한과 공유 쿼터 격리를 확인한다.

기준 후보의 기존 블로그 HTTP 합성 검증에서는 공급자 시도 5건으로 계정 공유 한도를 소모했다. 새 모드의 대표 사례는 OpenRouter 교환 1건과 생성 1건을 처리했고, 해제 후 추가 공급자 호출 0건과 공유 추출 상태 `ready`를 확인했다. 기존 블로그 합성 HTTP 및 모바일 회귀도 실행한다. 공개 모델 호출, 실제 사용자 승인, 운영 배포·사용량·초안 품질은 측정 범위 밖이다.
