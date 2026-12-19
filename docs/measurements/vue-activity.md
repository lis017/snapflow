# Vue 20,000건 운영 활동 가상 목록

동일 Vue 화면에서 전체 행을 렌더링하는 기준선과 뷰포트 주변만 렌더링하는 구현을 비교했다. 입력은 변경하지 않는 배열로 취급해 shallowRef에 보관하고, 스크롤·크기 변경으로 창 범위를 계산한다. 행 키는 원본 ID, 접근성 위치는 필터 결과 내 전체 순번이다. 선택 행이 창 밖으로 나가면 상세 값은 유지하고 aria-activedescendant는 노출하지 않는다. 키보드 Home, End, 위·아래 이동은 해당 위치를 렌더링 범위로 이동시킨다.

| 동일 합성 활동 20,000건 | 전체 렌더링 | 가상 목록 |
| --- | ---: | ---: |
| 최초 화면에 연결된 옵션 DOM | 20,000 | 15 |
| 중간 위치 옵션 DOM | 20,000 | 20 |
| 파일 입력 이벤트→두 번째 animation frame 중앙값 | 1,555.8ms | 19.9ms |
| 키보드 위치·선택 일치 | 12/12 | 12/12 |

회차마다 콜드 Chromium 문맥을 열고 동일 JSON과 390×844 뷰포트를 사용했다. 행 수는 실제 DOM의 role=option 개수다. 파일 입력부터 두 번째 animation frame까지의 값은 JSON 파싱과 화면 반영을 포함한 로컬 관측치다. 실제 사용자의 입력 지연이나 INP는 미측정이다. 두 방식에서 검색 결과 20건, 잘못된 파일 입력 뒤 목록 보존, 활성 접근성 참조 검증을 각각 세 번 통과했다.

독립 Vue 3.5.48 도구는 운영 활동 JSON 배열을 브라우저에서 읽는다. 입력 행은 정수 ID와 요약으로 투영하며 파일을 외부로 보내지 않는다. 행 높이는 36px로 고정하고 선택한 항목의 전체 요약은 목록 밖에서도 읽을 수 있다.

```sh
npm ci --prefix frontend
npm ci --prefix ops-vue
npm run build --prefix ops-vue
# 전체 렌더링은 공개 기준선 96a13c7의 생산 빌드로 실행
BROWSER_EXECUTABLE=/usr/bin/google-chrome node frontend/scripts/vue-activity.mjs eager ops-vue/dist
# 개선본의 생산 빌드로 실행
BROWSER_EXECUTABLE=/usr/bin/google-chrome node frontend/scripts/vue-activity.mjs windowed ops-vue/dist
```

[고정 시나리오별 실측](evidence/vue-activity.jsonl) · [Vue 대형 리스트 가상화](https://vuejs.org/guide/best-practices/performance.html#virtualize-large-lists)
