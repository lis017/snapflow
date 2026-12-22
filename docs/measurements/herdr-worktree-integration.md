# Herdr 병렬 작업의 Git 통합 검증

## 작업 운영

1. 다른 기능 요청이 오면 Herdr에서 별도 Git worktree와 작업 브랜치를 열고 Codex에 해당 변경과 수용 검증을 맡긴다. 파일 수정 범위, 공통 계약, 예상 선행 변경을 처음에 알린다.
2. 공통 계약을 바꾼 작업자는 구현 전체를 기다리지 않고, 검증 가능한 계약 커밋과 영향받는 수용 사례를 공유한다. 통합 담당은 Herdr에서 관련 탭에 커밋 SHA와 영향 범위를 전달한다. 영향을 받는 작업자만 자기 worktree에 선행 커밋을 반영하고, 기존 수용 기준과 새 계약을 다시 검증한다.
3. 통합 담당 한 명이 선행 커밋부터 반영한다. 다음 후보는 실제로 반영해야 하는 선행 SHA를 `--requires`로 지정한다. 자동으로 판단할 수 없는 기능 의존성과 같은 파일의 편집 충돌은 이 단계에서 확인한다.

```sh
git worktree add -b integrate/batch ../snapflow-integration main
cd ../snapflow-integration
node scripts/integrate-worktree.mjs task/provider
node scripts/integrate-worktree.mjs task/consumer --requires <provider-commit-sha>
```

검증 명령의 기본값은 `node scripts/verify.mjs`다. 준비된 통합 브랜치에 한 번에 한 명만 적용한다. 각 후보의 선행 SHA가 후보와 통합 HEAD 양쪽에 있는지 확인하고, 검증 성공 뒤에만 병합 커밋을 만든다. Git 충돌 또는 검증 실패 시 진행 중인 병합을 중단한다. 검증 중 작업 트리가 바뀌면 중단하고 상태를 확인한다. 검증한 통합 후보만 PR에 올린다. 운영 DB, 실사용자 데이터, 배포 자격 증명은 이 절차에 필요하지 않다.

Herdr는 작업자와 통합 검증 터미널을 유지한다. 의존성 전달과 후보 선택은 통합 담당이 하고, Git 통합과 검증은 스크립트가 처리한다. 지정되지 않은 의존성은 ancestry 검사로 검출할 수 없어 공통 수용 검증이 필요하다. 병렬 쓰기 작업에는 포트·로컬 DB·컨테이너 이름도 별도로 지정한다.

## 검증과 측정

- 유형·난이도는 개발 환경·S. 기준은 SnapFlow `7c71189`의 전체 검증 절차와 Herdr 작업 분리 흐름이다. 2026-12-22 KST에 착수했고, 개인 Git 환경에서 공통 계약 제공자와 소비자 변경을 합성 fixture로 재현했다.
- 두 방식 모두 같은 계약 변경과 소비자 기능 패치, 같은 Windows 호스트·Git·Node 24, 각각 독립된 임시 저장소와 동일한 수용 판정을 사용했다. 기준선은 별도 작업자의 검사 뒤 Git으로 직접 병합하는 경우다.
- 이전 계약을 참조한 소비자 브랜치는 단독 검증을 통과하고 깨끗하게 병합되지만, 통합 계약 검증은 3/3 실패했다. 개선 뒤 해당 후보의 병합은 0/3이며 3/3을 선행 커밋 검사에서 차단했다.
- 선행 커밋만 받고 실제 호환 코드를 수정하지 않은 후보도 별도로 3회 제출했다. 통합 검증에서 3/3 실패를 감지했고, 매번 통합 HEAD와 작업 트리를 복구했다.
- 소비자가 공통 상태값을 참조하도록 수정한 뒤 두 방식 모두 최종 통합 검증 3/3 통과. 개선 방식은 설치된 Herdr Core 터미널에서 실행했다.
- 합성 변경을 사용한 통합 품질 재현이다. 실사용 장애 감소율, 개발시간·토큰·사람 개입 절감은 미측정이다.

```sh
node scripts/measure-worktree-integration.mjs baseline
node scripts/measure-worktree-integration.mjs guarded
node scripts/verify.mjs
```

원본 판정 로그는 [herdr-worktree-integration.jsonl](evidence/herdr-worktree-integration.jsonl)에 있다.
