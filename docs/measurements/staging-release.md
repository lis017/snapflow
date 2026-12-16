# SnapFlow 로컬 스테이징 배포 리허설

Spring Boot JAR와 프런트 빌드를 버전별 임시 디렉터리에 배치한다. 기존 릴리스에서 후보 릴리스로 바꾸고 127.0.0.1의 같은 포트에서 확인한다. HTML 응답, PWA 매니페스트, 진입 JavaScript, 비로그인 API 응답을 점검한다. 쓰기 작업 없이 실행한 HTTP 스모크 테스트다.

후보 릴리스가 실행되는 동안 1초 간격의 검사 3회를 통과했다. 이후 실험용 후보 디렉터리에서 진입 JavaScript를 이동하자 다음 검사에서 HTTP 404가 확인됐다. 기존 릴리스를 같은 포트로 재기동한 뒤 검사 4개가 다시 통과했다.

| 로컬 단일 리허설 | 결과 |
| --- | ---: |
| 실행 중 검사 | 3회 통과 |
| 파일 손실 주입에서 탐지까지 | 1.05초 |
| 탐지 후 이전 릴리스 검사 통과까지 | 3.70초 |

두 릴리스는 동일 앱 빌드의 별도 사본이다. 릴리스 표시와 후보 정적 파일 장애를 설정해 전환·탐지·롤백을 실습했다. 실사용 트래픽, 외부 호스팅, DB 마이그레이션 롤백은 미측정이다.

## 실행

`DB_URL`과 DB 계정 정보는 격리된 로컬 MySQL을 가리킨다. Windows에서 `JAVA_HOME`을 설정한다. Spring Boot 설정은 실행 인자로 전달한다. [Spring Boot 설정 문서](https://docs.spring.io/spring-boot/3.5/reference/features/external-config.html).

```sh
node scripts/verify.mjs
node scripts/staging-release.mjs drill
node scripts/staging-release.mjs watch http://127.0.0.1:8080
```

`watch`는 실행 중인 배포 주소의 HTTP 검사를 5초마다 반복하며 첫 실패를 종료 코드와 함께 보고한다. 리허설의 앱 프로세스는 복구 검증 이후 종료한다.

[리허설 실행 기록](evidence/staging-release-drill.jsonl)

[두 장애 유형을 각 3회 반복한 점검 비교](staging-release-comparison.md)
