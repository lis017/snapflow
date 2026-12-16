# AI 개발 초기 컨텍스트 토큰 실측

## 작업에 적용한 방식

`node scripts/task-context.mjs --list`에서 작업을 고르고, `node scripts/task-context.mjs TASK`로 먼저 확인한다. 작업 지침, 수용 테스트 명령, 관련 파일 인덱스, 필요한 함수·테스트 또는 날짜 사례표를 한 번에 준다. 추가 계약이나 호출자가 필요하면 인덱스의 파일을 연다. `--full`은 같은 인덱스의 파일 전체를 출력한다. 제품 코드와 기존 검증은 유지했다.

## 같은 작업 3종의 입력 비교

동일 Git 기준 `harness-replay-validated`에서 같은 작업 설명, 지침, 검증 조건, 경로 목록을 사용했다. 기존 비교군은 경로 목록에 포함된 관련 파일 전체를 첫 입력에 넣는 방식으로 정의했다. 개선 방식은 같은 후보에서 작업에 필요한 부분만 먼저 읽는다. `o200k_base`와 `js-tiktoken@1.0.21`로 출력 텍스트를 그대로 계산했다. [토크나이저 자료](https://github.com/openai/tiktoken)

| 작업 | 관련 파일 전체 | 필요한 부분 먼저 | 절감량 |
| --- | ---: | ---: | ---: |
| 통계 월 경계 검증 | 6,451 | 1,469 | 4,982 |
| 메일 재시도·중복 방지 | 4,683 | 2,455 | 2,228 |
| AI 추출 날짜 근거 | 4,687 | 1,898 | 2,789 |
| 합계 | **15,821** | **5,822** | **9,999 (63.2%)** |

이 수치는 **첫 작업 입력 텍스트**의 토큰 수다. 모델의 출력·추론, 앱 공통 시스템 컨텍스트, 캐시·청구, 이후 파일 추가 열람은 집계하지 않았다. 실제 세션 총 토큰·비용 절감률이나 두 입력의 답변 품질에 관한 측정은 없다. 관련 파일을 전부 여는 비교군은 이번 실험 정의이며 과거 세션의 소비량은 아니다.

개발시간은 별도 실험이다. [동일 기능 Git 재현](stats-benchmark.md)에서 검증 중앙값은 28.44초와 28.36초였다. 수용 후 강제 종료는 3/3회에서 0/3회로 줄었으며 개선판의 종료 중앙값은 0.20초였다. 그 차이는 JVM 실행기 처리에 해당한다. 컨텍스트 절감의 순수 구현시간 효과는 미측정이다.

## 재현

```powershell
$env:TOKENIZER_PREFIX = Join-Path $env:TEMP 'ai-work-token-meter'
npm install --prefix $env:TOKENIZER_PREFIX --ignore-scripts --no-audit --no-fund --save-exact js-tiktoken@1.0.21
node scripts/measure-task-context.mjs harness-replay-validated
```

[작업별 토큰 수와 입력 SHA-256](evidence/task-context-tokens-2026-12-15.json)
