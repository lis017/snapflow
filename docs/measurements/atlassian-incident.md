# Jira·Confluence 장애 기록 자동화

장애 이벤트를 Jira 이슈로 생성하고 지정된 Confluence 운영 페이지에 Jira 링크를 남긴다. 장애 ID 및 고정 원인 코드만 보낸다. 동일 이벤트의 동시 재전송, 생성 응답 유실과 검색 반영 지연, 운영 페이지의 동시 편집을 실제 REST 형식의 로컬 대역에서 비교했다.

| 같은 3시나리오 × 3회 | 무조건 생성·갱신 | SQLite 상태 복구 |
| --- | ---: | ---: |
| 기대 장애 수 | 9 | 9 |
| Jira 생성 / 예상보다 많은 티켓 | 15 / 6 | 9 / 0 |
| Confluence 링크 연결 완료 | 6/9 | 9/9 |
| 충돌을 만든 협업 편집 보존 | 3/3 | 3/3 |

SQLite에서 장애마다 첫 POST를 원자적으로 예약한다. 응답이 유실되면 레이블로 조회하고, 검색 결과가 비어도 이미 보낸 생성 요청은 재시도하지 않는다. 검색 인덱스 지연을 모사한 뒤 상태 파일을 다시 열어 복구했다. 복수의 일치 이슈나 같은 장애 ID의 다른 내용을 발견하면 자동 연결을 중지한다. POST 직전 프로세스가 중단되면 이슈가 하나도 생성되지 않은 상태로 보류될 수 있다. 이 경우 확인 없이 다시 만들면 중복 위험이 있어 자동으로 재생성하지 않는다.

Confluence 버전 충돌은 최신 문서를 다시 읽고 기존 내용을 포함해 수정한다. 갱신이 성공했지만 응답을 받지 못한 별도 테스트 3회에서도 재실행 뒤 Jira 이슈와 운영 링크가 각 1개였다. 인증정보는 CLI의 환경 변수로만 받고 리다이렉트를 따라가지 않는다.

```sh
node scripts/ops-incident/exercise.mjs baseline
node scripts/ops-incident/exercise.mjs guarded
# 명시적으로 허가된 Atlassian Cloud 테스트 사이트가 준비된 경우
node scripts/ops-incident/run.mjs ./incident-state.sqlite ./incident.json
```

CLI는 ATLASSIAN_SITE·ATLASSIAN_EMAIL·ATLASSIAN_API_TOKEN과 장애 JSON의 id, project, issueType, pageId, code를 사용한다. 공개 기준선 `02409f4`. SaaS 계정과 워크스페이스에는 쓰지 않았고, 실제 운영 처리 시간과 Atlassian 검색 지연은 미측정이다. [실측 로그](evidence/atlassian-incident.jsonl) · [Jira 이슈 API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) · [Confluence 페이지 API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/)
