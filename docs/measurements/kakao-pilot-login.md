# 파일럿 피드백 후속 · 카카오 로그인 연결

[기존 피드백 #3](https://github.com/lis017/snapflow/issues/3)과 [첫 설정 PR #4](https://github.com/lis017/snapflow/pull/4)의 후속이다. 실제 파일럿 사용자 피드백에서 간편 로그인은 본인의 카카오 계정으로 들어오는 흐름을 의미했다.

## 판단 근거

- 일회성 연결 링크를 통해 카카오가 반환한 앱 사용자 ID를 기존 SnapFlow 계정 ID에 저장한다. 카카오 이메일과 프로필을 요청하지 않고, 이메일 일치로 계정을 합치거나 새 계정을 만들지 않는다. 캠페인·일정의 소유자 ID를 수정하지 않는다.
- 처음 연결할 때 카카오 재인증을 요청한다. Spring Security가 인가 코드와 state를 검증하며, 연결 권한과 기기 유지 선택은 해당 state에 묶는다. 초대 소진과 신규 연결은 같은 트랜잭션에서 처리하므로 이미 연결된 ID와 충돌하면 초대가 소진되지 않는다.
- 30일 유지에는 기존 SnapFlow 기기 토큰을 재사용한다. 카카오 액세스·리프레시 토큰은 콜백 외에 저장하지 않는다. SnapFlow 로그아웃은 SnapFlow 기기 토큰을 폐기한다. 카카오 자체 세션의 로그아웃과는 별개다.
- 기존 비밀번호 로그인과 일회성 본인 계정 설정은 복구 경로로 유지한다. 파일럿의 공개 가입은 허용하지 않는다.

## 전후 검증

| 동일 390px Chromium · 같은 화면 대역 | 기존 | 변경 후 |
| --- | ---: | ---: |
| 일반 로그인 화면 카카오 버튼 | 0 | 1 |
| 처음 카카오 계정 연결 시 SnapFlow 이메일·비밀번호 입력 칸 | 2 (기존 비밀번호 로그인) | 0 |

기존 공개 HTTPS에서는 카카오 로그인 시작 경로가 401이었다. 변경 후 브라우저 실험에서 카카오 버튼, 인증 시작 POST, 로그인 유지 선택, 연결 코드가 외부 이동 URL에 남지 않는지 확인했다. Java 통합 테스트는 카카오 계약을 재현한 로컬 HTTP 서버에서 인가 코드 교환부터 기존 캠페인 ID와 일정 1건 유지, 기기 쿠키로 재접속 200, 로그아웃 뒤 401, 미연결 계정·잘못된 state·취소·초대 재사용·ID 충돌을 확인한다. 운영 카카오 앱과 사용자 본인 기기 검증은 별도 항목이다.

```sh
sh backend/mvnw -f backend/pom.xml -B --no-transfer-progress -Dtest=KakaoPilotLoginTests,PilotAccountTests test
node scripts/verify.mjs
# 로컬 Vite를 127.0.0.1:4561로 띄운 뒤 실행한다.
SMOKE_BASE_URL=http://127.0.0.1:4561/ node frontend/scripts/kakao-login-smoke.mjs candidate
```

## 운영 활성화

1. 카카오디벨로퍼스에서 카카오 로그인을 활성화하고 앱 REST API 키에 `https://web--snapflow-pilot--jlfyxd8gbwkl.code.run/login/oauth2/code/kakao`를 등록한다. 공개 프로필과 이메일 동의항목을 요구하지 않는다.
2. Northflank의 기존 서비스 비밀 환경에 `KAKAO_CLIENT_ID`, `KAKAO_CLIENT_SECRET`, `KAKAO_REDIRECT_URI`를 넣는다. 세 값이 비어 있으면 카카오 버튼과 인증 시작을 비활성화한다.
3. 연결 대상 계정 ID를 확인하고 `PILOT_CLAIM_ACCOUNT_ID`, `PILOT_CLAIM_SHA256`, `PILOT_CLAIM_EXPIRES_AT`을 설정한다. 원문 초대는 `/#kakao-link=<초대 코드>`로 대상 사용자에게 비공개로 전달한다. 이전 초대가 소진됐으면 새 코드를 발급한다.
4. 실제 카카오 동의와 콜백을 검증하고 기존 일정·자동 로그인·로그아웃을 확인한다. 본인 계정 연결은 사용자만 직접 완료할 수 있다.

[카카오 로그인 설정](https://developers.kakao.com/docs/ko/kakaologin/prerequisite) · [공식 로그인 버튼 리소스](https://developers.kakao.com/tool/resource/login) · [전후 로그](evidence/kakao-pilot-login.jsonl)

## 운영 검증

기존 Northflank 무료 서비스에 배포하고 MySQL V11 적용을 확인했다. 공개 HTTPS에서 유효한 초대 시작 204, 잘못된 초대 404, 카카오 인가 및 실제 카카오계정 로그인 화면으로 이동 302를 확인했다. 운영 URL에서 취소 콜백을 입력한 경우 SnapFlow 세션이 생성되지 않았고 계정 조회는 401이었다. 기존 계정 로그인과 기기 쿠키만 이용한 일정 조회는 각각 204·200, 로그아웃 뒤 접근은 401로 확인했다. 사용자 본인 카카오 연동은 일회용 연결 링크를 전달한 뒤 직접 확인한다.

## 초기 로그인 설정 조회 실패 복구

2026-12-23 18:22 KST 착수. 소규모 프런트엔드 신뢰성 개선이며, 기존 [파일럿 첫 로그인 요청](https://github.com/lis017/snapflow/issues/3)의 첫 진입을 검토하다 확인했다. 파일럿이 이 오류를 직접 신고했거나 운영에서 발생했다는 확인은 없다.

로그인 화면은 카카오 로그인 지원 여부를 `GET /api/auth/options`로 읽는다. 기존 화면은 조회 실패를 무시해 일반 로그인에서는 카카오 버튼을 숨기고, 초대 링크에서는 카카오 연결 기능이 비활성화됐다고 표시했다. 후보는 조회 중·실패·검증된 응답 성공을 구분하고 실패한 화면에 조회 재시도를 제공한다. 빈 성공 응답이나 잘못된 설정 타입도 실패로 분류한다. 재시도는 화면, 초대 링크와 기존 폼 입력·기기 유지 선택을 보존하고 설정 GET만 다시 보낸다. 카카오 인증 시작은 버튼을 누른 뒤에 전송한다.

| 같은 390px Chromium과 합성 응답 | 기준 `49f252c` | 변경 후 |
| --- | --- | --- |
| 일반 로그인 최초 설정 HTTP 503, 초대 첫 조회 네트워크 오류와 빈 204 | 새로고침 없이 복구 0/3 | 새로고침 없이 복구 3/3 |
| 위 세 사례에서 복구를 누르기 전 카카오 인증 시작 POST | 0/3 | 0/3 |
| 복구 뒤 사용자가 카카오 버튼을 누른 흐름 | 기준에는 재시도 경로 없음 | 세 사례 모두 POST 1회, 인가 이동에 초대 fragment 미포함 |

별도 정상 회귀에서 실제로 차단된 설정을 200으로 받은 경우는 재시도와 카카오 버튼이 표시되지 않고, 기존 로그인 입력과 초대 화면의 일반 로그인 복귀를 제공한다. 같은 브라우저 대역으로 재현한 설정 복구 결과이며 실제 카카오 계정 연결·운영 접속률은 미측정이다.

```sh
cd frontend
SMOKE_BASE_URL=http://127.0.0.1:4561/ node scripts/kakao-login-smoke.mjs options-recovery
SMOKE_BASE_URL=http://127.0.0.1:4561/ node scripts/kakao-login-smoke.mjs candidate
```

기준 비교는 위와 같은 스크립트를 기준 커밋 Vite에 연결해 `options-baseline`으로 실행한다. 테스트의 인증 응답은 모의 경계에서 종료한다.
