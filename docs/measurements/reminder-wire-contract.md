# Kafka 발행·검색 소비자 메시지 계약

업무 서비스와 운영 검색 서비스를 따로 배포할 때 JSON을 읽었다는 사실만으로 두 서비스의 데이터 계약이 지켜졌는지 알 수 없다. 기존 매핑은 숫자 문자열과 소수를 정수로 변환하고, 중복 키의 마지막 값과 뒤에 붙은 추가 문서를 받아들였다. 합성 알림 결과 이벤트로 실험했다.

| 동일 입력 17개를 실제 검색 리스너에 재생 | 기존 | 개선 |
| --- | ---: | ---: |
| 기대 수용·거부 판정과 일치 | 10/17 | 17/17 |
| 기존 및 선택 필드 추가의 정상 입력 수용 | 5/5 | 5/5 |
| 계약을 벗어났는데 색인 호출까지 전달 | 7/12 | 0/12 |

생산자는 Outbox 객체 자체를 직렬화하는 대신 기존 v1 필드 다섯 개를 별도 레코드로 투영한다. 검색 리스너는 중복 키와 문서 뒤의 토큰을 거부하고, UUID의 표준 텍스트 형태와 정수 타입을 확인한 뒤 기존 범위·열거값을 검사한다. 새 선택 필드는 색인 문서에 전달하지 않아 읽기 호환성을 유지한다. 유효하지 않은 입력은 기존 정책대로 파티션·오프셋만 경고한다.

같은 fixture로 실제 업무 서비스 relay의 발행 본문과 발행 후 확인 순서를 검증했다. 리스너 사례별 검증은 실제 처리 코드와 모의 색인 쓰기를 사용한다. 별도 `OperationsIsolationIT`를 새 producer·consumer 이미지, Kafka 4.2.0, Elasticsearch 8.19.0, MySQL 8.4.13으로 실행했다. 검색 중단 중에도 업무 쓰기 24건이 성공했고, 복구 후 추가 필드가 있는 재전송을 포함한 Kafka 레코드 26개가 유일 문서 25개로 반영됐다. 실제 배포 이후 메시지 비율과 운영 장애 시간은 미측정이다.

```sh
# 기준선 52859ca에서
sh backend/mvnw -f ops-search/pom.xml -B --no-transfer-progress -Dtest=ReminderOutcomeContractTest -Dreminder.contract.baseline=true test
# 개선본에서
sh backend/mvnw -f ops-search/pom.xml -B --no-transfer-progress -Dtest=ReminderOutcomeContractTest test
sh backend/mvnw -f backend/pom.xml -B --no-transfer-progress -Dtest=ReminderEventContractTests test
```

[사전 수용 기준](reminder-wire-contract-plan.md) · [사례별 실측](evidence/reminder-wire-contract.jsonl)
