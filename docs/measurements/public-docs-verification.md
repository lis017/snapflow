# 공개 문서 변경의 필수 Verify

2026-12-23 KST, CI 개선 M. 기준 `21d25a6`. [PR #37의 Verify](https://github.com/lis017/snapflow/actions/runs/51318347708)에서 일반 파일인 README만 수정됐고, 원격 Verify 작업의 시작부터 종료까지 606초 걸렸다. 큐 대기와 코드 리뷰 시간은 비교에서 제외한다.

## 선택 조건

- `Verify / verify` 작업과 별도의 PR 근거 검사는 기존 이름으로 실행한다. 제품 테스트를 건너뛰는 조건은 현재 Git 변경 전부가 `README.md` 또는 `docs/portfolio-ai-native.md`의 기존 일반 파일 내용 수정으로 확인된 경우다. 원래와 변경 파일의 Git 모드는 모두 `100644`, 변경 상태는 모두 `M`이어야 한다.
- 정확한 변경 범위를 확인하고 비교 기준이 체크아웃 이력에 포함될 때만 새 분기를 사용한다. 추가·삭제·이동·파일 모드 변경, 제품·설정과 섞인 변경, 비어 있거나 확인할 수 없는 범위는 기존 선택 정책으로 돌아간다. 등록 검수·제품 통합·브라우저와 관련 운영 실험의 기존 규칙은 다른 변경에 적용된다.
- 증거 Markdown을 경로 패턴으로 넓게 건너뛰는 대안은 문서가 아닌 fixture까지 잘못 분류할 수 있다. GitHub Actions의 workflow 경로 필터는 필수 상태를 대기 상태로 남길 수 있다. 좁은 양성 조건에서만 같은 필수 작업 안의 단계가 달라지도록 했다. [GitHub 필수 상태 동작](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)
- 빠른 단계는 같은 Git 범위의 `git diff --check`와 수정된 문서의 인라인 저장소 로컬 링크 대상을 확인한다. 링크 대상은 검증 중인 Git 커밋의 파일·디렉터리 목록에 있어야 한다. 펜스 코드 블록, 외부 URL의 응답, 링크 참조 문법과 섹션 앵커까지 검증하는 일반 Markdown 검사기는 이 범위에 포함되지 않는다.

## 검증

실제 Git fixture로 문서 수정, 제품과 혼합, 추가·삭제·이동·모드 변경, 비교 기준 불명, 기존 실험의 선택을 확인한다. 문서 링크가 없거나 diff에 공백 오류가 있을 때 실패한다. 이전 #37 비교 범위를 현재 분류기에 전달하면 README 전용이며 로컬 링크 18개가 유효하다. 새 정책 자체를 변경한 PR은 기존 전체 경로를 실행한다.

```sh
node --test scripts/ci/verification-impact.test.mjs
```

실제 문서 전용 원격 실행의 단계 선택과 시간은 후속 PR의 비교 기록에 연결한다. 606초는 실제 이전 PR 한 건이며 큐·러너 캐시·기간 차이는 별도로 통제하지 않았다.
