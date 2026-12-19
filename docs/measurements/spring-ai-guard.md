# Spring AI 도구 권한과 구조화 응답 평가

[사전 수용 기준](spring-ai-guard-plan.md) · [고정 응답 사례](../../ops-ai/src/test/resources/spring-ai-cases.json) · [전후 실측](evidence/spring-ai-guard.jsonl)

| 같은 17개 시나리오 | 기존 가이드 | Spring AI 검증 경로 |
| --- | ---: | ---: |
| 도구 근거와 결과가 모두 맞는 추천 수용 | 4/4 | 4/4 |
| 근거 누락·불일치·응답 계약 밖의 추천 수용 | 9/12 | 0/12 |
| 확인된 원인에서 모델 호출 | 0/1 | 0/1 |
| 미확정 상태 보존 | 16/16 | 16/16 |

기존 가이드의 비교 단위는 같은 추천 코드와 최종 응답을 가진 시나리오다. 기존 경로는 도구를 실행하지 않고 허용 코드만 반환한다. 기존의 9건은 추가 검증 없이 모델 추천으로 채택된 횟수다. 외부 도구 실행이나 사용자 피해 건수를 뜻하지 않는다.

개선 경로는 실제 Spring AI OpenAI 어댑터로 HTTP 호환 응답을 재생한다. 내장 자동 실행을 끄고 허용 도구 이름·인자·1회 호출 상한을 확인한 뒤 ToolCallingManager에 넘긴다. 도구는 요청에 연결된 상태만 읽는다. 최종 구조화 응답은 엄격한 JSON 검증 및 BeanOutputConverter 변환을 거쳐 읽었던 값과 일치해야 한다. 잘못된 도구, 추가 인자, 반복 요청, 중복 키와 오류 응답에서 서버 기본 점검 후보를 유지했다.

정상 추천은 모델 2회와 도구 1회로 제한했다. 비교는 Spring AI 1.1.8, Java 21, 루프백 HTTP 제공자와 기존 Node 가이드에서 수행했다. 제공자 응답은 합성 고정 fixture이며, 모델 정확도·토큰 비용·운영 처리시간은 계측하지 않았다.

```sh
node scripts/measure-spring-ai-before.mjs
sh backend/mvnw -f ops-ai/pom.xml -B --no-transfer-progress test
```

[Spring AI 도구 호출](https://docs.spring.io/spring-ai/reference/1.1/api/tools.html) · [구조화 출력](https://docs.spring.io/spring-ai/reference/structured-output/converters.html)
