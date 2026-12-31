# SnapFlow의 AI 검수 수용 기준

착수 2026-12-31 12:21 KST. 유형은 검수 하네스 개선, 난이도 M. 기준은 원격 main `36e64c4`다.

- 저위험 자동 수용은 기존 `README.md`와 `docs/portfolio-ai-native.md`의 일반 파일에서 한 줄짜리 문장 교체에 한한다. 후보 문서 전체의 단순 한 줄 상대 링크가 실제 후보 Git 트리에 존재하는지 검사한다. 참조 링크·앵커·외부 링크·제목 등 이 검사로 확인할 수 없는 변경과 코드 블록이 포함된 문서는 사람 검토 대상이다. 현재 README에는 코드 블록이 있어 사람 검토로 보낸다. 제품 화면과 동작은 독립 브라우저 수용 기준이 정해질 때까지 사람 검토 대상이다.
- 중위험은 `human-review-required`, 권한·운영·검수 변경 등 보호 대상은 `owner-required` 또는 일치한 결함에 대한 기존 담당자 검토 경로로 보낸다. 결함 심각도는 위험도와 별도로 판정한다. P0·P1은 기존 수정 및 재검수 경로를 따르며 저위험 후보의 미해결 P2는 사람 검토로 보낸다.
- 독립 검사는 봇 판단 근거와 별도로 커밋을 읽고, PR 검수 워크플로에서도 같은 후보를 확인한다. 원격 PR에서 같은 head와 base, 본문, CI 결과를 다시 읽는다. 검증 결과는 해당 SHA에서만 사용한다. 필수 CI에 독립 검사 성공 단계가 없으면 자동 수용을 보류한다 (토스뱅크, Google).
- 자동 수용 판정 이후 실제 병합은 기존 담당자 절차를 따른다. 담당자에게 보내는 별도 알림은 기존대로 두 봇의 동일 결함 합의와 원격 후보 일치를 요구한다.

## 검증 재현

`node --test scripts/tests/review-loop.test.mjs`는 실제 임시 Git 커밋에 깨진 상대 링크를 넣고 두 검수 응답이 모두 비어 있을 때도 수용이 차단되는지 실행한다. 같은 문서의 실제 링크, P2, 기능 변경과 보호 경로, CI 증거 누락을 비교한다. 검증 중 원격 SHA가 바뀌는 조건은 GitHub API 응답을 모의한다. 운영 PR 오수용률과 사람 검토 시간은 미측정이다.

[토스뱅크의 검수 피드백](https://toss.tech/article/52631) · [Google 코드 리뷰 실무](https://google.github.io/eng-practices/review/reviewer/looking-for.html) · [Google SRE 릴리스 엔지니어링](https://sre.google/sre-book/release-engineering/)
