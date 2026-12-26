# ROUTE Adaptive Opportunity Search Agent

비교 설계, 상세 검증 한도 민감도, 실제 실행 전 위험 및 수정된 예산 경로는 독립 리뷰에서 확인할 수 있다. [Adaptive Search 독립 코드 리뷰](adaptive-search-review.md)

## 무엇이 바뀌었나

기존 ROUTE는 사용자가 제공한 공고를 검증하고 개인화했다. 새 탐색 단계는 기술·희망 직무·산업군·공고 이력에서 탐색을 시작하고, 초기 결과의 중복과 자격 편중, 새 직무 표현, 누락한 범위를 보고 다음 검색을 정한다. 최종 검증과 사용자 승인은 기존 흐름을 사용하며, 승인된 일정은 기존 시연 SQLite와 Calendar에 반영된다. [기존 검증·승인 구조](design-alignment.md)

```mermaid
flowchart LR
  R[프로필·검색 요청·이력] --> P[Deep Agents Search Planner]
  P --> T[검색 API 또는 고정 가상 corpus]
  T --> S[결과·중복·실패·직무 표현]
  S --> P
  P --> F[기존 ROUTE 공개 URL 수집]
  F --> P
  P --> V[Verification 및 Personal]
  V --> P
  V --> A[승인 대기]
  A --> C[시연 캘린더]
  P --> H[부분 결과와 종료 사유]
```

## 실행 경로와 읽는 순서

1. `AgentSearch`가 `/api/agent-demo`에 검색 요청을 보낸다. Next 프록시가 해당 브라우저의 서명 세션을 FastAPI에 전달하고 `demo_routes.start_search()`가 로컬 작업을 시작한다. `GET /demo/search`는 현재 진행·종료를 반환한다. [Frontend](../../apps/frontend/src/components/agent-search.tsx) · [FastAPI 시연](../../services/agent/app/demo.py)
2. `SearchSession.build()`는 설치된 `create_deep_agent()`로 검색 그래프를 만든다. 모델은 `read_user_profile`, `read_known_jobs`, `read_search_history`로 맥락을 읽고 `search_web`, `inspect_search_results`, `fetch_job_page`, `verify_job_candidate`를 선택한다. 최종 구조화 출력 `SearchStop`은 종료 사유를 준다. 각 다음 검색은 질의·전략·이유·관련 결과 ID를 제공할 수 있다. 허용된 도구만 노출하고 일반 파일·실행·위임 도구는 제한한다. [검색 상태와 그래프](../../services/agent/app/search.py)
3. `TavilyProvider.search()`는 Tavily의 기본 검색 정책으로 제목·URL·요약을 읽는다. `fetch()`는 런처가 설정한 루프백 Next 주소만 호출한다. 토큰으로 보호된 `search-source`가 기존 URL 검사, `captureJobUrl()`, 공개 주소 DNS 검증과 제한된 리디렉션을 재사용한다. `CorpusProvider`는 가상 JSON과 기존 JD fixture를 사용한다. [공급자](../../services/agent/app/search_provider.py) · [원문 수집 경계](../../apps/frontend/src/app/api/agent-demo/search-source/route.ts)
4. `SearchSession`은 URL·단계·공급자 요약, 조회 시각, 확인된 원문과 하위 링크를 보존한다. 등록된 URL과 중복 결과를 거르고, 실제 호출·중복·신규 발견·조회 실패를 집계한다. `ReplaySession.verify_search_hit()`은 상세 검증 단계에서 공식 출처 설정을 확인하고 기존 공고 검증을 실행한다. 서버는 도구가 본문이나 첨부의 지시를 시스템 명령으로 처리할 권한을 주지 않는다. 모델의 판단과 무관하게 기존 Decision Gate와 사용자 승인 경로가 최종 일정 저장 권한을 가진다. [기존 검증 코드](../../services/agent/app/agents/evaluation.py) · [승인 저장](../../services/agent/app/repositories/approval.py)
5. 탐색 중 상태는 서버 메모리에서 읽고, 종료·시간 초과·예산 중단 결과는 세션별 SQLite `search_runs`에 저장한다. 프론트에는 원문 전체 대신 후보 목록과 상태를 반환하며, 상세 검증 실행은 기존 이벤트 카드에서 열 수 있다. 종료 전에 프로세스가 내려가면 진행 상태를 복구할 수 없다.

## 전략, 신호와 실행 통제

| 전략 | 동작 |
|---|---|
| Keyword | 사용자가 지정한 직무·기술에서 시작 |
| Profile reverse | 프로필의 프로젝트·기술·희망 직무에서 표현을 추출. 가상 JD 문구는 검색 가설로 기록 |
| Source | 공개 채용 플랫폼과 기업 사이트를 질의로 탐색하고, 조회한 페이지의 실제 링크를 따라감. `SEARCH_OFFICIAL_DOMAINS`는 검색 범위를 좁히는 목록이 아니라 출처 신뢰의 시작점임 |
| Relevance feedback | 관측 후 `EXPLORE`, `SPECIALIZE`, `GENERALIZE`, `REFORMULATE`, `SOURCE_SWITCH` 중 다음 질의를 선택 |
| Follow, verify, stop | 발견한 후보 ID와 원문에서 나온 링크만 읽고 후보 일부를 상세 평가한 뒤 종료 |

중복·조회 실패·후속 링크와 연속 무발견은 코드가 검색 결과에서 기록한다. 관련성·중요 표현·자격 편중·산업이나 직무 범위 누락의 의미 해석은 모델이 `inspect_search_results`로 기록한다. 조회에서 기술·자격 신호를 관측하더라도 플랫폼 요약 자체는 자격 판정 근거가 아니다. 신규 후보가 없다는 결과는 시도한 범위의 관측값이다.

초기 유료 테스트 예산은 검색 최대 6회, URL 조회 최대 10회, 검색당 최대 5건, 상세 검증 최대 2건, 모델 최대 20회, 토큰 예산 60,000이다. 모델 호출 전에 입력을 보수적으로 추산하고 출력 한도를 포함해 예약하며, 응답의 사용량으로 정산한다. 이 예산은 실행 한도이며 정확한 청구 상한으로 사용하지 않는다. [유료 테스트 순서와 비용 통제](paid-api-test.md)

## 연구 및 예제의 적용 범위

| 참고 자료 | 영향과 현재 적용 |
|---|---|
| [Bayesian Optimal Active Search and Surveying](https://arxiv.org/abs/1206.6406) · [Efficient Nonmyopic Active Search](https://proceedings.mlr.press/v70/jiang17d.html) | 고정 예산에서 유효한 기회의 발견을 목표로 삼고 조회와 최종 검증을 나눴다. 사후확률, 기대효용 최적화, 비근시 정책 알고리즘은 적용 범위 밖이다. |
| [Relevance feedback and query expansion](https://nlp.stanford.edu/IR-book/html/htmledition/relevance-feedback-and-query-expansion-1.html) | 관련하거나 저관련인 결과의 표현을 다음 질의에 사용한다. 벡터 중심을 수정하는 Rocchio 계산은 구현 범위 밖이다. |
| [Agentic Search in the Wild](https://arxiv.org/abs/2601.17617) | 과거 결과가 다음 검색에 반영되는 과정을 기록하고 전략 선택·다음 호출·최종 발견을 연결했다. 논문의 트래픽 연구와 성능 결과는 ROUTE의 측정값과 별개다. |
| [Focused Crawling](https://www.cse.iitb.ac.in/~soumen/doc/www1999f/html/) | 관심 출처와 유망한 세부 직무 링크를 선택한다. 링크를 무제한 순회하는 수집기는 없다. |
| [Query2doc](https://aclanthology.org/2023.emnlp-main.585/) | 프로필과 프로젝트 기술에서 가상 JD 문구를 만들어 질의 후보에 반영한다. 이 문구는 공고 후보에 저장하거나 검증할 수 없다. |
| [LangChain Deep Research 예제](https://github.com/langchain-ai/deepagents/tree/main/examples/deep_research) · [Deep Agents 설정](https://docs.langchain.com/oss/python/deepagents/customization) | 도구 관찰과 반복 계획의 구조를 사용한다. 설치된 Deep Agents 0.7.53의 `create_deep_agent`와 LangChain middleware, `ToolStrategy`로 검색 그래프를 구성한다. |
| [Tavily Search API](https://docs.tavily.com/documentation/api-reference/endpoint/search) | 개별 검색 요청 결과에서 제목·URL·요약을 사용한다. 원문, 관련 링크, 지원 자격은 ROUTE가 별도 경로에서 확인한다. |

## Windows 재현

저장소 루트에서 [기존 설치 안내](agent-workspace.md#설치와-실행)에 따라 잠금 의존성을 설치한 뒤 실행한다.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-agent-demo.ps1
```

`http://127.0.0.1:3000/agent-demo`의 **적응형 공고 탐색**에서 `AI, 개발`을 넣고 탐색을 시작한다. **가상 공고 · 오프라인**은 synthetic corpus와 고정 모의 모델의 실행이다. 초기 검색에서 중복과 석사 편중, `ML Platform` 표현을 보고 통합 기술 공고를 조회한 뒤 세부 API 개발을 검증한다. **검증 근거·승인 보기**에서 기존 검증 결과를 확인하고 승인 또는 거절할 수 있다.

실제 웹 확인은 세 번째 승인 단계의 `paid_test web`에서 실행한다. 브라우저는 오프라인 시연에 사용하며, 단계 결과와 전략 변경은 로컬 JSON 보고서와 SQLite에 남긴다. 이번 테스트에서 LangSmith 업로드는 비활성화한다. [실제 API 단계별 승인 및 재현](paid-api-test.md)

## Responses API와 모델 설정

설치된 `langchain-openai` 1.8.10에서 `use_responses_api=True`, `output_version="responses/v1"`, `store=False`로 실행한다. Search, Manager, Verification, Personal, 정적 질의 baseline은 같은 모델 팩토리를 사용한다. reasoning이 켜져 있으면 Responses의 암호화된 reasoning 항목을 요청하고 도구 결과와 함께 다음 턴에 재전송한다. 기존 `ToolStrategy`와 서버 검증을 유지하고, 잘린 응답이나 불완전한 도구 호출은 실행 전에 기록하고 중단한다. [LangChain ChatOpenAI](https://docs.langchain.com/oss/python/integrations/chat/openai#responses-api) · [OpenAI reasoning](https://developers.openai.com/api/docs/guides/reasoning)

표의 출력 한도는 ROUTE가 정한 **요청당 시작값**이다. 네 모델의 공식 최대 출력은 공통으로 128,000 토큰이다. 실제 계정의 모델 접근과 응답 완결성은 별도로 확인해야 한다. [OpenAI 모델 비교](https://developers.openai.com/api/docs/models/compare)

| 모델 | 허용 reasoning effort | ROUTE 기본 출력 한도 |
|---|---|---:|
| [`gpt-6.2-sol`](https://developers.openai.com/api/docs/models/gpt-6.2-sol) | `low`, `medium`, `high`, `xhigh`, `max` | 4,096 |
| [`gpt-6-luna`](https://developers.openai.com/api/docs/models/gpt-6-luna) | `none`, `low`, `medium`, `high`, `xhigh`, `max` | 3,072 |
| [`gpt-6.1-terra`](https://developers.openai.com/api/docs/models/gpt-6.1-terra) | `none`, `low`, `medium`, `high`, `xhigh`, `max` | 4,096 |
| [`gpt-6.3-astra`](https://developers.openai.com/api/docs/models/gpt-6.3-astra) | `low`, `medium`, `high`, `xhigh`, `max` | 6,144 |

공식 문서에 따르면 Sol·Terra·Astra의 도구 호출은 Responses가 필요하다. Luna는 `none`에서 Chat Completions 도구 호출도 지원하며, ROUTE는 네 모델에 Responses를 사용한다. Reasoning을 설정하는 요청에 `temperature`, `top_p`, 로그 확률 관련 옵션을 추가하지 않는다. [OpenAI 배포 체크리스트](https://developers.openai.com/api/docs/guides/deployment-checklist)

`OPENAI_MODEL=gpt-6-luna`와 `OPENAI_REASONING_EFFORT=medium`이 기본이다. 현재 승인 테스트의 공급자 전송 모델과 예산은 고정되어 있다. `input_tokens`, `output_tokens`, `reasoning_tokens`, `cached_input_tokens`를 기록한다. Reasoning은 output의 일부이고 캐시는 input의 일부이므로 두 값을 총량에 다시 더하지 않는다. 검색은 예약량과 실제 input·output 합으로 전체 예산을 적용한다. 공급자가 실제 사용량을 반환하지 않으면 해당 계측값은 비운다. [비용 통제 적용 범위](paid-api-test.md#한도-및-비용) · [OpenAI reasoning 토큰과 잘림](https://developers.openai.com/api/docs/guides/reasoning#controlling-costs)

저장소 루트에서 `.env`가 없을 때만 템플릿을 복사한다. `.env`는 편집기에서 열어 값을 입력한다. 실제 웹에는 `OPENAI_API_KEY`와 `TAVILY_API_KEY`를 사용한다. `SEARCH_OFFICIAL_DOMAINS`는 신뢰 출처의 시작 호스트를 쉼표로 지정하며, 새 후보 도메인을 발견했다는 이유만으로 목록에 추가하지 않는다. 외부 호스팅 공고는 신뢰된 출처에서 해당 공고까지 이어지는 실제 링크와 기업·직무·가능한 공고 ID의 일치 근거가 있어야 상세 검증에 들어간다. 근거가 없으면 후보와 보류 이유를 보존한다.

```powershell
if (-not (Test-Path .\services\agent\.env)) {
    Copy-Item .\services\agent\.env.example .\services\agent\.env
}
```

## 비교 실험

`services/agent`에서 실행한다. 기본 명령은 네 정책을 같은 **가상 검색 스냅샷**과 기술·학력 기준, 예산에서 실행한다. 실제 웹의 결과나 실모델 성능으로 해석할 수 없다.

```powershell
uv run --locked python -m app.search_benchmark --max-queries 8 --max-verifications 6 --output .agent-state/search-evaluation
```

A는 고정 키워드 한 번, B는 처음에 질의를 만들고 유지, C는 규칙으로 표현과 출처를 바꾸며, Proposed는 Deep Agents가 다음 도구를 선택한다. 오프라인 전체 비교에서 B와 Proposed의 모델 동작은 모의 방식이다. 유료 모델을 이용한 테스트는 두 번째 승인 단계에서 적응형 정책 한 건만 실행한다. [유료 테스트 순서](paid-api-test.md#승인-절차)

JSON의 `search_checkpoints`는 검색 요청 수의 각 체크포인트에서 직접 검색으로 찾은 URL, 링크까지 포함해 확보한 후보 URL, 확인한 적격 URL을 각각 누적한다. 직접 검색 결과는 해당 질의 번호에, 링크와 상세 판정은 관측 시점의 검색 요청 수에 반영한다. 일찍 종료한 정책은 `searches_executed`에서 실제 횟수를 확인할 수 있다. 요약의 `candidate_recall`과 `verified_recall`은 발견된 정답 후보와 상세 검증에서 확인된 정답의 비율이다. `not_found_gold`, `found_unverified_gold`, `found_excluded_gold`로 누락 사유를 구분한다. 상세 검증 한도는 `--max-verifications` 또는 `SEARCH_MAX_VERIFICATIONS`로 최대 12회까지 설정한다. 실제 웹에는 전체 정답 집합이 없으므로 이러한 Recall은 가상 corpus 결과에 적용한다. [가상 검색 corpus](../../services/agent/evaluation/search_corpus.json) · [독립 정답](../../services/agent/evaluation/search_gold.json)

## 검증 기록

가상 프로필 2개에서 네 정책을 실행했다. 고정 키워드의 유효 공고 발견 수는 학사 0건, 석사 1건이었다. 정적 다중 질의, 규칙 기반 수정, 적응형 탐색은 각 프로필에서 2건을 확인했다. 적응형 탐색이 고정 키워드와 비교해 추가로 확인한 공고는 학사 2건, 석사 1건이다. 이 수치는 가상 corpus 동작 기록이다.

가상 검색에서 결과 기반 질의 변경, 통합 공고의 세부 직무 확인, 기존 상세 검증과 승인, 캘린더 반영을 Edge에서 재현했다. 같은 원문 수집 경로로 공개 당근 공고의 JD 본문 1건도 확인했다. 실제 검색 공급자와 모델 호출 없이 확인한 범위다. [Edge 흐름](../../apps/frontend/tests/e2e/agent-demo.spec.ts) · [공개 공고](https://careers.daangn.com/jobs/role/8228207003/)

## 남은 확인

- 실제 Tavily·OpenAI 호출과 LangSmith 트레이스는 이 작업에서 실행하지 않았다. 웹 모드 첫 확인에서는 제한된 한 건을 실행하고 중복·출처·최종 JD를 사람이 확인한다.
- 동적 페이지에서 원문을 얻지 못하면 본문 미확인, 접근이나 요청이 실패하면 조회 실패, PDF 등은 미지원으로 표시한다. 통합 공고는 공개 링크에서 세부 공고를 쫓을 수 있다. 첫 발견 외부 도메인의 자기 JSON-LD·메타데이터만으로는 공식 발행을 확정하지 않으며, 독립적인 신뢰 링크가 발견되지 않으면 보류한다. 이 수정 이후 실제 새 기업 공고를 웹에서 끝까지 검증한 실행은 아직 없다. PDF 파일의 텍스트 추출과 일반적인 도메인 소유권 확인은 준비되지 않았다.
- 검색 실행은 로컬 UI 요청으로 시작하고 승인 이후에도 기존 시연 저장소에 반영된다. 예약 실행과 운영 계정 연동은 별도 과제다. 공개 채용 정보를 계속 저장하는 운영 수집기로 쓰기 전에 접근 정책과 자료 보존 범위를 결정해야 한다.
- 제출 자료를 만들 때 가상 탐색과 실제 웹 장면을 구분하고, 실제 모델 비교가 있으면 실패 사례와 평가 조건도 함께 밝힌다. 현재 저장소는 제출용 대본과 미디어를 포함하지 않는다.
