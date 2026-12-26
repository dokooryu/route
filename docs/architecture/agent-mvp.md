# ROUTE Career Agent 로컬 승인 시연

실제 공고 입력과 공개 자료 비교 평가는 [작업공간 안내](agent-workspace.md)에 정리했다.

[독립 리뷰](agent-review.md)의 R1·R2·R3·R9를 중심으로 후속 구현을 진행했다. [Phase 2 구현 안내](agent-implementation.md)는 분석 그래프를 설명한다.

## 실행

저장소 루트 PowerShell에서 실행한다.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-agent-demo.ps1
```

브라우저에서 `http://127.0.0.1:3000/agent-demo`를 연다. 모의 모델은 테스트용 고정 출력으로 실제 FastAPI, Deep Agents 그래프, SQLite, Next.js와 캘린더를 실행한다. **이벤트 자동 재생**은 서버에서 순서대로 이벤트를 발생시킨다. **다음 이벤트**를 사용하면 이벤트 사이에 승인이나 거절을 시험할 수 있다. 환경변수 `AGENT_REPLAY_INTERVAL_SECONDS`의 기본값은 20초다.

1. 첫 API 개발 공고를 재생하고 **승인 및 캘린더 반영**을 누른다. ROUTE 캘린더의 2099년 3월 31일에 일정이 생성된다.
2. 다음 이벤트에서 동일 공고의 `silence`를 확인한다. 그다음 마감 변경을 승인하면 같은 일정 ID가 4월 7일로 이동한다.
3. 첫 제안을 승인하지 않고 마감 변경까지 재생하면 이전 제안의 승인은 실패한다. 새 제안을 승인하면 최신 일정으로 등록할 수 있다.
4. 자료 부족, 자격 미충족, 별도 추천 거절과 가상 프로필 변경도 재생한다. 새 브라우저 세션에는 이전 세션의 이력과 일정이 표시되지 않는다.

`-Live` 옵션은 `services/agent/.env` 또는 프로세스 환경의 `OPENAI_API_KEY`와 `OPENAI_MODEL`을 사용한다. 실제 모델 모드의 재생에는 API 사용량이 발생한다. 스크립트는 첫 실행에 로컬 시연 토큰을 생성해 Git에서 제외된 `.agent-state/local-gateway.token`에 저장한다. 같은 브라우저의 시연 쿠키와 토큰을 유지하면 서버 재시작 후 같은 세션을 열 수 있다. 토큰과 로컬 DB는 버전 관리에서 제외한다.

## 근거 검증과 재검증

`app/agents/policy.py`는 인용의 원문 존재, 공식 출처, 마감 값과 정확도를 검증한다. `app/agents/semantics.py`는 한국어·영어의 명시적 필수·우대 표지와 직무·공통 제목, 완전한 조건 문구, 종료 상태와 현행 마감 근거를 대조한다. 예를 들어 석사 우대 문구를 필수로 바꾸거나 졸업예정자 선택 절을 생략하면 검증이 막힌다. 모델은 자연어 구조와 조건의 적용 범위를 해석한다. 서버는 감지한 불일치가 있는 경우 읽은 자료와 해당 문제를 한 번 넘겨 재검증한다. 다시 검증에 실패하면 보류한다. 재검증 단계의 도구는 추가 조회 권한을 갖지 않는다.

형식이 불규칙한 JD의 숨은 필수 조건, 날짜가 등장하는 문장의 의미, 복잡한 경력 예외를 완전하게 판단하는 성능은 실제 모델 평가 과제다. 로컬 fixture 평가에는 마감 상태, 누락된 첨부, 석사 우대, 졸업 예정자 선택 사례가 포함된다.

## 승인과 저장

```mermaid
flowchart LR
    E[가상 이벤트 재생] --> V[검증과 개인화]
    V --> R[실행 및 제안 기록]
    R --> P[승인 대기]
    P -->|거절| Q[거절 기록]
    P -->|승인| C[원문 지문·프로필·마감 재확인]
    C -->|유효| W[같은 트랜잭션에서 캘린더 저장 및 완료]
    C -->|변경 또는 오류| F[실행 실패 기록]
```

- `RunHistory`는 범위별 SQLite 행을 사용한다. 기존 평가용 `runs.json`이 있으면 같은 위치의 SQLite에 한 번씩 가져오며 원본 파일을 보존한다. `ApprovalStore`는 제안 생성과 실행 기록을 함께 저장한다. 승인 결정은 `BEGIN IMMEDIATE`로 읽기·검사·캘린더 쓰기·실행 결과 기록을 묶는다. 원래 실행·가상 사용자·공고·직무에 연결하고 승인·거절 재입력에는 기존 결과를 반환한다.
- Deep Agents의 `interrupt_on`과 LangGraph의 `interrupt`·체크포인터를 검토했다. 이번 분석 그래프에는 쓰기 도구가 없고, 사용자 판단은 검증이 끝난 뒤 브라우저에서 도착한다. 그래서 분석 그래프는 완료시키고 승인 상태는 SQLite에 영속화했다. 실행 재개가 체크포인트의 수명에 의존하지 않는다. [Deep Agents HITL](https://docs.langchain.com/oss/python/deepagents/human-in-the-loop) · [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)
- FastAPI 시연 경로는 서버 간 토큰과 시연 세션을 요구한다. Next.js는 서명된 HttpOnly 쿠키에서 세션을 확인하며 브라우저가 지정한 임의 사용자나 세션 헤더를 전달하지 않는다. 가상 사용자 식별자는 서버의 재생 코드가 결정한다. 실제 계정 데이터를 처리하는 Agent 경로는 비활성 상태이며 fixture 평가 경로는 로컬 평가 도구에서만 활성화한다.
- 저장한 일정은 기존 `JobDraft` 및 `Job`의 형태로 변환하고, Next.js에서 기존 `validateDraft`와 `Calendar`를 사용한다. 같은 공고의 복수 승인 직무는 하나의 일정으로 묶는다. URL fragment와 추적 매개변수는 중복 키에서 제외한다. 동일 URL의 다른 공고는 충돌로 처리하며 기존 일정을 덮어쓰지 않는다. UTC 마감은 KST로 변환하고 날짜만 있는 마감은 시각을 비워 둔다. 기존 게스트·Supabase 저장소 및 마이그레이션에는 쓰지 않는다.

SQLite 동시 쓰기는 테스트했으며 자동 재생 작업은 로컬 단일 서버 프로세스의 수명에 따른다. 재시작 후 진행 상태에서 재생을 다시 시작할 수 있다. 실제 계정 연결에는 Supabase 인증 주체에서 사용자 매핑, 소유권 검증, 기존 저장소의 URL 키 계약 통합, 승인 후 멱등 쓰기 검증이 필요하다.

캘린더 초안의 회사명과 URL에는 공고 fixture의 수집 필드를 사용한다. 공식 문서로 검증하는 범위는 직무·조건·마감·모집 상태다.

## 평가 명령

```powershell
Set-Location services/agent
uv run --locked pytest -q
uv run --locked python -m app.evaluate
uv run --locked python -m app.evaluate --case case_08 --case review_closed
```

라이브 평가 명령은 설정이 없는 경우 건너뛴다. 설정한 경우 독립 기대 결과, 모델·실제 결과·정확 여부, 근거 오류, 도구 횟수, 토큰, 소요 시간, 추적을 켰을 때의 LangSmith 프로젝트와 실행 ID를 `.agent-state/evaluation-*.json`에 기록한다. 전체 호출에서 실행 이력은 임시 DB를 사용한다.

시연 서버를 띄운 뒤 다른 활성화 터미널의 저장소 루트에서 브라우저 흐름을 재실행할 수 있다.

```powershell
$env:ROUTE_AGENT_MVP_E2E = '1'
$env:PLAYWRIGHT_BASE_URL = 'http://127.0.0.1:3000'
npm.cmd run test:e2e --workspace @route/frontend -- tests/e2e/agent-demo.spec.ts
```
