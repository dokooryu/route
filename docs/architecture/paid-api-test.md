# 실제 API 비용 통제와 단계별 승인

`services/agent/.env`의 OpenAI·Tavily·LangSmith 키 존재와 설정 파싱을 로컬에서 확인했다. 모델은 `gpt-6-luna`, reasoning은 `medium`, LangSmith 설정은 활성 상태였다. 공급자 인증, 모델 사용 권한, 크레딧 잔액은 외부 요청 전에는 확인되지 않는다. 이번 준비에는 유료 요청을 실행하지 않았다.

## 승인 절차

CLI는 단계 순서 `tool` → `corpus` → `web` → `web-expanded` → `public-jd`를 강제한다. 각 단계를 시작하기 전에 사용자에게 별도 승인을 받아야 한다. 실행 때도 `--approve-stage`에 같은 단계명을 명시한다. 명령 하나는 단계 하나만 시작한다. 직전 단계의 보고서가 저장된 뒤 다음 단계를 독립적으로 승인할 수 있다. 실패한 단계의 재실행과 다음 단계의 자동 전환은 차단된다.

각 단계의 디렉터리는 첫 요청 전에 배타적으로 생성된다. 실패, 터미널 종료, 응답 유실 후에도 이 디렉터리가 실행 시도 증거로 남는다. 보고서가 없어도 같은 단계를 새로 시작할 수 없다. 기존 전체 유료 벤치마크와 브라우저의 실제 웹 시작 기능은 이 승인 경로를 사용하도록 막았다. 오프라인 시연과 비교는 기존처럼 실행한다.

| 단계 | 실행 내용 | 외부 시스템 |
|---|---|---|
| `tool` | Responses 요청 정확히 1회. 모델이 반환한 단일 도구 호출을 로컬에서 실행하고 고정 인자를 확인한다. 생성 한도 768토큰 | OpenAI |
| `corpus` | 고정 corpus와 가상 학사 프로필로 적응형 정책 D만 1회 실행. 상세 검증은 corpus 판정기를 사용한다. | OpenAI |
| `web` | 가상 프로필로 실제 Tavily 탐색 1회. 공식 원문은 기존 루프백 수집 경로에서 읽고 기존 상세 평가기를 사용한다. 평가 자료와 이력은 단계 전용 로컬 SQLite에 저장한다. | OpenAI, Tavily, 공개 웹페이지 |
| `web-expanded` | 기존 웹 실행을 보존하고 최대 400,000토큰, 모델 80회, 질의 25회, 페이지 조회 50회, 상세 검증 5회, 탐색 실행 600초 한도로 실행한다. 이 값은 상한이며 추가 탐색을 강제하지 않는다. | OpenAI, Tavily, 공개 웹페이지 |
| `public-jd` | 저장된 공개 공고 3건을 일반 Verification → Personal → Manager 경로로 평가한다. 첫 공고에는 저장 프로필과 합성 비교 프로필 2개를 사용한다. 총 모델 20회, 토큰 60,000 상한을 공유한다. 검색 및 페이지 조회는 하지 않는다. 새 run ID에 실행 기록과 SQLite 사본을 저장한다. | OpenAI |

실제 HTTP 전송 직전에 승인된 단계와 공급자를 검사한다. OpenAI 요청은 `POST /v1/responses`, `gpt-6-luna`, `medium`, 기본 서비스 등급으로 고정한다. SDK 재시도는 0이다. 공급자 응답 실패가 발생하면 이후 유료 요청을 차단한다. 공개 웹페이지 조회 실패는 단계 기록에 남고 해당 URL을 자동 재시도하지 않는다. LangSmith 업로드는 이 프로토콜에서 비활성화하고, 기존 `.env` 설정과 키는 유지한다.

## 한도 및 비용

| 항목 | 검색 단계 실행당 한도 |
|---|---:|
| 검색 질의 | 6 |
| 공개 URL 조회 | 10 |
| 상세 검증 | 2 |
| 모델 요청 | 20 |
| 검색 그래프 입력·출력 토큰 예산 | 60,000 |

유료 테스트는 이 값을 스스로 적용한다. 기존 `.env`의 더 높은 값이나 다른 모델 이름을 이어받지 않는다. 검색 단계의 생성 한도는 한 요청당 3,072토큰이다. 검색과 상세 검증은 공통 모델·토큰 예산을 사용한다. 요청 전에는 메시지 본문, 도구 호출과 스키마, 재전송하는 reasoning의 이전 사용량으로 입력을 로컬 추정한다. 여기에 출력 한도와 입력 추정의 20%에 128토큰을 더한 여유분을 예약한다. 실제 사용량을 받으면 예약액을 실제 사용량으로 교체한다. 사용량이 누락되면 예약을 유지한 채 유료 요청을 중단하고 실제 사용량이 예산을 넘겨도 중단한다. 서버의 정확한 계측은 응답에서 확인되므로 실행 예산을 청구 상한으로 사용할 수 없다. [예산 집행 코드](../../services/agent/app/search_budget.py) · [OpenAI 토큰 계측](https://developers.openai.com/api/docs/guides/token-counting)

추정 비용은 공개 USD 요율을 사용한다. Luna 표준 요율은 100만 토큰당 입력 $0.10, 캐시 읽기 $0.01, 캐시 쓰기 $0.125, 출력 $0.50이다. Reasoning은 출력의 일부다. Tavily 기본 검색은 호출당 1크레딧이며, 추정에는 pay-as-you-go의 크레딧당 $0.008를 사용한다. 계정 플랜, 무료 크레딧, 누락된 사용량에 따라 실제 청구와 다를 수 있다. OpenAI 입력·출력 계측이 빠지면 전체 추정 금액을 비운다. [OpenAI Luna 요율](https://developers.openai.com/api/docs/models/gpt-6-luna) · [Tavily 크레딧 요율](https://docs.tavily.com/documentation/api-credits) · [Tavily 검색 요율](https://docs.tavily.com/documentation/api-reference/endpoint/search)

## Windows PowerShell 재현

다음 **계획 조회**는 자격 증명을 전송하지 않고 현재 영수증 상태만 읽는다. 저장소 루트에서 실행한다.

```powershell
Set-ExecutionPolicy -Scope Process Bypass
& .\scripts\activate-dev.ps1
Set-Location .\services\agent
uv run --locked --offline python -m app.paid_test plan
```

단계 명령은 각각 승인된 시점에만 `services/agent`에서 하나씩 실행한다.

| 단계별 승인 | 명령 |
|---|---|
| 1단계 승인 후 | `uv run --locked --offline python -m app.paid_test tool --approve-stage tool` |
| 2단계 별도 승인 후 | `uv run --locked --offline python -m app.paid_test corpus --approve-stage corpus` |
| 3단계 별도 승인 후 | `uv run --locked --offline python -m app.paid_test web --approve-stage web` |
| 확장 웹 실험 별도 승인 후 | `$runId = [guid]::NewGuid().ToString(); uv run --locked --offline python -m app.paid_test web-expanded --approve-stage web-expanded --run-id $runId --approve-run-id $runId` |
| 저장 공고 평가 별도 승인 후 | `$runId = [guid]::NewGuid().ToString(); uv run --locked --offline python -m app.paid_test public-jd --approve-stage public-jd --run-id $runId --approve-run-id $runId` |

`uv --offline`은 의존성 다운로드만 차단한다. 승인된 단계의 API 호출은 수행한다. 3단계는 먼저 다른 터미널에서 일반 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-agent-demo.ps1`로 루프백 Next 서버를 띄운다. 웹 명령은 공개 URL을 읽기 전에 빈 요청으로 수집 경로와 토큰을 확인한다. Frontend 포트를 바꿨으면 웹 명령에 `--frontend-port`로 같은 포트를 지정한다.

## 재호출 없이 결과 확인

각 단계의 `services/agent/.agent-state/paid-tests/<stage>/report.json`에는 모델·effort, OpenAI·Tavily 요청 횟수, 입력·출력·reasoning·캐시 입력 토큰, 추정 비용, 소요 시간, 전략 변경과 발견 후보를 기록한다. `audit.jsonl`은 외부 요청 번호, 응답 상태, 공급자 요청 ID와 안전한 오류 코드를 남긴다. 웹 상세 검증의 자료와 실행 이력은 `assessments.sqlite3`에 있다. 이 파일은 Git에서 제외되며, API 키와 Authorization 헤더, 모델의 비공개 reasoning 원문은 보고서에 쓰지 않는다. 후보 목록의 `outcome=eligible`은 그 단계의 상세 판정 기준을 통과한 공고다.

개선 이후 검색 단계의 `audit.jsonl`과 보고서의 `model_budget_events`에는 다음 호출 직전의 누적 실제 사용량, 추정 입력, 출력 한도, 안전 여유, 총 예약량, 남은 예산, 차단 사유를 기록한다. 정산 이벤트는 해제된 예약량과 실제 사용량을 함께 남긴다. 예약과 정산 이벤트에는 메시지 본문이나 도구 인자를 기록하지 않는다. [2단계 실패 분석](adaptive-search-review.md#8-luna-고정-corpus-실행과-예산-실패-분석)

확장 실험도 기존 환경변수를 사용한다. 직전 완료 또는 부분 완료 웹 실험의 최대 3개 검색 이력이 다음 실행에 전달되어 Agent가 관측한 출처, 중복, 실패와 이전 검색 방향을 참고할 수 있다. 이 기억은 후보를 자동 제외하거나 출처를 공식으로 인정하지 않는다. Agent는 검색 결과에서 경력 편중, 유사 직무 표현, 중복 게시와 출처 공백을 찾아 다음 검색어와 출처 조건을 직접 구성한다. 새 출처는 발견과 조회의 대상이 되고, 공식 원문 확인은 기존 검증 정책을 적용한다. 웹 실험은 토큰·모델 호출 한도의 40%를 상세 검증에 보호한다. 상세 검증 가능한 후보가 있을 때만 보호 구간을 활성화하고, 탐색이 보호 구간에 도달하면 확보한 후보를 상세 검증으로 넘긴다. 전체 후보와 캡처는 단계 전용 SQLite에 저장하며, 확장 보고서의 `web_comparison`에 기존 60K와 확장 실험의 실제 토큰·추정 비용·검증된 지원 가능 공고 수를 나란히 기록한다. 이 비교는 서로 다른 설정과 실행 조건을 가진 실험 간 단순 성능 인과 주장으로 사용하지 않는다.
