# ROUTE Career Agent

실제 공고 입력·프로필·Baseline 비교 평가는 [작업공간 실행 안내](../../docs/architecture/agent-workspace.md)를 참고한다.

현재 승인·재생·캘린더 시연은 [MVP 실행 안내](../../docs/architecture/agent-mvp.md)의
`scripts/start-agent-demo.ps1`을 사용한다. 아래 Phase 2의 평가 API는 테스트와 전용
평가 명령에서 활성화된다. 기본 서버의 평가 실행·이력 경로는 HTTP 403을 반환한다.

가상 채용 플랫폼의 요약, 공식 JD와 관련 문서, 사용자 프로필을 바탕으로 직무별 지원 자격과 적합성을 검토하는 로컬 FastAPI 서비스다. `fixtures/`의 자료는 모두 설명과 검증을 위해 만든 가상 데이터다.

## Windows PowerShell에서 시작하기

Python 3.12와 [uv](https://docs.astral.sh/uv/getting-started/installation/)가 필요하다. PowerShell에서 저장소 루트 기준으로 실행한다. `uv python install`은 Python 3.12가 이미 준비된 경우 생략할 수 있다.

```powershell
Set-Location .\services\agent
uv python install 3.12
uv sync --locked
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
uv run --locked uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Swagger UI는 `http://127.0.0.1:8000/docs`에 있다. 별도 PowerShell에서 Health와 fixture를 확인한다.

```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
Invoke-RestMethod http://127.0.0.1:8000/fixtures/jobs/job_001
```

## 환경변수와 실제 Agent 실행

| 환경변수 | 설정 |
| --- | --- |
| `OPENAI_API_KEY` | 실제 Responses API 실행에 필요한 키 |
| `OPENAI_MODEL` | 기본값 `gpt-6-luna`. 승인 테스트는 Luna로 고정 |
| `OPENAI_REASONING_EFFORT` | GPT-6 기본값 `medium`. 모델별 허용 값은 탐색 실행 안내 참조 |
| `OPENAI_MAX_OUTPUT_TOKENS` | 선택한 모델의 요청당 생성 한도 재정의. 값이 없으면 ROUTE의 모델별 기본값 3,072–6,144 사용 |
| `TAVILY_API_KEY` | 실제 웹 탐색을 시작할 때 필요. 고정 corpus의 실제 모델 비교에는 필요 없음 |
| `SEARCH_OFFICIAL_DOMAINS` | 쉼표로 구분한 공식 발행처 도메인과 하위 도메인 허용 목록 |
| `SEARCH_MAX_VERIFICATIONS` | 상세 검증 한도. 기본 2, 범위 1–12 |
| `SEARCH_MAX_QUERIES`, `SEARCH_MAX_MODEL_CALLS`, `SEARCH_MAX_TOKENS` | 실행당 검색·모델·전체 토큰 예산. 기본 6회, 20회, 60,000토큰 |
| `LANGSMITH_TRACING` | 기본값 `false`. 실행 추적에 동의하면 `true` |
| `LANGSMITH_API_KEY` | 추적을 활성화했을 때 필요한 API 키 |
| `LANGSMITH_PROJECT` | 추적 프로젝트 이름. 기본값 `route-career-agent` |
| `APP_ENV` | Health에 표시하는 환경 이름. 기본값 `development` |
| `AGENT_TIMEOUT_SECONDS` | 큐 대기와 그래프 실행의 시간 한도. 기본값 `60` |
| `AGENT_DOCUMENT_LOOKUPS` | 관련 문서 목록 및 추가 문서 조회 횟수의 합산 한도. 기본값 `6` |
| `VERIFICATION_CACHE_SECONDS` | 검증 재사용 유효 시간. 기본값 `3600`, `0`이면 재사용 중지 |
| `AGENT_STATE_PATH` | 로컬 이력 파일. 기본값 `services/agent/.agent-state/runs.sqlite3` |

서비스 디렉터리의 `.env`를 편집한 다음 서버를 재시작한다. 같은 이름의 프로세스 환경변수가 우선한다. Health, fixture 조회, 기본 테스트는 키 없이 실행한다.

실제 모델의 탐색, 검증, 개인화, 정적 질의 계획은 설치된 `langchain-openai` 1.8.10의 Responses API를 공통으로 사용한다. `max_output_tokens`는 reasoning을 포함한다. 서버는 잘린 응답과 불완전한 도구 호출을 실행 전에 차단하고 오류 상태를 기록한다. [모델별 설정과 PowerShell 실행](../../docs/architecture/adaptive-opportunity-search.md#responses-api와-모델-설정)

```powershell
$body = @{ event_type = 'job_discovered'; job_id = 'job_001'; user_id = 'user_001' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8000/agent/run -ContentType 'application/json' -Body $body
```

평가 모드에서 위 요청은 Phase 1 fixture에 대한 Phase 2 평가를 시작한다. 기존 응답 필드와 함께 `verification`, `personalization`, `decision`, `sources`, `tool_log`, `retries`, `token_usage`가 반환된다. 근거 부족은 정상 평가의 `hold`로 표현한다. 설정 누락은 503, 실행 오류는 502, 시간 초과는 504, 같은 이벤트 ID가 다른 요청과 충돌하면 409다. 평가 모드에는 기존 자유 형식 응답도 `POST /agent/run/legacy`로 유지한다.

LangSmith를 사용하려면 `.env`에 `LANGSMITH_TRACING=true`와 `LANGSMITH_API_KEY`를 설정한다. 클라이언트는 입력·출력·메타데이터 숨김을 사용한다. `LANGSMITH_PROJECT`의 실행 목록에서 응답의 `run_id`를 찾을 수 있다. [LangSmith 추적 가이드](https://docs.langchain.com/langsmith/trace-with-langchain)

## 테스트

```powershell
uv run --locked ruff check .
uv run --locked ruff format --check .
uv run --locked pytest
```

기본 테스트에는 서버 정책·저장 동작과 모의 모델이 실행하는 실제 Deep Agents 그래프가 포함된다. 실제 API는 단계별 승인 테스트에서 확인한다. [유료 테스트 순서 및 예산](../../docs/architecture/paid-api-test.md)

## 평가 시나리오 실행

Swagger의 `GET /fixtures/scenarios`에서 `case_01`부터 `case_10`까지의 요청을 조회한다.
키 없이 한 사례를 검증하려면 `uv run --locked pytest -q tests/test_evaluation.py -k case_08`을 사용한다.
승인된 실제 모델의 고정 corpus 테스트는 비용 통제 문서의 `corpus` 단계를 사용한다. [승인 테스트 명령](../../docs/architecture/paid-api-test.md#windows-powershell-재현)

`recommend`와 `update`에는 승인 필요 표시가 포함된다. `update`는 시연 세션에 승인된 일정이 있을 때만 사용할 수 있다. fixture 평가 API 자체에는 승인·등록 절차가 없으므로 `case_08`의 마감 변경은 새 `recommend`로 평가한다. 시연에서 첫 제안을 승인한 다음 같은 마감 변경을 재생하면 `update`를 확인할 수 있다. 마감 변경용 fixture는 `fixtures/job_revisions/<job_id>/<revision>.json`에 둔다.

[Phase 2 구현 안내](../../docs/architecture/agent-implementation.md) · [Deep Agents 공식 문서](https://docs.langchain.com/oss/python/deepagents/overview)
