# Career Agent 아키텍처

## Phase 1 실행 경로

```mermaid
flowchart LR
    E[공고 발견 이벤트] --> API[FastAPI]
    API --> M[Deep Agent Manager]
    M --> T[세 가지 조회 도구]
    T --> F[Fixture Repository]
    F --> J[플랫폼 공고 JSON]
    F --> D[공식 JD Markdown]
    F --> P[사용자 프로필 JSON]
    M --> R[근거를 담은 직무별 최종 답변]
    M -. 선택 추적 .-> S[LangSmith]
```

`JobDiscoveredEvent`는 이벤트 유형과 공고·사용자 ID만 받는다. Agent는 `read_job_candidate`로 얻은 참조 ID를 `read_original_jd`에 전달하고, `read_user_profile`로 해당 사용자의 가상 프로필을 읽는다. Repository는 소스별 파일을 조회하고 입력 형식과 디렉터리 경계를 검사한다. 요약은 날짜 단위로 저장하고 공식 원문의 시각과 KST는 원문에 보존한다. 졸업 예정일의 원본 정밀도는 월 단위다.

Manager는 Deep Agents의 `create_deep_agent`와 LangGraph 실행을 사용한다. Harness Profile로 기본 파일·셸·위임 도구를 제외하고, 호출 미들웨어에서 조회 도구 이름을 검사한다. 이벤트에서 지정한 공고와 프로필, 해당 공고가 참조하는 원문만 조회할 수 있다. 프롬프트는 JD 본문을 외부 자료로 취급해 그 안의 지시를 따르지 않도록 한다. 서버는 각 조회 성공과 호출 로그를 확인하고, API 응답에 최종 답변의 텍스트와 실행 요약을 담는다. [Deep Agents 프로필](https://docs.langchain.com/oss/python/deepagents/profiles)

자격과 선호도 판단은 모델이 수행한다. 응답은 자유 형식 텍스트이며 조회 성공만으로 개별 판단과 인용의 정확성을 보장할 수 없다. 추적은 기본적으로 꺼져 있고 가상 데이터로만 검증한다.

## 최종 목표

```mermaid
flowchart LR
    E[입력 이벤트] --> M[Deep Agent Manager]
    M --> V[Verification Agent]
    V --> P[Personal Agent]
    P --> G[Decision Gate]
    G -->|사용자 개입 필요| H[Human in the Loop]
    H -->|승인| C[ROUTE Calendar]
    H --> L[승인 및 거절 이력]
    M -. 실행 추적과 평가 .-> S[LangSmith]
```

Verification Agent는 공식 출처·마감·세부 직무·조건 불일치를 근거와 함께 관리한다. Personal Agent는 검증 결과에 사용자 프로필, 선호와 지원 이력을 결합한다. Manager는 이벤트에 따라 필요한 Agent와 도구를 선택하며 Decision Gate가 사용자 개입 여부를 결정한다. 사용자가 승인한 항목은 기존 ROUTE 저장 흐름을 거쳐 캘린더에 표시된다.

후속 단계에서 필요한 계약은 출처 스냅샷과 직무별 근거, 사용자와 fixture 식별자 매핑, 자격·지원·결정 상태, 승인 후 멱등 쓰기다. 다중 직무 공고를 연동할 때는 현행 URL 중복 제한도 고려해야 한다. [기존 ROUTE 구조](current-system.md)
