# Adaptive Opportunity Search MVP 독립 코드 리뷰

이 문서는 Chat Completions 사용 당시의 검토 기록이다. 이후 적용한 Responses API 설정과 분리된 Recall 지표는 현재 실행 안내에 정리했다. [Responses API 실행 안내](adaptive-opportunity-search.md#responses-api와-모델-설정)

이 문서의 당시 실제 실행 명령은 현재 단계별 비용 통제 정책으로 제한된다. 실제 요청에는 승인 테스트 문서의 명령만 사용한다. [유료 테스트 순서](paid-api-test.md)

검토 범위는 `feature/personal-agent` 작업 트리의 검색 그래프, 오프라인 비교, 실제 웹 진입점과 예산 집행이다. `search_corpus.json`과 `search_gold.json`의 두 프로필로 반복 실행하고, 모의 공급자에서 실패 경로를 재현했다. 결과는 이번 검토 시점의 소스와 fixture에 해당한다. [설계 및 실행 개요](adaptive-opportunity-search.md)

**판정.** 로컬에서는 검색 관측값이 다음 도구 동작으로 이어지고 기존 승인·캘린더에 연결되는 것을 검증할 수 있다. 현재 비교표는 검색과 후보 선정, 상세 검증 순서까지 합친 전체 정책을 비교한다. 검색 계획 자체의 성능이나 실제 웹에서 Deep Agents의 우위를 뒷받침하는 증거는 아직 없다.

## 1. 네 정책의 비교 조건

공유 조건은 같은 `CorpusProvider` 인덱스, 프로필·초기 키워드·산업군·기확인 URL, `SearchSession` 한도, `verify_in_corpus()` 판정이다. 각 실행의 상태는 새로 만든다. 벤치마크에서는 모든 정책의 이전 검색 이력이 비어 있다. `--live-model`에서도 검색 공급자와 상세 판정은 같은 가상 자료를 사용한다. [벤치마크 코드](../../services/agent/app/search_benchmark.py) · [가상 검색 인덱스](../../services/agent/evaluation/search_corpus.json)

| 조건 | 확인한 차이와 영향 |
|---|---|
| 검색량 | A는 의도대로 초기 질의 1회만 실행한다. B·C·D는 동일한 상한을 공유하고 정책별로 사용량이 다르다. A 대비 발견 차이에는 추가 검색 횟수의 효과가 포함된다. `SEARCH_MAX_QUERIES`를 9–12로 올리면 라이브 B의 질의 스키마 상한 8개도 차이에 영향을 준다. |
| 검색어 생성 | B의 오프라인 모드는 프로필과 산업군에서 정적 목록을 만드는 코드다. `--live-model`에서만 초기 Chat Completions 호출을 사용한다. C와 오프라인 D는 둘 다 `feedback_terms()`가 읽을 수 있는 가상 corpus의 명시적 직무명 단서를 활용한다. |
| 후보 순서 | A·B·C는 질의 수집 후 `verify_shortlist()`로 후속 링크를 우선하고 석사 필수 표시를 뒤로 보낸다. D는 탐색 도중 모델이 후보·링크·검증 시점을 선택하고 검증 출력도 다음 결정에 사용할 수 있다. `SEARCH_MAX_VERIFICATIONS=2`에서 어느 후보의 검증이 먼저 들어가느냐가 점수에 영향을 준다. |
| 평가자와 제품 경로 | `verify_in_corpus()`는 fixture와 공식 첨부의 두 학위 문구를 판정하는 가상 채점 규칙이다. 모집 상태, 기타 필수 자격과 실제 출처 정책은 이 점수에 포함되지 않는다. 브라우저의 실제 웹 경로에서는 기존 Verification·Personal·Decision Gate가 실행된다. |

현재 표를 전체 정책의 비교로 사용하되, 계획 능력을 따로 비교할 때는 네 정책을 같은 검색 호출 체크포인트에서 멈춰 **찾은 정답 공고 수**를 먼저 비교하고, 동일한 후순위 정렬·검증 규칙을 적용해 **확인한 정답 공고 수**를 따로 보고해야 한다. 두 프로필과 가상 자료에서 수준 차이가 작으므로 결과를 실제 공고 분포로 일반화하기 어렵다.

비교표의 중복률은 검색 결과에서 집계한 중복을 검색 히트 수로 나눈다. 시연의 총 중복 건수에는 원문 도착 URL에서 확인된 중복도 포함된다. 자격 미충족률의 분모에는 검증 후 자격 미확인 후보도 포함되고, `missed_gold`에는 찾지 못한 공고와 찾았으나 예산 내에 확인하지 못한 공고가 함께 들어간다.

## 2. 상세 검증 2회 제한의 영향

검증 상한만 1·2·3·5로 바꾸고 나머지 기본값을 유지했다. 각 셀은 A·B·C·D 순서로, 채점 규칙이 지원 가능하다고 판정한 공고 수를 나타낸다.

| 상세 검증 상한 | 학사 · 정답 3건 | 석사 · 정답 4건 |
|---:|---|---|
| 1 | 0 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| 2 | 0 / 2 / 2 / 2 | 1 / 2 / 2 / 2 |
| 3 | 0 / 2 / 3 / 3 | 1 / 3 / 3 / 3 |
| 5 | 0 / 2 / 3 / 3 | 1 / 3 / 4 / 4 |

상한 2에서 상세 검증 전에 후보로 확보한 정답 수는 학사 `0 / 2 / 3 / 3`, 석사 `1 / 3 / 4 / 3`이었다. 점수는 같았지만 석사 C는 이미 정답 4개를 후보로 확보했고 D는 3개만 확보했다. 상한 5에서 석사 D는 질의도 4회에서 6회로 늘려 정답 4건을 확인했다. 적응형 정책에서는 검증 한도가 확인 순서뿐 아니라 후속 탐색에도 영향을 준다. 실사용 기본값 2는 유지했다.

다음 명령은 `services/agent`에서 실행하며, 각 행의 `Verified`, `Recall`, `Searches`, `Stop`을 비교한다.

```powershell
$saved = $env:SEARCH_MAX_VERIFICATIONS
try {
    foreach ($cap in 1, 2, 3, 5) {
        $env:SEARCH_MAX_VERIFICATIONS = [string]$cap
        uv run --locked python -m app.search_benchmark
    }
} finally {
    $env:SEARCH_MAX_VERIFICATIONS = $saved
}
```

## 3. 예산 집행과 재현된 수정

| 항목 | 실제 집행 |
|---|---|
| 검색·조회 | `SearchSession.search()`가 정규화한 질의를 예약하고 호출 전 상한을 검사한다. 공급자 실패도 요청을 보낸 횟수에 포함된다. 동일 질의와 미등록 후보 ID는 호출로 이어지지 않는다. `search_results_per_query`는 공급자에 전달되고 서버가 결과를 다시 제한한다. |
| 모델 | `enforce_search_budget`이 모델 요청 전에 공유 카운터를 증가시킨다. 탐색 도중 실행되는 기존 Verification·Personal·재검증 그래프도 같은 컨텍스트의 middleware를 적용한다. `ChatOpenAI` 공급자 재시도는 0이다. |
| 토큰 | 메시지와 도구 스키마의 UTF-8 기반 추정치와 생성 토큰 여유를 먼저 예약하고 응답의 입력·출력 사용량으로 정산한다. 잠금 버전의 Chat Completions 요청에는 생성 한도 `max_completion_tokens=1100`이 전달된다. 사용량이 없는 요청은 예약량을 유지하며 리포트의 계측 토큰·비용은 비운다. |
| 시간 | 검색 작업은 `asyncio.timeout` 범위에서 중단된다. 이미 시작된 HTTP 요청의 원격 처리나 과금까지 취소할 수 있는지는 공급자와 연결 계층에 달려 있다. 호출 전 예약은 비용을 제한하는 운용 수단으로 사용한다. [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat) · [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search) |

한도는 검색 실행별로 적용된다. 여러 시연 세션이 각각 실행하면 서비스 전체의 모델·검색 호출 합계가 늘어날 수 있다.

수정한 경로는 네 가지다.

1. **동일 후보 병렬 호출.** 같은 후보를 병렬 요청했을 때 수정 전에는 공급자 2회, 상세 검증기 2회가 실행됐다. 진행 중인 후보를 예약해 각 경로에서 한 번만 실행시키고 두 번째 호출에는 진행 중 상태를 돌려준다. [검색 실행](../../services/agent/app/search.py) · [회귀 테스트](../../services/agent/tests/test_search.py)
2. **마지막 응답의 토큰 초과.** 1,024 한도에서 공급자가 1,200 토큰을 보고하고 그래프가 바로 종료하면 수정 전에는 `completed`였다. 이제 계측 초과는 `partial / token_budget`가 되며, 실제 사용량과 이미 찾은 후보를 유지한다. 마지막 호출 이전에 비용을 정확하게 알 수 없는 경우가 있으므로 초과분이 이미 발생할 수 있다. 생성 한도 1,100은 다중 직무나 긴 검증 결과를 자를 수 있다. [모델 예산](../../services/agent/app/search_budget.py)
3. **공식 근거 사전 보류의 슬롯 차감.** 미등록 도메인의 후보를 먼저 검증하면 수정 전에는 상세 평가기를 실행하기 전에 1회가 차감됐다. 출처와 원문을 슬롯 예약 전에 확인하도록 이동했다. 보류 근거는 남기고 다른 공식 후보가 그 슬롯을 사용할 수 있다. [검색 실행](../../services/agent/app/search.py) · [시연 연결](../../services/agent/app/demo.py)
4. **실행되지 않은 모델의 추적 ID.** 모델을 호출하지 않는 A·C도 `--live-model`과 추적 설정만으로 로컬 UUID를 trace ID로 기록했다. 모델 호출이 있는 정책에만 표시한다. 표시된 ID가 LangSmith에 도착했는지는 실제 실행에서 확인할 항목이다. [벤치마크 기록](../../services/agent/app/search_benchmark.py)

## 4. 정답 누출과 적응의 구분

- **직접 정답 누출 점검.** `compare()`는 `eligible` 정답 URL을 `metrics()`에서 사용한다. 학사 정답 목록을 메모리에서 빈 배열로 바꿔 다시 실행하자 네 정책 모두 검색어·후보·판정은 같았고 Recall만 숫자에서 미정으로 바뀌었다. Planner 도구가 반환하는 프로필, 검색 히트, 이전 요약과 원문 일부에도 정답 목록은 없다. [정답 파일](../../services/agent/evaluation/search_gold.json) · [채점 경로](../../services/agent/app/search_benchmark.py)
- **간접 낙관 편향.** `유사 직무명: …`처럼 C와 모의 D가 읽기 쉬운 신호, 숨은 공고로 가는 한 개의 링크, 학위 정답에 맞춘 짧은 자료를 같은 corpus에 갖췄다. 정책 비교 표는 유보된 사이트·직무·표현에 대한 검증으로 사용할 수 없다. 실제 평가에서는 테스트 전용 데이터와 답안을 도구 인덱스 밖에 두고, 사이트별 미검색·접근 제한·상반된 자격 사례를 사전에 분리해야 한다. [모의 정책](../../services/agent/app/search_offline.py)
- **실제 연결 확인.** `search_web` 결과의 스니펫, 후보 ID, 중복 수, `inspect_search_results` 기록과 읽은 페이지·상세 확인 결과는 Deep Agents의 후속 모델 턴에 도구 응답으로 들어간다. 기존 가상 스니펫에서 `ML Platform`만 색인에 없는 문자열로 바꿨다. 첫 질의와 결과 ID는 유지됐고 두 번째 질의가 새 문자열로 바뀌면서, 원본에서 찾은 통합 공고·세부 직무를 변형 실행에서는 찾지 못했다. 이는 모의 모델이 관측을 실제 입력으로 사용한다는 인과 확인이며, 실제 모델의 질의 품질과 도구 선택은 별도 평가다. [탐색 그래프](../../services/agent/app/search.py) · [반사실 회귀 테스트](../../services/agent/tests/test_search.py)

## 5. 공식 출처 정책의 누락 위험

라이브 모드에서는 캡처가 성공해 본문이 있어도 **최종 URL**의 호스트가 `SEARCH_OFFICIAL_DOMAINS`에 있는 도메인 또는 하위 도메인이면 상세 검증을 시작한다. 기본 설정은 `careers.daangn.com`, `toss.im`, `recruit.saige.ai`, `job.alio.go.kr`이다. 대학 공고 게시판, 기업의 호스팅된 채용 사이트, 공식 PDF 저장 호스트는 정상 자료라도 보류될 수 있다. 검색 본문에 나온 회사명이나 검색 공급자의 제목은 발행 주체를 증명하지 않는다.

별도 공개 평가 자료 21건의 첫 출처 URL에 기본 도메인 규칙을 적용하면 **9건이 범위 밖**이었다. 이 중 `www.alio.go.kr`이 5건이었으며 `ai.cau.ac.kr`, `myr.ewha.ac.kr`, `sites.google.com`, `www.kims.re.kr`이 각 1건이다. 이는 첫 URL의 호스트 검사 결과로, 실제 웹에서 추가 공식 링크·리디렉션·PDF 처리까지 포함한 제외율은 아니다. 도메인을 추가한 뒤에도 PDF 또는 JS 전용 본문, 종료 공고, 자격 불일치에 대한 판정이 남는다. 멀티테넌트 호스트 전체를 추가하면 서로 다른 발행자의 페이지를 같은 정책으로 취급하게 된다. 기본 출처 허용 폭은 이번 수정에서 넓히지 않았다. [공개 평가 자료](../../services/agent/evaluation/public_inputs.json) · [공개 URL 수집](../../apps/frontend/src/app/api/agent-demo/search-source/route.ts)

## 6. 실제 실행 전 확인과 명령

현재 실제 모델 연결에는 Responses API, `gpt-6-luna`, `medium`을 사용한다. OpenAI 키는 모든 단계에서 필요하며, Tavily 키는 웹 단계에서 필요하다. LangSmith 설정은 로컬에 유지하며 승인 테스트 기록은 로컬에 저장한다. 도구 연결, 고정 corpus, 웹 탐색은 각각 별도 승인 후 실행한다. [현재 명령과 환경변수](paid-api-test.md)

첫 실제 웹 요청에서는 발행처가 알려진 소수 후보를 대상으로 이전 검색어·새 검색어·도구 호출, 최종 원문 도메인, 보류와 검증 예산의 구분, 공급자 계측값을 확인한다. `site:` 연산자는 가상 공급자에서는 호스트 필터를 적용하지만 Tavily 경로에는 질의 문자열로 전달된다. 실제 검색에서 의도한 출처가 선택되는지 확인할 필요가 있다. 프로필 자유문에서 모델이 질의를 작성하기 때문에 첫 실행에는 개인식별정보가 없는 프로필을 사용한다. 모델 응답 품질, LangSmith 전송 및 외부 비용은 유료 요청 없이 검증하지 못했다.

## 7. 테스트 결과

Agent 오프라인 pytest 108개 통과·실제 호출 관련 11개 제외, Vitest 433개 통과·1개 건너뜀, optimizer 23개 통과, Agent Edge 5개 통과였다. Ruff 검사와 포맷, TypeScript 검사도 통과했다. 새 회귀는 병렬 후보 처리, 공식 출처 보류, 마지막 토큰 초과, 추적 ID, 관측값 변경과 OpenAI 호환 HTTP 전송을 검증한다. 마지막 테스트는 `httpx.MockTransport`에서 생성 한도 1,100, 모델 요청 1회, 모의 사용량 80의 정산, 두 번째 모델 호출 차단을 확인했다. 실제 모델이나 Tavily 요청은 없었다. [회귀 테스트](../../services/agent/tests/test_search.py) · [브라우저 테스트](../../apps/frontend/tests/e2e/agent-demo.spec.ts)

## 8. Luna 고정 corpus 실행과 예산 실패 분석

실제 Luna `medium` 실행은 검색 3회와 모델 요청 6회를 기록했다. 초기 관측을 반영한 제조 특화 검색에서 `phase2_06`을 새로 발견했고 의료 데이터 플랫폼 공고 `phase2_03`의 상세 검증을 완료했다. 중복은 반환 15건 중 10건(66.7%)이었다. 마지막 의료 특화 검색은 5건이 모두 중복이어서 신규 발견이 0건이었다. 해당 결과는 초기 검색과 후속 검색의 후보가 겹친다는 근거다. 검색 정책과 프롬프트는 이 분석에서 유지했다.

실패 유형은 **Budget Exhaustion**이다. 실제 요청 6건은 HTTP 200을 반환했고 입력 11,081토큰과 출력 935토큰을 정산했다. `report.json`의 `partial / token_budget`과 7번째 공급자 요청 기록의 부재로 사전 예약에서 차단된 것을 확인할 수 있다. 기존 정산식은 응답 사용량이 있는 호출마다 이전 예약을 실제 사용량으로 교체했다. 요청을 준비할 때는 누적 메시지의 Python 표현 전체, 중복된 도구 호출 필드, 도구 스키마를 UTF-8 바이트 단위로 합산했다. 일반 문자열과 통신용 reasoning 데이터를 함께 바이트 단위로 셌다. 실제 7번째 페이로드와 예약량은 당시 로그에 없으므로 구성별 영향은 확인할 수 없다. [예산 집행 코드](../../services/agent/app/search_budget.py)

저장된 여섯 요청의 사용량과 검색어를 이용해 오프라인 Responses 요청을 재구성했다. 통신용 reasoning 값은 합성했다. 같은 재현에서 기존 방식은 앞선 여섯 호출의 예약을 통과시키고, 일곱 번째에 49,856토큰을 추정해 남은 47,984토큰을 넘겼다. 개선 방식에서는 추정 입력 5,533, 출력 3,072, 여유 1,235로 합계 9,840토큰을 예약했다. 이 수치는 모의 재현 값이다. 실제 모델과 Tavily를 재호출하지 않았으며 1·2단계 원본 결과는 보존했다. [Responses 회귀 테스트](../../services/agent/tests/test_responses.py)
