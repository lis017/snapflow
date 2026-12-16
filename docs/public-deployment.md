# 공개 스테이징 배포 검증

앱 이미지는 React 빌드와 Spring Boot를 같은 주소에서 제공한다. Railway를 사용하는 경우 MySQL은 별도 서비스로 배치하고 앱만 HTTPS로 공개한다. 검증에는 격리된 데이터베이스와 합성 데이터가 필요하다. [Railway 서비스](https://docs.railway.com/services) · [MySQL 비공개 네트워크](https://docs.railway.com/databases/mysql)

## 배포 설정

- Railway 앱을 GitHub의 배포 브랜치에 연결한다. 서비스 변수 `DB_URL`에는 MySQL 내부 호스트·포트·스키마를 사용하는 JDBC 주소를 지정한다. 사용자와 비밀번호에는 `DB_USERNAME`과 `DB_PASSWORD`를 사용한다.
- 컨테이너는 `PORT`를 따르고 HTTPS 전용 세션 쿠키를 사용한다. 스테이징의 알림 스케줄러는 기본 꺼짐이다. 홈페이지의 릴리스 표시는 Railway GitHub 배포의 커밋 SHA를 사용한다. 다른 호스팅이라면 런타임에 전체 커밋 SHA를 `RELEASE_ID`로 주입한다. [Railway 변수](https://docs.railway.com/variables/reference)
- GitHub 저장소 변수 `PUBLIC_DEPLOYMENT_URL`에 앱의 HTTPS 주소를, `PUBLIC_DEPLOYMENT_ENVIRONMENT`에 이 서비스의 GitHub 배포 이벤트 환경명을 지정한다. 해당 환경에서 성공 상태 이벤트가 오면 `Public deployment smoke`가 지정 주소와 배포 SHA를 검사하고 JSONL을 저장한다. 이벤트가 없는 호스팅 또는 수동 롤백 뒤에는 직접 실행 옵션에 복구할 SHA를 전달한다. 이벤트 전달 여부는 최초 배포에서 확인한다. [GitHub의 deployment_status 이벤트](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#deployment_status)

```sh
node scripts/staging-release.mjs check "$PUBLIC_URL" "$EXPECTED_SHA"
node scripts/staging-release.mjs watch "$PUBLIC_URL" "$EXPECTED_SHA"
```

## 복구 확인

공개 스테이징에서 정상 릴리스 A를 배포하고 자동 검사 결과와 SHA를 저장한다. 같은 DB 스키마를 사용하는 후보 B에 테스트용 정적 자산 오류를 넣는다. 같은 공개 HTTPS 주소에서 홈페이지 상태와 스모크 결과를 저장한 다음 제공자의 롤백 기능으로 A를 복원한다. 복원한 SHA와 스모크 4개가 모두 일치하는지 확인한다. [Railway 롤백](https://docs.railway.com/deployments/deployment-actions#rollback)

홈페이지 상태와 스모크 검사를 같은 간격으로 실행해 관찰 창 안의 탐지 건수를 비교한다. 롤백 요청 시각과 이전 SHA 검사 통과 시각은 별도로 보관한다. 배포 완료 이벤트, HTTP 검사 기록과 복구한 배포 ID를 실측 근거로 사용한다.
