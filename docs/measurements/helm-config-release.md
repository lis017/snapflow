# Helm 설정 변경과 Secret 롤백 검증

[사전 수용 기준](helm-config-release-plan.md) · [재현 명령](../../deploy/helm/snapflow/README.md) · [개선 전 파일럿](evidence/helm-config-release-pilot.jsonl) · [3쌍 전체 HTTP 표본](evidence/helm-config-release.jsonl)

## 비교 결과

| 판정 | ConfigMap 참조만 사용 | ConfigMap 체크섬으로 롤아웃 |
| --- | --- | --- |
| 업그레이드 후 수동 조치 없이 새 세션 쿠키 확인 | 0/3 | 3/3 |
| 새 설정 반영에 필요한 수동 Pod 재시작 | 3회 | 0회 |
| ConfigMap 변경 후 기존 쿠키 응답 | 42/42 | 롤아웃 종료 시 새 쿠키 |
| 같은 설정 재적용 | — | 3회에서 Pod 교체 0회 |
| 쿠키 이름 형식 오류 주입 | — | 3/3 사전 거부. 릴리스 리비전과 Pod UID 유지 |
| 잘못된 DB Secret 참조 주입 | — | 3/3 시간 초과. Helm 실패 리비전 4를 남기고 리비전 5로 이전 참조 복구 |
| Secret 장애·복구 중 기존 CSRF API 응답 | — | 300/300 HTTP 200·유효 토큰 필드·기존 쿠키 이름 |
| 이전 Secret을 사용하는 새 Pod에서 후속 Helm 스모크 | — | 3/3 정상 |

| 회차 | 기준 Helm 명령 시작→기존 설정 관측 종료 | 기준 수동 재시작 명령→새 설정 확인 | 개선 Helm 명령→새 설정 확인 | 잘못된 Secret 적용→자동 롤백/관측 종료 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 3.68초 | 4.97초 | 6.55초 | 24.75초 |
| 2 | 3.69초 | 4.97초 | 6.55초 | 24.75초 |
| 3 | 3.69초 | 4.93초 | 6.55초 | 24.75초 |

대조군은 같은 차트에서 Pod 템플릿 체크섬만 제거했다. 두 군은 같은 앱 이미지, MySQL, 자격 증명, 쿠키 값 HCONFIGA→HCONFIGB를 사용했다. 대조군은 Helm 완료 뒤 고정 3초를 관측하고 즉시 수동으로 재시작했다. 운영자 인지·판단 시간은 측정하지 않았다. 비교 지표는 새 설정 반영 여부와 수동 재시작 횟수다.

## 복귀 조건과 측정 범위

- 후보에 불변 Secret `mysql-v2-bad`를 지정했다. 22초 제한과 `--atomic`에서 이전 불변 Secret `mysql-v1` 참조를 복구했다. 복귀 뒤 새 Pod를 별도로 띄워 이전 자격 증명으로 기동되는지 확인했다. Helm이 되돌리는 범위는 참조다. 이전 Secret과 DB에서 유효한 자격 증명은 롤백 가능 기간 동안 보관해야 한다.
- Windows Docker Desktop의 단일 노드 kind Kubernetes 1.37.0, Linux 컨테이너의 Helm 3.19.4·Node.js 24.24.0, MySQL 8.4.13에서 수행했다. 앱 이미지 ID는 `sha256:fc00acbf5836fc15fe9685d7067926cc500361708ce4aa6d76ecb3631b55b9d8`였다.
- Kubernetes Service API 프록시를 거쳐 약 250ms 간격으로 `GET /api/auth/csrf` 표본을 수집했다. 새 Pod 검증은 클러스터 내부에서 Service의 릴리스 마커와 쿠키 이름을 확인했다. 예비 실행에서 별도 재시작 직후 스모크 연결이 한 번 타임아웃 되어, HTTP 응답이 없는 요청만 최대 세 번 시도하도록 조정했다. HTTP 오류와 쿠키 불일치의 즉시 실패 동작도 검증했다.
- 관측 범위는 고정 간격 표본과 단일 클러스터다. 운영 트래픽, 외부 Ingress, 기존 세션 유지율 및 운영자 소요 시간은 미측정이다. 로그에는 쿠키 이름과 CSRF 필드 존재 여부만 기록했다.
- 공통 검증은 Linux 컨테이너의 `node scripts/verify.mjs`로 통과했다. [GitHub Actions 재현](https://github.com/lis017/snapflow/actions/runs/50420814762)은 별도 클러스터에서 1쌍을 실행한다.
