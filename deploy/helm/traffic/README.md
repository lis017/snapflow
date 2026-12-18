# 후보 검증·트래픽 전환·롤백

GitHub Actions의 `Operations validation`이 Testcontainers 장애 검증을 통과한 뒤 격리된 kind에 두 릴리스를 배포한다. 이 워크플로는 EKS로 배포하지 않는다.

1. 기존 릴리스 blue와 후보 green은 각자 Service로 접근한다. 트래픽 Service는 승인된 한 릴리스만 선택한다.
2. 이전 워크로드의 홈페이지 readiness 상태만 보면 HTTP 200인 PWA 시작 경로 오류를 감지하지 못한다. 비교 모드에서 동일한 오류 후보를 트래픽에 연결하고 4초간 표본을 기록한 뒤 복구한다.
3. 보호 모드는 후보 Service에서 릴리스 마커·문서·JS·PWA 매니페스트·비로그인 API를 확인한다. 실패하면 트래픽 서비스의 셀렉터를 유지한다.
4. 정상 버전의 경우 후보와 현 버전이 서로 다른 JS 진입 파일을 제공한다. 두 릴리스에서 이전과 후보 번들을 함께 보관해 전환·복귀 시 캐시된 HTML이 참조하는 파일도 확인한다.
5. 정상 전환 후 현재 릴리스의 PWA 경로를 고의로 바꿔, 다음 관측에서 실패를 찾고 이전 릴리스로 즉시 복귀한다. 후보 차단 구간과 정상 전환 구간은 무오류 표본으로 판정한다. 전환 후에 발생한 장애 자체는 별도로 탐지·복구 시간을 기록한다.

`scripts/prepare-traffic-release.mjs`와 `scripts/verify-traffic-release.mjs`는 명시한 kind kubeconfig에서 실행한다. 후보 이미지의 빌드·로드와 정확한 실행 순서는 `.github/workflows/operations-validation.yml`에 있다. 리포지토리의 기존 EKS/DDL 가드 실행과 별개다.

이 실습은 두 버전의 정적 자산을 함께 준비한다. 전환별 서비스 가용성은 관측한 HTTP·자산 표본의 결과이며, 다중 AZ 및 클라이언트 세션 복구는 별도 실험이다.

- [Kubernetes Service 셀렉터](https://kubernetes.io/docs/concepts/services-networking/service/)
- [GitHub Actions Ubuntu 24.04 실행 이미지](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md)
