# ROUTE Personal Career Agent 설계와 구현 비교

2026-12-21에 검증·개인화와 승인 흐름 앞에 적응형 공고 탐색을 연결했다. 현재 탐색 구조, 모의·실제 실행의 범위와 비교 평가 명령은 별도 안내에 기록한다. [Adaptive Opportunity Search](adaptive-opportunity-search.md)

2026-12-20 · `feature/personal-agent` 작업 트리 · 기준 커밋 `a77aef9`

이 문서는 Phase 1 커밋과 현재 작업 트리에 있는 Phase 2, 로컬 MVP, 실제 공고 작업공간을 함께 읽은 결과다. 실행 경로와 저장 계약은 현재 소스를 기준으로 설명한다. [초기 아키텍처](agent-system.md), [Phase 2 구현 안내](agent-implementation.md), [독립 리뷰](agent-review.md), [로컬 MVP](agent-mvp.md), [실제 공고 작업공간](agent-workspace.md)은 각 시점의 의도와 검증 범위를 확인하는 데 사용했다.

**대회까지 `/agent-demo`의 SQLite 일정을 사용한다.** `/agent-demo`와 ROUTE 홈은 같은 `Calendar` 컴포넌트를 쓰며 각자의 저장소에서 일정을 읽는다. 일정 갱신 제안은 승인 이력과 시연 일정이 모두 확인된 공고에만 만든다.

### 프로젝트 소유자와 합의한 결정

1. 전체 아키텍처, Verification과 Personal의 책임 분리, SQLite와 별도 `agent-demo` 저장소를 대회까지 유지한다.
2. Manager 리팩토링의 필요성과 범위는 실제 모델 평가 이후 결정한다. Supabase 통합과 Collector는 이번 범위에서 제외한다.
3. 상태 판단은 이전 평가, 마지막 승인·거절 제안, 실제 등록 일정으로 구분한다. 이전에 거절한 제안은 마감, 지원 조건, 자격·적합성에 의미 있는 변화가 생겼을 때 재추천 후보가 된다. 실제 일정이 있으면 중요한 변화에 `update`를, 일정이 없으면 `recommend`를 검토한다.
4. 필수 조건을 확인할 수 없으면 자격은 `unknown` 또는 평가 `hold`로 남긴다. 공통 또는 해당 직무 전체에 자격 제한이 없다는 현행 자료의 인용을 확인했을 때에만 빈 조건 목록을 `eligible`로 해석한다.
5. 수동 평가와 가상 자동 재생을 유지한다. 실제 공고는 가져올 때 사용자가 **가져온 후 자동 평가**를 선택할 수 있다. 기본 모드에서는 기존 오프라인 보류를 기록한다.

정책 버전을 올렸으므로 정책 변경 전에 생성한 대기 제안은 승인 시 재검증에서 만료된다. 해당 공고를 다시 평가하면 현재 정책을 적용한 제안을 받을 수 있다.

## 1. 프로젝트 목적에 대한 이해

대상은 AI·개발 직무 등을 탐색하면서 자신의 학력, 졸업 시점, 경력, 희망 직무에 맞는 기회를 찾아야 하는 취업 준비생이다. 시간이 드는 일은 공고를 찾는 것에 더해, 플랫폼 요약과 공식 JD를 비교하고, 공통·직무별 자격과 필수·우대를 구분하고, 마감이나 정정 내용을 여러 번 확인하는 것이다. 잘못된 추천으로 지원 준비 시간을 낭비하는 경우와 실제 지원할 수 있는 공고를 놓치는 경우가 모두 중요하다.

핵심 가치는 **사용자가 다시 확인해야 할 부분을 줄이고, 어떤 근거로 시간을 써야 하는지 보여주는 것**이다. 예를 들어 학사 졸업자가 석사 우대 문구 때문에 제외되지 않게 하고, 별도 첨부에 필수 조건이 있을 때 그 문장을 보여주며, 마감이 바뀌면 기존 일정 갱신 여부를 사용자에게 묻는다. 근거가 부족하면 보류하고, 같은 상태를 반복 평가했을 때는 새 승인 요청을 만들지 않는다. 현재 UI에서 `silence`도 실행 기록으로 열어볼 수 있다.

기존 ROUTE는 URL 분석과 공고 등록, 일정 표시, 지원 준비를 위한 화면과 저장 흐름을 제공한다. Agent 확장은 공고와 프로필을 받아 사실을 확인하고, 행동이 필요해 보이는 이유를 제안하는 앞단이다. 채용 플랫폼에서 공고를 탐색하는 과정은 유지된다. 현재 공고 공급원은 직접 입력, 단일 URL 수집, JSON 가져오기, 가상 이벤트 재생이다. 지속 탐색을 담당할 Collector는 해커톤 범위에서 제외됐다.

단일 LLM 호출과 비교할 때, 구현상의 차이는 공식 자료 조회 권한과 프로필 입력을 단계별로 나누고, 조회·인용·판단의 결과를 코드로 검사하며, 이전 상태를 바탕으로 행동을 제한한다는 점이다. Deep Agents는 Manager의 `task` 위임, 도구를 보고 다음 자료를 고르는 반복, 구조화된 제안 출력을 제공한다. 인용이 실제로 의미를 뒷받침하는지와 어떤 행동을 승인할 수 있는지는 별도의 애플리케이션 규칙이다. 현재 여러 모델 호출의 정확도, 지연, 비용에 대한 비교 실측값은 없다.

## 2. 실제 아키텍처

```mermaid
flowchart TD
    Browser[브라우저 /agent-demo] --> Proxy[Next.js /api/agent-demo]
    Proxy -->|URL 입력| Capture[기존 URL 분석 및 본문 추출]
    Capture --> Demo[FastAPI /demo]
    Proxy --> Demo
    Demo -->|가져오기와 프로필| Inputs[(세션별 SQLite 공고 원문·버전·프로필)]
    Demo -->|수동 평가·가져오기 후 자동 평가·프로필 수정·가상 재생| AppManager[Python AgentManager]
    Eval[가상 fixture 평가용 엔드포인트·CLI] --> AppManager
    Inputs --> AppManager
    AppManager -->|중복·키 없는 실제 입력| Ledger[(실행 이력)]
    AppManager -->|모델을 쓰는 평가| Manager[Deep Agents Manager]
    Manager -->|task| Verification[LangChain Verification]
    Verification --> Lookup[DocumentLookup]
    Lookup --> Sources[fixture 파일 또는 세션 문서]
    Verification --> Recheck[필요 시 한 번 의미 재검증]
    Manager -->|검증 완료 후 task| Personal[LangChain Personal]
    Manager -->|선택적으로 이전 판단 조회| Ledger
    Manager -->|행동 제안| Gate[Python final_decision]
    Gate --> Ledger
    Gate -->|recommend 또는 update| Approval[(승인 대기 기록)]
    CalendarDb -->|등록 상태 확인| AppManager
    Approval -->|직전 제안 상태 확인| AppManager
    Demo -->|승인·거절| Approval
    Approval -->|유효한 승인| CalendarDb[(SQLite 시연 일정)]
    CalendarDb -->|시연 상태 API| Browser
```

### 진입점과 호출 관계

| 단계 | 실제 코드와 동작 |
|---|---|
| 화면 | `apps/frontend/src/app/agent-demo/page.tsx`의 `AgentDemoPage()`는 시연 토큰 설정이 있을 때 `AgentDemo`를 렌더링한다. `AgentWorkspace`에서 공고와 프로필을 입력하고 `AgentDemo`에서 재생·결과·승인·일정을 본다. |
| Next.js 게이트웨이 | `apps/frontend/src/app/api/agent-demo/route.ts`의 `POST()`가 `capture`, `text`, `import`, `assess`, `profile`, `step`, `start`, `approve`, `reject`를 분기한다. `captureJobUrl()`은 공고 URL에서 읽을 수 있는 정보를 가져온다. `proxy()`는 HttpOnly 서명 쿠키의 세션과 서버 간 토큰을 루프백 FastAPI에 전달한다. URL 수집은 여기서 일어난다. |
| FastAPI 세션 경계 | `app/main.py`의 `create_app()`이 `demo_routes()`를 등록한다. `app/demo.py`의 `authorize()`와 `session_for()`가 `demo:<UUID>` 범위에서 `DemoRepository`, `RunHistory`, `ApprovalStore`, `AgentManager`를 조립한다. 공고 저장이나 평가 요청에 계정 ID를 지정하는 브라우저 입력은 없다. 가져온 공고는 고정 내부 ID `workspace_user`, 가상 재생은 `phase2_bachelor`를 사용한다. |
| Python 실행 관리자 | `app/agents/evaluation.py`의 `AgentManager.run()`이 실행 ID, 잠금, 제한 시간, 오류, 기록을 관리한다. `assess()`가 이벤트 중복, 공고 버전, 프로필, 이전 평가, 검증 캐시를 확인한다. 시연에서는 `ApprovalStore.action_history()`로 마지막 제안과 실제 일정에 연결된 승인 결과를 별도로 가져온 뒤 `Workflow.build()`와 `graph.ainvoke()`를 호출한다. |
| Deep Agents Manager | `app/agents/workflow.py`의 `Workflow.build()`가 `create_deep_agent()`로 그래프를 만든다. 두 하위 작업은 `RunnableLambda`로 등록되며, 그 안의 `verify()`와 `personalize()`가 각각 LangChain `create_agent()`를 실행한다. Manager가 보낸 자연어 위임 지시 대신 서버가 정한 공고·프로필을 하위 작업에 넣는다. Manager에게 노출되는 조회·위임 도구는 `task`와, 이전 판단이 있을 때의 `read_previous_decision`으로 제한된다. |
| 결정과 승인 | `app/agents/policy.py`의 `final_decision()`이 구조화된 제안을 제약한다. 시연에서 저장 콜백 `ApprovalStore.append()`가 실행과 승인 대기를 함께 기록한다. 별도 HTTP 요청이 `ApprovalStore.respond()`를 호출하여 승인·거절을 처리한다. 분석 그래프는 승인 전에 이미 끝난 상태다. |

이 표에서 `app/`은 `services/agent/app/`을 가리킨다. `POST /agent/run`, `GET /agent/runs/{run_id}`, Phase 1의 `POST /agent/run/legacy`는 `fixture_evaluation=True`일 때만 열리는 평가 경로다. 일반 `create_app()`에서는 이 경로가 403을 반환한다. Phase 1의 `app/agents/manager.py:run_agent()`와 `app/tools/posting.py:posting_tools()`는 세 읽기 도구를 쓰는 자유문 프로토타입이며, 아래의 구조화된 시연 파이프라인과 별도로 남아 있다. 과거 독립 리뷰의 익명 프로필·이력 조회와 JSON 덮어쓰기 지적은 그 리뷰 시점의 실행 경로에 해당한다. 현재 로컬 시연 경로에는 세션 경계와 SQLite가 있고, 운영 계정 인증은 별도 과제다.

### 모델과 일반 코드의 판단 범위

| 역할 | 모델이 판단하는 것 | 코드가 검사하거나 계산하는 것 |
|---|---|---|
| Verification | 플랫폼 요약과 원문의 충돌, 직무와 요구 조건의 해석, 추가 자료 선택, 인용과 불확실성 제시 | `DocumentLookup`의 현재 공고 자료 허용 목록과 조회 한도, `validate_verification()`의 인용 존재·유일 ID·현행 근거·마감 값, `semantic_issues()`의 명시적 필수·우대 표지, 직무·공통 범위, 조건 누락·축약, 종료·정정 단서 |
| Personal | 필수 조건별 `met`·`unmet`·`unknown`, 기술·경험 적합성, 선호도, 커리어 가치 | `validate_personalization()`이 직무·필수 조건 ID와 프로필 참조를 확인한다. `PersonalRole.eligibility`는 미충족을 `ineligible`, 미확인을 `unknown`, 확인된 조건의 충족을 `eligible`로 계산한다. 빈 조건은 기본 `unknown`이며 현행 문서에서 적용 가능한 `unrestricted_evidence`를 Python이 확인한 경우만 `eligible`이다. 참조 필드가 결론을 실제로 지지하는지까지 검사하는 규칙은 없다. |
| Manager와 Decision Gate | 단계 호출, 가능한 과거 요약 조회, 직무 후보와 행동 제안, 추천·보류 이유 | `final_decision()`이 검증·마감·자격·직무 범위와 등록 상태를 검사한다. 일정이 있을 때는 적용된 평가를 갱신 기준으로 삼고 직전 거절도 확인한다. 최종 시각은 그래프가 완료된 뒤 다시 읽는다. 모델은 유효한 기회에서 직무를 제한하거나 `hold`·`silence`를 선택할 수 있다. |

**조회와 재검증은 두 단계다.** `DocumentLookup.tools()`는 공식 JD, 관련 문서 목록, 직무 문서, 첨부, 이전 버전, 정정 공지용 도구를 제공한다. 저장된 공고에 연결된 문서를 `FixtureRepository.read_original_jd()` 또는 `WorkspaceRepository.read_original_jd()`로 읽는다. 같은 문서는 한 번만 시도하고, 추가 자료는 목록 조회가 선행되며 목록도 한도를 소비한다. 모델 도구의 입력은 저장소 문서 ID이고 웹 수집이나 기업 조사 권한은 제공되지 않는다. Personal은 자료 조회 도구 없이 검증 결과와 `user_id`를 제외한 프로필을 받는다. Manager는 단계별 요약과 과거 행동·직무·마감 요약을 읽으며 JD 전문은 받지 않는다.

첫 번째 재확인은 Verification 안에서 모델이 추가 문서를 골라 읽는 것이다. 두 번째는 구조와 인용 검사를 통과한 결과에 의미 규칙이 문제를 발견했을 때의 `verification:semantic_recheck`다. 이때 `verify()`가 지적 사항 최대 12개, 이전 구조화 결과, 이미 읽은 자료를 재검증 Agent에 한 번 제공한다. 이 Agent에는 문서 도구가 없다. 재검증 출력도 `validate_verification()`을 다시 통과해야 한다. 처음부터 인용이 성립하지 않거나 문제가 남아 있으면 검증 결과가 없거나 `uncertain`으로 남고 `final_decision()`이 보류한다. 모델 호출 예외·시간 초과는 별도 실행 오류로 기록될 수 있다. 검증·개인화 하위 호출에는 중복 제한이 있고 그래프마다 반복 한도가 있다.

### 저장 위치와 책임

| 데이터 | 위치와 소유권 단위 |
|---|---|
| 가상 공고·프로필·공식 JD | `services/agent/fixtures/jobs/`, `job_revisions/`, `profiles/`, `documents/`의 JSON·Markdown. `FixtureRepository`가 읽는다. |
| 실제 입력 원문·버전·프로필 | 기본 `services/agent/.agent-state/runs.sqlite3`의 `workspace_postings`, `workspace_documents`, `workspace_profiles`. 브라우저 세션 범위로 구분하며 원문과 최신/과거 버전을 보존한다. 프로필 본문은 프로필 테이블에 두고, 평가 기록에는 입력 프로필 대신 참조·결과를 남긴다. |
| 평가 이력·제안·시연 일정 | 같은 DB의 `runs`, `approvals`, `calendar`. `RunRecord`는 실제 사용한 버전과 공고·프로필 지문을 함께 저장한다. `evaluation` 범위의 옛 `runs.json`은 호환 로딩 경로가 있다. 가상 재생 진행과 백그라운드 작업은 프로세스의 `ReplaySession`도 사용한다. |
| 기존 ROUTE 일정 | 홈의 `useJobStorage()`가 게스트 `LocalJobRepository(window.localStorage)` 또는 로그인 사용자 `SupabaseJobRepository`를 선택한다. `jobs_owner_access` RLS와 `(user_id, source_url_key)` 유일성은 기존 Supabase `jobs`에 적용된다. Agent의 세션 ID는 Supabase `auth.uid()`와 연결되지 않는다. |
| 공개 평가 자료 | `services/agent/evaluation/public_inputs.json`, `public_expected.json`. `app/benchmark.py`가 읽으며 모델에 주는 자료는 입력과 가상 프로필로 구성한다. 기대값은 평가 코드에서만 사용한다. |

## 3. 실제 실행 흐름 사례

### Case A · 신규 공고의 추천과 승인

실행이 검증된 예시는 재생 첫 단계의 가상 공고 `phase2_08`이다. 자료는 `# API 개발`, `필수: 학사 이상`, `마감: 2099-03-31 18:00 KST`를 포함한다. 가상 프로필은 학사 졸업이다. [공고](../../services/agent/fixtures/jobs/phase2_08.json) · [JD](../../services/agent/fixtures/documents/phase2_08_jd.md) · [프로필](../../services/agent/fixtures/profiles/phase2_bachelor.json)

| 단계 | 입력과 실행 | 반환·상태와 다음 단계 |
|---|---|---|
| 1. 이벤트 | `AgentDemo.send("step")` → Next `POST()` → FastAPI `/demo/step` → `ReplaySession.step()`. 서버가 `job_discovered`, `phase2_08`, `phase2_bachelor`, 재생 위치에서 파생한 `event_id`로 `AgentEvent`를 만든다. | `AgentManager.run()`이 실행 ID를 발급하고 공고 버전·프로필과 이력을 확인한다. |
| 2. 검증·개인화 | Manager의 `task:verification` → `read_official_jd("phase2_08_jd")`. 인용과 조건이 유효하면 `task:personal`에 검증 결과와 프로필을 전달한다. | `VerificationResult`에 `api`, 필수 학력, 마감·인용이 남는다. 모의 출력은 학력 조건 `met`을 주고 `PersonalRole.eligibility`가 `eligible`을 계산한다. |
| 3. 제안 | Manager가 `DecisionProposal(action="recommend", role_ids=["api"])`를 제안하고 `final_decision()`이 `ELIGIBLE_OPPORTUNITY`를 확정한다. | `ApprovalStore.append()`가 `runs`와 `approvals`에 같은 실행 ID로 기록한다. `draft_from_assessment()`의 초안은 API 개발, 2099-03-31 18:00이다. 화면에는 `pending`이 표시되고 일정은 아직 없다. |
| 4. 사용자 승인 | `AgentDemo.send("approve", runId)` → `/demo/approvals/{run_id}` → `ApprovalStore.respond()`. 실행의 세션과 사용자, 현재 버전·지문, 마감, 자격, 초안을 다시 확인한다. | 동일 DB 트랜잭션에서 `approved` 이력과 일정 쓰기, 최종 `completed`를 처리한다. `calendar_job_id`가 응답에 붙으며, 화면이 상태를 다시 읽어 `validateDraft()`와 `Calendar`로 3월 31일을 표시한다. 동일 응답 재요청은 이미 저장된 결과를 반환한다. 거절은 `rejected`만 기록한다. |

실제 공고는 `AgentWorkspace.add()` → Next `POST()` → `/demo/postings` → `WorkspaceRepository.save_postings()`에서 `local_…` ID와 `v_…` 버전을 먼저 받는다. 이후 평가 버튼을 누르거나, 가져올 때 옵션을 선택하여 `ReplaySession.assess_imported()`가 기존 평가 함수를 호출할 수 있다. 자동 경로는 저장에 성공한 버전이 여전히 최신일 때만 적용되며 동일 버전과 프로필의 기존 평가를 확인한다. 프로세스가 중단된 작업은 수동 평가로 다시 실행할 수 있다. 기본 모의 모델 실행에서 실제 입력에는 `DOCUMENT_UNAVAILABLE` 또는 `MODEL_REQUIRED`가 남는다. `-Live`를 선택해 실제 모델을 연결한 환경에서는 자동 평가 옵션도 실제 모델을 사용할 수 있다. 본문만 입력하는 경우에도 저장·평가는 가능하며 승인 가능한 초안에는 회사명과 URL이 필요하다.

### Case B · 수집 정보와 공식 자료 충돌, 추가 근거 확인

재생 세 번째 단계의 `phase2_08` 개정본이 실제 fixture 예시다. 수집 레코드는 마감일을 `2099-04-07`로 제공한다. 현재 JD 본문에는 `2099-03-31 18:00 KST`가 남아 있고 최신 정정 공지를 참조하라고 쓰여 있다. 정정 문서는 `기존 2099-03-31에서 2099-04-07 18:00 KST로 연장합니다.`라고 명시한다. [개정 수집 레코드](../../services/agent/fixtures/job_revisions/phase2_08/revised.json) · [개정 JD](../../services/agent/fixtures/documents/phase2_08_revised.md) · [정정 공지](../../services/agent/fixtures/documents/phase2_08_amendment.md)

1. `ReplaySession.step()`이 `job_updated`, `revision="revised"`를 전달한다. `AgentManager.assess()`가 개정 `JobCandidate`와 문서 지문을 읽고, 첫 실행과 내용이 달라 Verification을 다시 실행한다.
2. `verify()`는 수집 JSON을 `platform_summary`로 받는다. 모의 모델이 `read_official_jd("phase2_08_revised")`, `list_related_documents()`, `read_amendment("phase2_08_amendment")`, `read_previous_version("phase2_08_jd")`를 호출한다. 각 도구는 출처 메타데이터와 해당 저장 문서를 돌려주며, 성공·실패는 도구 이력에 남는다.
3. `VerificationResult`가 차이가 있던 날짜의 인용, 현행 정정 근거, 확정 마감 `2099-04-07 18:00 Asia/Seoul`을 담는다. `validate_verification()`은 현행 자료에 날짜와 시각이 있는지 확인한다. `semantic_issues()`는 인식 가능한 정정 날짜를 현행 기준으로 삼고, 이전 버전은 비교용으로만 사용한다. 이 사례에서 정정 문서 조회가 해결 단계다. 조건 분류 오류 등 의미 불일치가 남을 때에만 별도의 1회 재검증이 추가된다.
4. 자료가 충분하고 구조·근거가 유효하면 Personal을 거쳐 이전 상태에 맞는 제안으로 간다. 필요한 첨부나 정정을 읽을 수 없어 결론이 `uncertain`이거나 근거 검사에 실패하면 `hold`가 저장된다. `phase2_06`은 학력 요건을 본문에서 찾을 수 없어 지원자격표만 읽고, 옆의 업무소개 문서는 읽을 필요가 없는 별도 사례다. [첨부 사례](../../services/agent/fixtures/jobs/phase2_06.json) · [의미 재검증 테스트](../../services/agent/tests/test_evaluation.py#L275)

### Case C · 중복 입력, 중요 변경, 오래된 승인

| 상황과 입력 | 실행 함수·도구 | 반환·저장·화면 |
|---|---|---|
| 같은 공개 URL과 내용 재입력 | `WorkspaceRepository.save_postings()`가 URL 키로 공고 ID를 찾고 본문·메타데이터의 버전을 비교한다. 수집 시각·문서 조회 시각은 버전 계산에서 제외한다. | 현재 버전과 같으면 기존 `StoredPosting`을 반환한다. 자동 평가 옵션을 함께 사용해도 현재 버전과 프로필이 이미 평가된 상태라면 기존 실행 기록을 사용한다. URL이 없으면 같은 내용 버전이 일치할 때만 자동으로 같은 공고가 된다. |
| 동일 평가 이벤트 재전달, 또는 재생 2단계처럼 ID가 다르지만 상태가 동일 | `AgentManager.assess()`가 성공한 같은 `event_id`와 요청 일치 여부를 먼저 확인한다. 그다음 공고·문서·모델·정책 지문과 프로필 지문이 직전 평가와 같고 직전 판단이 `hold`가 아닌지 검사한다. | `silence / DUPLICATE_EVENT`. 그래프·도구·승인 없이 새 실행 이력만 남는다. 동일 ID와 다른 요청이면 `EVENT_ID_CONFLICT` 결과다. 이전 보류를 다시 평가하려면 새 이벤트가 필요할 수 있다. |
| 같은 공고의 새 자료 또는 프로필 변경 | 가져온 새 버전은 `ReplaySession.assess_posting()`이 `job_updated`로 판별한다. 프로필 저장은 이미 평가한 공고에 `profile_updated`를 큐에 넣고, 사실 지문과 캐시가 유효하면 검증을 재사용한다. 변경된 사실은 Case B처럼 다시 확인한다. | Case B처럼 마감에 중요한 변경이 있으면, 이미 승인·등록한 공고는 `update`, 미등록 공고는 `recommend` 후보가 된다. 거절된 상태와 마감·조건·사용자 평가가 동일하면 `NO_MATERIAL_CHANGE`다. `ReplaySession.view()`가 이전 마감과 조건 변경을 표시한다. |
| 변경 승인 또는 이전 제안 승인 | 새 제안에 `ApprovalStore.respond()` → `_validate_current()` → `_write_calendar()`를 실행한다. 기존 일정이 있으면 동일 ID로 수정한다. 이후 실행의 지문이 다르거나 가져온 최신 버전·원문·프로필이 이미 바뀌면 이전 제안은 유효하지 않다. | 가상 API 개발 일정이 3월 31일에서 4월 7일로 이동하고 상태는 `completed`가 된다. 오래된 제안은 승인 요청 시 `failed`로 남고 일정이 바뀌지 않는다. 새 입력 직후 오래된 `pending`을 화면에서 미리 숨기는 처리는 없다. |

관련 동작은 한 테스트에서 최초 추천, 다른 세션 접근 차단, 재승인, 중복 침묵, 동일 ID 일정 갱신까지 확인한다. 별도 테스트는 이미 달라진 원문과 오래된 제안을 확인한다. [승인과 중복](../../services/agent/tests/test_demo.py#L59) · [이전 제안](../../services/agent/tests/test_demo.py#L113) · [실제 입력 자체의 버전 격리](../../services/agent/tests/test_workspace.py#L29)

## 4. 초기 설계와 구현의 차이

변경 이유의 근거가 코드나 기존 문서에 있으면 그 내용을 적었다. 나머지는 동작이 해결하는 제약과 그에 대한 평가다.

| 최초 설계 의도 | 실제 구현 | 차이점 | 변경 이유 | 적절성 |
|---|---|---|---|---|
| 기존 ROUTE와 Supabase를 활용해 사용자별로 반영 | 분석·승인·로컬 일정·프로필은 SQLite, ROUTE 홈은 `useJobStorage()` | 계정 ID, 일정 원장, RLS가 연결되지 않았다. | 실제 계정 인증 계약이 준비되기 전에 로컬 저장·동시 쓰기·멱등성을 검증하기 위한 선택이다. | 해커톤 로컬 시연에는 적절하다. 제품 연동 기준에서는 가장 큰 공백이다. |
| Deep Agents 또는 LangGraph의 HITL 활용 | 그래프 완료 후 `ApprovalStore`가 별도 승인 상태와 기록을 관리 | `interrupt_on`, checkpointer, 그래프 resume 없이 승인한다. `approved`는 한 트랜잭션 안의 전이 이력이다. 거절은 있고 취소·완료 후 되돌리기는 없다. | 분석 그래프에 쓰기 도구가 없고 사용자 입력은 나중에 HTTP로 도착한다. SQLite에 결과와 이력을 함께 둘 수 있다. | 현재 행동 종류에는 적절하다. 캘린더 쓰기는 원자적이지만 승인 전에 제안 만료를 UX에 반영하는 여지가 있다. |
| Manager가 이벤트에 맞춰 필요한 작업을 결정 | 모델은 제한된 `task` 호출, 과거 요약 조회, 직무·행동 제안을 담당 | Python이 시작·중복·캐시·최종 행동을 미리 제한한다. 하위 실행에 필요한 입력도 Python이 고정한다. | 권한과 순서를 예측 가능하게 하고 추천 오류가 저장으로 이어지는 것을 방지한다. | 자료 선택에는 자율성이 의미 있다. 고정 파이프라인의 배차·최종 행동 제안까지 모델에 맡길 필요는 다시 검토할 만하다. |
| Decision Gate로 사용자 개입 판단 | `final_decision()`이 종료, 시간대, 자격, 중요 변경, 이전 조회, 대상 직무와 실제 일정 등록을 검사 | 과거 평가와 실제 등록 상태를 각각 사용한다. 자격이 있어도 모델은 `hold`·`silence`를 제안할 수 있다. | 사용자가 실제로 등록한 일정에만 변경 행동을 제안하고, 동일 상태의 거절 제안을 되살리지 않기 위해서다. | 승인하지 않은 마감 변경을 새 추천으로 정확히 설명할 수 있다. |
| 공고 사실 검증과 사용자 개인화의 책임 분리 | Verification은 공고 저장 자료만, Personal은 검증 결과와 프로필만 받는다. | Personal의 기업 추가 조사는 구현되지 않았다. Python은 프로필 참조의 형식을 확인하지만 결론의 진실성을 독립 판정하지 않는다. | 제한된 자료와 권한으로 개인화와 검증을 분리하고 사실 검증을 재사용한다. | 분리는 유지한다. 실제 평가에서 학력·경력 오판과 누락이 어느 단계에서 발생하는지 측정해야 한다. |
| 복수 직무를 구분하며 기존 URL 중복 처리와 호환 | URL과 버전으로 공고를 저장하고, 평가 안에는 모델 생성 `role_id`를 둔다. 같은 공고의 선택된 여러 직무는 한 일정의 제목으로 합친다. | 영속적인 공고·직무 복합 키와 직무별 독립 일정은 없다. 기존 ROUTE와 로컬 Agent의 URL 정규화 구현도 두 곳에 있다. | 기존 한 URL 한 공고 제약을 유지하고 스키마 변경을 피했다. | 데모의 한 일정에는 단순하다. 직무별 마감과 반복 검증에서 직무 식별자를 안정화할 기준이 필요하다. |
| 변경되거나 중복된 공고에 필요한 경우에만 개입 | 이벤트 ID, 공고·프로필 지문, 결과 시그니처를 검사한다. 재생과 실제 입력의 선택적 자동 평가를 제공한다. | 자동 재생은 고정 fixture다. 실제 입력은 가져오기 요청에서 자동 평가를 선택할 수 있다. `silence`는 이력에 표시된다. | Collector를 제외하고 로컬 재현성과 중복 제어에 집중했다. | 해커톤에는 적절하다. 마감 종료와 이미 등록된 일정의 후속 처리는 별도 정책이 필요하다. |
| 승인하면 ROUTE 캘린더에 반영 | `draft_from_assessment()`가 호환 초안을 만들고, `/agent-demo`가 같은 `Calendar`를 읽기 전용으로 렌더링한다. | 기존 `JobRepository.save()`와 홈 일정 데이터는 건드리지 않는다. `AnalysisResult`는 URL 수집 메타데이터에 쓰이고 검증 Agent의 `VerificationResult`와 별개다. | 기존 ROUTE 동작과 운영 DB를 보존하면서 흐름을 보여주기 위한 연결이다. | 데모에 적절하다. 실제 ROUTE 계정 연동으로 소개하면 데이터 경계를 오해하게 된다. |
| 실제 사용자와 가상 평가 분리 | 기본 실행은 scripted replay, 가져온 공고는 오프라인 보류. `-Live`는 같은 로컬 화면에서 실제 모델을 사용하도록 구성한다. | `-Live`도 로그인 계정 모드는 아니다. 개인 프로필 워크스페이스는 LangSmith 추적을 비활성화한다. 평가 전용 API는 기본 앱에서 차단한다. | 실제 비용·프로필 전송을 통제하고 가상 데이터로 재현 가능한 증거를 마련했다. | 운영 전까지 구분을 유지한다. 시연 화면은 실제 페이지 검증과 모의 판단의 경계를 계속 표시해야 한다. |

## 5. 구현 과정에서 독자적으로 구체화한 결정

사용자가 요청한 범위와 안전 조건은 대화에 명시됐다. 아래는 그 조건 안에서 소유자가 각각 선택한 기록을 확인할 수 없었던 구현 기본값과 정책이다.

- 승인 모델은 그래프 체크포인트 대신 세션별 SQLite를 선택했다. 세션과 가상 사용자 ID를 분리하고 일정은 세션당 공고·URL 기준 하나로 제한했다. URL의 fragment와 일부 추적 매개변수는 키에서 제외한다.
- 변경은 불변 버전과 문서 내용 지문으로 추적한다. URL 없는 입력은 동일 내용일 때만 자동 중복으로 본다. 이전 버전과 동일한 내용이 다시 들어오면 최신으로 되돌리지 않고 과거 버전 충돌을 반환한다.
- 마감 시간이 명시됐는데 시간대가 없거나, 날짜만 있고 해당일에 도달하면 보류한다. 공식 종료는 침묵으로 처리한다. 정보 부족으로 실패한 호출과 정책상 보류를 분리한다.
- 검증 재사용 기본값은 3,600초, 추가 자료 조회 한도 기본값은 6이다. 목록도 한도에 포함된다. 명시적 의미 오류는 최대 한 번 재검증하고, 사용자 프로필 내용은 LangSmith 실행에 보내지 않도록 로컬 작업공간 경로에서 추적을 끈다. 실제 `-Live` 개인화에서는 제공한 프로필 내용이 모델 공급자에 전달된다.
- 실제 공고는 저장 후 수동 평가를 기본으로 두고, 요청마다 자동 평가를 선택할 수 있게 했다. 비교 평가에는 공개 발췌와 가상 프로필을 쓰고 재현을 위해 기준 시각을 고정했다. 비교 CLI 사례는 승인을 수행하지 않으므로 등록되지 않은 마감 변경의 기대 행동은 다시 `recommend`다.

## 6. 개선하거나 제거할 후보

아래는 코드 검토 결과이며 이 문서 작업에서 변경하지 않았다.

| 후보 | 판단과 근거 |
|---|---|
| 모델 배차와 최종 제안의 중복 | `AgentManager`가 이미 이전 상태와 검증 캐시를 읽고 `final_decision()`이 예상 행동을 계산한다. 그런데 `update`를 위해 모델의 `read_previous_decision` 호출까지 요구한다. 모델이 조회를 빼먹으면 유효한 변경도 보류된다. 순서는 코드가 정하고 Verification의 추가 문서 선택에 모델을 쓰면, 여러 모델 왕복과 실패 지점을 줄일 수 있다. 명시적 종료도 개인화 단계 전에 판정할 여지가 있다. 비용 개선 폭은 아직 측정하지 않았다. |
| 승인 후 일정의 수명 | 갱신은 적용된 평가와 남아 있는 일정의 존재를 기준으로 판단한다. 승인 시점에 일정이 사라졌으면 실패로 기록한다. 종료된 공고의 `silence`는 등록된 일정에 종료 표시를 하지 않는다. 취소와 종료 상태는 별도 정책이 필요하다. |
| 근거의 신뢰와 해석을 혼용 | `origin`은 입수 방식이고 발행 주체 인증은 제공하지 않는다. 빈 필수 조건은 명시적 근거가 없으면 `unknown`으로 처리하지만, 일부 조건만 누락한 경우는 여전히 문서 구조와 의미 규칙의 인식 범위에 의존한다. 정당한 요약이 원문 절 동등성 규칙에 걸릴 수도 있다. 실제 공개 사례와 독립 정답으로 확인할 과제다. |
| 수집과 문서 버전의 기준 | `captureJobUrl()`은 기존 분석 경로에서 얻은 회사·직무·마감 메타데이터와 초기 페이지에서 추출한 본문을 따로 반환한다. OCR이나 사이트별 공개 API에서 필드가 확인되어도 일치하는 JD 본문이 없을 수 있다. 가져온 공고는 과거 버전을 보관하지만 새 버전에 이전 버전을 자동으로 관련 문서로 붙이지 않는다. Agent의 문서 도구와 사용자의 버전 열람이 서로 다른 범위를 본다. |
| 로컬 이력과 데모 저장소의 복잡도 | `RunHistory.records()`가 범위 전체 응답을 재구성하고, `ReplaySession.view()`가 이력·이전 결과·공고·승인·일정을 묶어 약 1.4초 간격 폴링에 응답한다. `Workflow`는 클로저 안의 변경 가능한 상태를 사용하고 UI는 Python 스키마의 일부를 자체 타입으로 다시 정의한다. 소규모 시연에는 동작하지만 이력이 커지거나 모델 실패가 다양해지면 디버깅과 호환 유지 부담이 커진다. |
| Phase 1과 평가 경로 중첩 | `manager.py`의 자유문 legacy, `app.evaluate`의 fixture 평가, `benchmark.py`의 비교 평가, 브라우저 replay가 모두 남아 있다. 사용자 가치 증명에는 현재 검증 파이프라인과 비교 평가가 핵심이다. Phase 1 경로는 호환 필요 여부를 확인한 뒤 격리하거나 정리할 후보다. SQLite는 사용자 승인 원자성을 해결하므로 우선 제거할 대상이 아니다. |
| 모의 모델에 기대는 신뢰 | `scripted_model.py`는 공고 ID와 시나리오에 맞는 고정 도구 순서·답안을 사용한다. 회귀 테스트에서 검증 실패와 승인 차단을 잘 드러내지만, 모델의 자발적 자료 선택이나 해석 정확도는 측정할 수 없다. 비교 평가의 일부 자동 채점도 문자열 단서와 정답 ID에 의존하므로 실패 표본을 사람이 읽어야 한다. |

추가로, 중복 검사에서는 동일 지문 여부를 마감 판단보다 먼저 본다. 시간이 지나 마감을 넘겨도 같은 자료의 반복 이벤트가 새 `RECRUITMENT_CLOSED` 판단 대신 `DUPLICATE_EVENT`가 될 수 있다. 승인 경로에는 현재 시각 검사도 있으므로 그 결과를 이용해 기한이 지난 제안을 승인할 수는 없다. 평가 이력의 상태 갱신과 사용자 행동을 각각 판단해야 하는 예다.

## 7. 현재 완료 수준과 검증 범위

| 상태 | 현재 확인된 범위 |
|---|---|
| 실제 구현 및 실행 검증 완료 | Windows 로컬 Next.js와 FastAPI 실행, 브라우저 작업공간의 입력·자료 열람·프로필·오프라인 보류, 실공고 공개 URL 캡처 성공과 본문 미확인 안내, SQLite 저장과 세션 구분. 이전 실행에서 당근 공개 JD 본문을 저장했고, 토스 페이지에서 확인할 수 없었던 본문은 비워 뒀다. |
| 모의 모델로 검증 | 실제 Deep Agents 그래프와 도구 디스패치, `recommend`·`hold`·`silence`·`update`, 승인·거절·중복 승인·오래된 제안 차단, 브라우저 일정 등록과 동일 ID의 마감 이동. 승인 시 실제 로컬 DB 쓰기 및 `Calendar` 렌더링은 동작했고 추천·검증 출력은 모의 모델이 제공했다. |
| 구현됐지만 실제 환경에서 미검증 | `-Live`의 OpenAI 기반 실제 공고 평가 및 승인 흐름, 실제 모델의 원문 선택·해석·개인화 정확도, 실모델 A/B 평가와 토큰·시간·비용, 평가 범위의 LangSmith trace 송신 및 하위 span 확인. 코드에는 선택적 trace·로컬 실행 ID와 사용량 기록이 있다. 개인 작업공간에서는 trace를 비활성화한다. |
| 인터페이스 준비 | Python `JobDraft`와 Frontend `validateDraft()`의 호환, 기존 Supabase 사용자 일정 모델과 RLS를 연동에 사용할 수 있다. Agent 승인 이후 기존 홈 저장소로 전달하고 인증 주체를 검증하는 어댑터는 없다. |
| 미구현 | Collector, 로그인 계정 기반 Agent 프로필·이력과 실제 계정 캘린더 저장, 기업 정보 조사 도구, 취소·승인 철회, 이미 승인된 일정의 자동 종료 처리, 지원 완료 상태 및 후속 이벤트. |

**합의 반영 후 실행 증거**는 Agent 오프라인 pytest 94개 통과·11개 제외, Agent 전용 Edge 4개 통과, Ruff·TypeScript·Next.js 빌드 통과다. 로컬 서버에서 시연 페이지와 Agent `/health`의 HTTP 200을 확인했다. 회귀에는 거절 후 무의미한 변화와 중요 변경, 승인 전에 일정이 사라진 경우, 필수 조건 누락과 자격 제한 인용의 직무 범위, 가져오기 자동 평가와 중복 요청이 포함된다. 비교 CLI는 `synthetic_update`의 실행 계획만 출력했다. 공개 사례 21건과 합성 제어 4건은 실제 모델 평가와 별개이며, 공개 정답의 제2검토가 남아 있다. [Edge 흐름](../../apps/frontend/tests/e2e/agent-demo.spec.ts) · [데이터와 정답 검수](agent-public-corpus.md) · [평가 재현](agent-workspace.md#비교-평가)

## 8. 프로젝트 소유자를 위한 코드 읽기 순서

처음에는 아래 여덟 파일만 읽고, `phase2_08` 이벤트와 `run_id`가 끝까지 어떻게 이어지는지 따라가면 된다.

| 순서와 파일 | 핵심 함수와 입출력 | 연결과 이해할 결정 |
|---|---|---|
| 1. [Next.js `route.ts`](../../apps/frontend/src/app/api/agent-demo/route.ts) | `GET()`, `POST()`, `proxy()`는 화면의 `action`과 공고·실행 ID를 FastAPI 요청으로 변환한다. 상태 JSON과 세션 쿠키를 반환한다. | `AgentWorkspace`, `AgentDemo`, `captureJobUrl()`, `/demo`와 연결된다. 세션 신원은 브라우저가 보낸 사용자 ID에서 오지 않는다. |
| 2. [`demo.py`](../../services/agent/app/demo.py) | `demo_routes()`, `session_for()`, `ReplaySession.step()`, `assess_posting()`, `view()`가 입력을 `AgentEvent`와 화면 상태로 바꾼다. | `WorkspaceRepository`, `RunHistory`, `ApprovalStore`, `AgentManager`를 한 범위로 묶는다. 가상 재생과 실제 가져온 공고에서 모델 호출 조건이 다르다. |
| 3. [`evaluation.py`](../../services/agent/app/agents/evaluation.py) | `AgentManager.run()`, `assess()`, `job_fingerprint()`가 이벤트를 받아 중복·버전·캐시를 확인하고 `AssessmentResponse`를 만든다. | `Workflow`, 정책, 이력 저장을 연결한다. Python 실행 관리자와 그래프 Manager가 별도 책임을 가진다는 점을 확인한다. |
| 4. [`workflow.py`](../../services/agent/app/agents/workflow.py) | `Workflow.build()` 안의 `verify()`, `personalize()`, `read_previous_decision()`은 검증 결과·개인화 결과·과거 요약을 만들고 Manager가 `DecisionProposal`을 낸다. | `DocumentLookup`, `semantic_issues()`, LangChain·Deep Agents와 연결된다. 사실 확인에는 프로필이 없고 Personal에게는 문서 도구가 없다. |
| 5. [`verification.py`](../../services/agent/app/tools/verification.py) | `document_references()`, `DocumentLookup.tools()`, `_read()`가 문서 ID를 검사하고 자료·조회 상태를 반환한다. | `FixtureRepository`나 `WorkspaceRepository`에서 읽는다. 공개 URL 수집과 모델의 자료 조회는 서로 다른 경로다. |
| 6. [`policy.py`](../../services/agent/app/agents/policy.py) | `validate_verification()`, `validate_personalization()`, `final_decision()`은 근거·개인화·제안을 검증하고 최종 행동과 사유를 만든다. | `semantics.py`와 `PersonalRole.eligibility`를 참고한다. 지원 가능과 사용자에게 추천할지, 일정에 쓰는 일은 서로 다른 판단이다. |
| 7. [`approval.py`](../../services/agent/app/repositories/approval.py) | `append()`, `respond()`, `_validate_current()`, `_write_calendar()`가 실행을 승인 대기, 거절 또는 일정 쓰기로 연결한다. | `RunHistory`와 `draft_from_assessment()`를 사용한다. 이전 판단의 권한은 승인 시점에 다시 확인하고 처리된 요청은 기존 결과를 반환한다. |
| 8. [`agent-demo.tsx`](../../apps/frontend/src/components/agent-demo.tsx) | `AgentDemo()`의 `load()`와 `send()`가 상태를 조회하고 사용자 행동을 보낸다. 완료된 일정은 `Calendar`에 전달한다. | `AgentWorkspace`, `validateDraft()`, 게이트웨이와 연결된다. 화면 재사용과 데이터 저장소 재사용의 차이를 여기서 확인할 수 있다. |

두 번째 읽기에서는 실제 입력과 버전을 보려면 `WorkspaceRepository.save_postings()`, 홈과 계정의 차이를 보려면 `useJobStorage()`와 `SupabaseJobRepository`, 실행 증거를 보려면 `test_demo.py`의 `test_approval_update_rejection_and_isolation()`을 보면 된다.

## 9. 남은 결정과 다시 설계한다면

**유지할 구조**는 검증과 개인화 사이의 데이터 경계, 검증 결과와 인용의 저장, 결정 정책과 승인 실행의 분리, 승인 시 원문 버전·마감 확인과 멱등 처리, 기존 ROUTE 캘린더 UI와 `JobDraft` 계약이다. 이 경계는 단일 모델을 쓰더라도 프로젝트 핵심 가치와 연결된다. SQLite도 현재 로컬 시연의 재현성과 트랜잭션을 위해 유지할 수 있다.

**실제 모델 평가 이후 검토할 구조**는 분석 순서를 코드로 단순화하고, 모델이 JD의 구조화·추가 자료 선택·프로필 해석에 집중하게 하는 방안이다. 현재 단계 배차와 Manager는 유지한다. 서비스 연동 단계에서는 공고·직무의 안정된 ID, 계정 캘린더의 저장 원장, 멱등 실행 키를 먼저 결정해야 한다. 현행 승인·저장이 SQLite 한 트랜잭션에 있기 때문에 저장소를 분리할 경우 실패 후 재시도와 완료 상태의 계약이 필요하다.

### 해커톤 제출까지

1. 제출에서 보여줄 범위를 소유자가 확정한다. 현재 재현 가능한 범위는 실공고 입력과 모의 추천·승인·로컬 캘린더다. 실제 모델 키 및 평가 비용 사용이 허용되면 공개 정답을 제2검토하고 소수의 의미 오류·첨부·복수 직무·변경 사례부터 A/B 비교를 수행한다.
2. 조건 분류나 추천이 틀린 표본과 추가 조회가 필요한 표본을 읽어 실제 성능과 증거를 확보한다. 선택적 LangSmith 확인은 가상 프로필 평가로 수행하고 로컬 승인 증거와 별도로 제시할 수 있다. 평가가 없을 때는 기능·회귀 증거로 제출 범위를 표기한다.
3. 시연에서 `agent-demo` 일정과 ROUTE 홈 일정의 범위를 명시한다. 저장했지만 아직 평가되지 않은 공고와 보류된 공고를 구분한다. Collector와 계정 DB 연결은 현재 해커톤 증거에 포함되지 않는다.

### 장기 서비스 개발에서 소유자가 결정할 항목

1. 같은 URL에 여러 직무가 있을 때 일정 하나에 묶을지, 직무별로 마감과 승인 상태를 가질지, 플랫폼과 발행기관 URL을 어떻게 동일 공고로 연결할지 정한다.
2. 승인 이전 만료, 거절 후 재제안, 이미 등록된 공고의 종료·마감 변경, 사용자 승인 취소의 정책을 정한다. 정책을 기준으로 `recommend`와 `update`의 대상 및 실패 복구를 정의한다.
3. Supabase 인증으로 Agent가 사용자를 어떻게 확인할지, 프로필·원문·평가 이력을 어디에 얼마 동안 보관할지, 사용자가 동의한 정보만 모델에 전달하는 범위를 정한다. 기존 RLS와 동일 URL 제약은 로컬 테스트 DB에서 검증한다.
4. 공식 원문으로 인정할 출처 기준과, 사용자가 제공한 문서나 일부 발췌에서 어느 정도까지 사실을 확정할지 정한다. 실험으로 단계별 정확도와 비용을 얻은 뒤 Manager의 모델 호출을 얼마나 유지할지 결정한다. Collector는 이 저장·이벤트 계약 이후의 작업이다.
