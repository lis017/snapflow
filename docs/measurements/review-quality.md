# 검수 봇의 결함 탐지 평가

SnapFlow 후보의 알려진 결함 중 발견한 비율(재현율)과 판정한 지적 중 실제 고유 결함의 비율(정밀도)을 봅니다. 개발 검수 봇(`policy`), PR 리뷰 봇(`pr`), 정적 팀 규칙(`team`)의 결과를 따로 계산합니다. 알려진 결함과 새 발견을 분리하는 기준은 [GitHub ReviewBench](https://blog.github.com/ai-and-ml/github-copilot/reviewbench-an-open-benchmark-for-ai-code-review/)를 참고했습니다 (GitHub).

1. 합성 결함과 문제가 없는 변경을 준비합니다. 깨끗한 전용 Git worktree의 후보를 커밋하고, 각 사례에 비교 기준 커밋과 후보 커밋의 전체 SHA를 기록합니다. 봇을 실행하기 전에 수용 계약과 재현 근거를 보고 알려진 결함 목록을 고정합니다.
2. 아래 명령으로 필요한 리뷰어 결과를 한 후보씩 수집합니다. `BASE`는 실제 merge base입니다. `policy`와 `pr`는 기존 Codex 모델 리뷰를 호출하므로 비교 시 같은 명시적 `REVIEW_CODEX_MODEL`과 동일한 리뷰 스크립트 버전을 사용합니다. 두 모델 리뷰에는 실제 운영과 같이 팀 규칙의 검출 내용이 입력됩니다. 이 모드는 수정·PR 게시·알림·병합을 실행하지 않으며, 실제 GitHub PR 본문과 CI 실패 진단은 입력에 포함하지 않습니다. 각 캡처는 민감한 코드 위치나 지적 본문을 담을 수 있으므로 저장소 밖에 보관하세요.

   ```sh
   node scripts/review-loop.mjs BASE WORKTREE --quality-policy > policy-case.json
   node scripts/review-loop.mjs BASE WORKTREE --quality-pr > pr-case.json
   node scripts/review-loop.mjs BASE WORKTREE --quality-team > team-case.json
   ```

3. 평가 파일에는 아래와 같이 동일 후보의 결함 ID·기대 등급·재현 근거를 기록합니다. 깨끗한 사례는 `defects: []`입니다.

   ```json
   {
     "id": "snapflow-review-v1",
     "reviewers": ["policy", "pr", "team"],
     "cases": [
       {
         "id": "awaits-confirmation",
         "base": "<40자리 기준 SHA>",
         "head": "<40자리 후보 SHA>",
         "defects": [{"id":"confirmation", "severity":1, "evidence":"사용자 확정 전 등록이 저장된다"}]
       }
     ]
   }
   ```

4. 빈 객체 `{}`를 담은 `grades.json`으로 먼저 보고서를 만듭니다. 각 지적 ID가 보고서에 나옵니다. 평가자가 지적 본문과 diff를 확인한 후 같은 결함이면 `known`과 기존 `defect` ID, 재현한 새 결함이면 `new`와 새 ID, 근거가 틀리면 `false`와 확인 근거를 적습니다. 동일한 문제를 여러 줄에서 지적했다면 같은 결함 ID로 판정합니다. 아직 확인하지 못한 지적은 항목을 비워 둡니다.

   ```json
   {
     "<보고서의 finding ID>": {
       "status": "known",
       "defect": "confirmation",
       "evidence": "확정 전에 직접 저장 경로가 실행됨을 재현"
     }
   }
   ```

   ```sh
   node scripts/review-quality.mjs suite.json grades.json policy-case.json pr-case.json team-case.json
   node scripts/review-quality.mjs --markdown suite.json grades.json policy-case.json pr-case.json team-case.json
   ```

   기본 JSON은 놓친 결함과 지적별 상태를 확인할 때 쓰고, `--markdown`은 봇별 요약 표를 출력합니다.

- **재현율** = 발견한 고유 알려진 결함 / 실행된 사례의 알려진 결함. P0·P1은 기대 등급 기준으로 별도 표시합니다. 미판정 지적이 있으면 확인된 발견만 계산합니다.
- **정밀도** = 발견한 고유 알려진 결함과 확인된 고유 새 결함 / 판정한 전체 지적. 중복 지적은 분모에 남습니다. 판정률과 미판정 수를 함께 봅니다. 분모가 비어 있으면 `null`입니다.
- 종료 코드 `0`은 모든 실행·판정 완료, `2`는 누락된 캡처나 미판정이 포함된 중간 결과, `1`은 잘못된 입력입니다. 캡처 실패는 빈 결과로 입력하지 말고 같은 후보에서 다시 수집하세요. 후보나 지적이 바뀌면 이전 지적 ID의 판정은 재사용할 수 없습니다.

합성 후보의 검수 성능은 제품 운영 PR의 정확도와 검수 시간 절감을 측정하지 않습니다. 보고서를 비교할 때 평가 사례와 판정 기준을 고정하고 코드 버전·모델을 함께 기록하세요.

## 변경 경로에 따른 검수 기준

반복 누락이 실제 후보에서 재현되고 수용 테스트로 확인할 수 있는 경우에만 별도 검수 기준을 추가합니다. [PR #100](https://github.com/lis017/snapflow/pull/100)에서 확인한 발표일 대안, 명시적 방문 요청, 방문 금지가 첫 기준입니다. 추출 날짜 판정과 계약 테스트 변경에만 두 봇에 해당 기준을 제공하고, PR 검수 CI에서 같은 후보의 DateRoleReplayTests를 실행합니다 (GitHub·Meta).

- 리뷰 지침과 테스트 선택은 [review-criteria.mjs](../../scripts/review-criteria.mjs)에 함께 둡니다. 관련 파일의 삭제와 이름 변경도 검수 대상입니다.
- node scripts/review-criteria.mjs BASE HEAD --plan은 선택한 범위를 확인합니다. --plan을 빼면 깨끗한 후보 체크아웃에서 선택한 수용 테스트를 실행합니다.
- 일반 검수와 보호 변경 승인 절차는 기존 경로를 사용합니다. 관련 없는 PR에는 이 기준을 전달하지 않고 추가 수용 테스트를 생략합니다.
- [GitHub의 경로별 리뷰 지침](https://docs.github.com/en/copilot/tutorials/customize-code-review)과 [Meta의 반복 오류 교정 사례](https://engineering.fb.com/2026/10/15/ml-applications/how-meta-built-forum-ai-native-engineering/)를 참고했습니다.
