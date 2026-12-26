# ROUTE Agent Phase 2 구현 안내

이 문서는 Phase 2 분석 흐름을 기록한다. 승인·SQLite 이력·캘린더와 현재 실행 방법은
[로컬 승인 시연](agent-mvp.md)을 참고한다.

Phase 2는 수집 공고와 공식 문서, 사용자 프로필을 읽어 직무별 적합성과 사용자 개입 제안을 계산한다. `recommend`와 `update`는 승인 대기 제안이다. 서비스가 변경하는 데이터는 로컬 실행 이력 파일이다.

## 전체 데이터 흐름

```mermaid
flowchart TD
    E["POST /agent/run"] --> M["AgentManager.run"]
    M --> H["이벤트 ID와 입력 상태 검사"]
    H -->|중복| S["silence"]
    H -->|평가 필요| G["Deep Agents Manager"]
    G -->|검증 재사용 가능| P["task personal"]
    G -->|신규 검증 필요| V["task verification"]
    V --> F["공식 JD와 필요한 보조 문서 조회"]
    F -->|검증 완료| P
    F -->|근거 부족| D
    P --> D["행동 제안과 Python 정책 검사"]
    G -. "필요 시 이전 판단 조회" .-> D
    D --> L["로컬 이력 기록 및 HTTP 응답"]
    S --> L
```

1. [main.py](../../services/agent/app/main.py)의 `assess_event`가 `AgentEvent`를 받아 `AgentManager.run`으로 전달한다. 요청의 필수 필드는 `event_type`, `job_id`, `user_id`다. `revision`과 UUID `event_id`는 선택이다.
2. [evaluation.py](../../services/agent/app/agents/evaluation.py)의 `AgentManager.assess`가 이전 실행과 fixture를 조회한다. 공고 내용, 문서 메타데이터, 모델 설정으로 공고 지문을 계산하고 프로필에도 별도 지문을 부여한다. 같은 이벤트 ID에 다른 요청을 보내면 HTTP 409가 반환된다. 동일 상태를 이미 평가한 경우는 모델 호출 없이 `silence`다.
3. [workflow.py](../../services/agent/app/agents/workflow.py)의 `Workflow.build`가 Deep Agents Manager와 두 `CompiledSubAgent`를 구성한다. Manager는 `task`로 하위 Agent를 호출하고 이전 판단이 필요하면 `read_previous_decision`을 호출한다. 각 하위 Agent는 LangChain `create_agent`와 `ToolStrategy`로 검증된 Pydantic 출력을 만든다. Manager와 하위 Agent 사이에는 상태와 결과 요약이 전달된다. [Deep Agents Subagents](https://docs.langchain.com/oss/python/deepagents/subagents) · [LangChain structured output](https://docs.langchain.com/oss/python/langchain/structured-output)
4. Verification은 플랫폼 요약과 현재 공고 문서에 접근한다. Personal은 서버가 검사한 검증 결과와 대상 프로필만 받는다. Personal의 입력에서 프로필 ID를 제외하고 Verification에는 프로필을 전달하지 않는다. 공통·직무별 필수 조건마다 평가 상태를 받고, 필수 조건 하나라도 `unmet`이면 해당 직무는 `ineligible`이다.
5. [policy.py](../../services/agent/app/agents/policy.py)의 `final_decision`이 모델 제안을 검증한다. 종료된 공고와 자격 미충족은 `silence`, 필수 정보나 근거 부족은 `hold`, 새 지원 기회는 `recommend` 후보다. 이미 지원 자격이 있었던 공고의 마감·요건·적합성에 중요한 변경이 있으면 `update` 후보다. `update`에는 이전 판단 도구 호출이 필요하다. 추천 및 업데이트 대상은 자격을 충족한 직무 ID로 제한한다.
6. [history.py](../../services/agent/app/repositories/history.py)의 `RunHistory.append`가 실행 요약을 로컬 파일에 기록한다. 응답의 `run_id`로 `GET /agent/runs/{run_id}`에서 해당 기록을 조회할 수 있다.

## 조회와 재검증

[verification.py](../../services/agent/app/tools/verification.py)의 `DocumentLookup.tools`가 공식 JD, 문서 목록, 세부 직무 문서, 첨부, 이전 버전, 수정 공지의 읽기 도구를 생성한다. 원문 및 관련 문서 ID는 현재 공고 fixture로 제한된다. 관련 문서 목록은 제목·종류·ID만 제공한다. 모델이 필수자격표나 마감 변경 공지처럼 필요한 근거를 골라 읽는다. 공식 원문이 누락된 경우에도 대체할 공식 문서를 고를 수 있다.

`AGENT_DOCUMENT_LOOKUPS`는 목록 호출과 보조 문서 읽기를 합산하며 기본값은 6회다. 공식 JD는 별도로 한 번 조회할 수 있다. 같은 ID로 재시도하면 이전 결과를 쓰도록 안내하고 로그에 기록한다. `AGENT_TIMEOUT_SECONDS`는 큐 대기와 그래프 실행에 공통으로 적용되며 기본값은 60초다. Manager와 각 서브그래프에도 단계 수 제한이 있다. 미확인 사실은 `null`, `unknown`, `uncertain`으로 표현한다.

`validate_verification`은 인용문이 실제 읽은 자료에 있는지 확인하고, 검증된 조건에는 공식 근거를 요구한다. 마감일·시각·시간대의 구체적인 값도 인용에서 확인한다. 현재 마감 시간대는 기존 ROUTE의 `Asia/Seoul`과 `UTC`를 지원한다. 근거 문장의 의미와 JD의 누락 여부는 모델 평가 대상이다. 충돌을 해결할 근거가 없으면 `hold`가 반환된다.

## 상태와 실행 기록

- 기본 기록 경로는 `services/agent/.agent-state/runs.json`이다. 별도 평가에는 `AGENT_STATE_PATH`를 지정할 수 있다. 파일은 같은 디렉터리에 임시 파일을 작성한 뒤 교체하며, 단일 서버 프로세스에서 이벤트 처리를 직렬화한다.
- 문서 캐시의 기본 유효기간은 3,600초다. 검증된 공고 지문이 같을 때 사용자 간에 Verification을 재사용할 수 있고 Personal은 새 프로필로 실행한다. 원문과 관련 문서의 지문에는 파일 내용의 SHA-256을 쓴다. `profile_updated`에서 버전을 생략하면 해당 사용자가 마지막으로 사용한 공고 버전을 사용한다.
- 기록에는 입력 이벤트, 실행 ID, 조회 자료와 도구 결과, 검증·개인화 결과, 행동 및 사유, 소요 시간, 제공된 토큰 통계, 오류와 재조회 로그가 들어간다. 프로필 원본, API 키, 모델 대화 전체와 내부 추론은 로컬 이력에 저장하지 않는다. 답변과 프로필 판단에 사용되는 근거 요약은 실행 기록에 포함되므로 서비스는 로컬 fixture용이다.
- LangSmith는 선택 설정이다. 클라이언트에서 입력·출력·메타데이터 숨김을 켠다. Phase 2의 LangSmith 업로드와 실제 모델 응답은 별도 검증이 필요하다. [LangSmith tracing](https://docs.langchain.com/langsmith/trace-with-langchain)

## 파일과 읽는 순서

| 순서 | 파일 | 주요 입력과 출력 |
|---|---|---|
| 1 | [app/main.py](../../services/agent/app/main.py) | FastAPI의 이벤트 요청 → 상태 코드와 `AssessmentResponse` |
| 2 | [app/agents/evaluation.py](../../services/agent/app/agents/evaluation.py) | `AgentManager.run(event)` → 중복 검사, 검증 재사용, 실행 기록 |
| 3 | [app/agents/workflow.py](../../services/agent/app/agents/workflow.py) | `Workflow.build(model)` → Manager 그래프와 두 하위 Agent |
| 4 | [app/tools/verification.py](../../services/agent/app/tools/verification.py) | `DocumentLookup.tools()` → 공고별 허용 읽기 도구와 조회 기록 |
| 5 | [app/agents/policy.py](../../services/agent/app/agents/policy.py) | `final_decision(...)` → 승인 여부, 행동, 사용자에게 보여줄 사유 |

`app/schemas/`에는 수집 공고 및 프로필, 구조화된 검증·개인화·행동·이벤트 모델이 있다. `app/agents/model.py`는 OpenAI 초기화와 추적 설정을 맡는다. `fixtures/`에는 평가용 입력 자료와 요청 순서가 있다. 기대 행동과 자격은 `tests/case_expectations.json`에 있어 Agent의 실행 도구가 읽을 수 없다. `tests/scripted_model.py`는 네트워크 없이 실제 그래프와 구조화 출력, 도구 바인딩을 실행하는 모의 모델이다.

## 기존 ROUTE와 연결

[기존 ROUTE 구조](current-system.md)의 `AnalysisResult.draft`, `sources`, `warnings`를 수집 이벤트에 연결할 수 있다. 수집 데이터는 공식 JD와 구분해 저장한다. 승인된 제안을 `JobDraft`로 전환할 때 검증한 회사·직무·마감·출처 URL을 매핑하고, 사용자별 준비 시간과 점수는 기존 ROUTE 흐름에서 처리한다. 공식 JD 시각이 불명확하면 `deadlineTime`은 `null`로 유지한다. Supabase의 동일 사용자·동일 URL 제약 때문에 다중 직무를 한 공고로 묶어 저장할지 승인 흐름에서 결정해야 한다. 실제 연결에는 인증된 사용자 매핑과 승인 이후 멱등 저장이 필요하다.
