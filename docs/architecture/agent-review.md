# ROUTE Personal Career Agent 독립 리뷰

2026-12-18 · Phase 1 및 Phase 2 작업 트리 · 로컬 가상 데이터

**판정은 단일 서버의 오프라인 시연에 한해 조건부 적합이다.** 사용자가 지정한 평가 배점으로 43/100점을 추정한다. 가장 큰 위험은 익명 요청으로 다른 프로필을 선택할 수 있는 점과, 실제 문장을 인용하고도 반대 의미의 자격 조건을 통과시킬 수 있는 점이다. 외부 행동은 제안에서 끝난다.

미커밋 및 미추적 구현을 포함해 검토했다. 아래에서 `app/`, `tests/test_*.py`, `fixtures/`는 `services/agent/` 기준이다. [기존 설명](agent-implementation.md)은 설계 의도 확인에 사용했다. 테스트 결과는 로컬 코드와 실행에서 얻었다.

## 실행 증거

| 검사 | 결과 | 범위 |
|---|---|---|
| 수정 전 pytest | 40 통과, 11 제외 | 기존 오프라인 기준선 |
| 첫 추가 검사 20개를 수정 전 실행 | 12 통과, 8 실패 | `--runxfail`로 알려진 실패도 노출. 6건 수정, 의미 왜곡과 이력 유실 2건 잔존 |
| 최종 pytest | **66 통과, 4 예상 실패, 11 제외** | 기존 40개와 추가 30개. 추가분 중 26개 통과. 예상 실패는 통과 수에서 제외 |
| Ruff | check 통과, format 검사 41개 통과 | Agent 디렉터리 |
| Vitest | 430 통과, 1 건너뜀 | 외부 URL 검사 제외 |
| optimizer unittest | 23 통과 | 독립 완전탐색 대조 포함 |
| Playwright, Edge | 21 통과, 3 건너뜀 | 별도 Next 개발 서버, 가짜 Supabase 설정과 인증 모의 응답. IBK·카카오뱅크·기아 실사이트 제외 |
| FastAPI | TestClient 및 Uvicorn 루프백 통과 | 임시 포트, 메모리 이력, 모의 모델. health, 시나리오 10개 조회, case_01 추천, 저장 응답 재조회 일치, 재전송 침묵, 빈 요청 422 |

Agent 환경에서 아래 명령으로 재현한다. 마지막 명령은 미해결 4건을 일반 실패로 드러내기 위한 진단이다. 테스트 공고와 프로필 수정은 임시 복사본 또는 메모리에서만 수행한다.

```powershell
Set-Location services/agent
.venv/Scripts/ruff.exe check .
.venv/Scripts/ruff.exe format --check .
.venv/Scripts/python.exe -m pytest -m "not live" -q -rx
.venv/Scripts/python.exe -m pytest tests/test_review.py -q --runxfail
```

루트에서 Node 22.22.0과 Python 3.12 가상환경으로 `npm.cmd test`, `npm.cmd run test:python`을 실행했다. E2E에는 `NEXT_PUBLIC_SUPABASE_URL=https://route-test.invalid`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_localtest`를 준 Next 개발 서버와 `PLAYWRIGHT_BASE_URL=http://127.0.0.1:3187`을 사용했다. `npm.cmd run test:e2e -- --max-failures=2 --output=test-results/agent-review`로 실행했다. 실제 DB, 유료 모델, LangSmith 전송은 사용하지 않았다. SQL은 정적 검토다.

## 요청에서 결정까지

1. `app/main.py:14–85`는 앱마다 저장소, 이력, AgentManager를 만든다. POST /agent/run은 AgentEvent를 검증한다. 입력 불일치는 422, 이벤트 충돌은 409, 설정 누락은 503, 시간 초과는 504, 나머지 실행 오류는 502다. 정상 보류도 200이므로 호출자는 decision과 error를 읽어야 한다.
2. `app/agents/evaluation.py:96–245`의 Python Manager가 잠금과 시간 제한, 이벤트 중복, 버전 선택, 공고·프로필 로드, 지문, 캐시, 그래프 호출, 최종 정책, 이력 저장을 맡는다. 모델 입력에는 이벤트 종류와 재사용·이전 판단 여부, 기준 시각이 들어간다. 운영 이벤트를 발생시키는 수집기나 스케줄러는 없다.
3. `app/agents/workflow.py:74–235`의 Deep Agents Manager는 실제로 task를 호출한다. 등록된 RunnableLambda가 각각 LangChain create_agent를 실행한다. 위임 문구는 하위 입력으로 전달하지 않고 서버가 고정한 데이터로 대체한다. 순서와 재호출은 코드가 제한한다. 루프백에서 read_official_jd → task:verification → task:personal을 관찰했다. task 로그는 완료 시 기록된다.
4. Verification은 플랫폼 JSON과 공고별 읽기 도구 6개를 받는다. `app/tools/verification.py:12–145`에서 공식 JD, 목록, 직무, 첨부, 이전 버전, 정정 공지로 접근을 제한한다. 목록도 추가 조회 한도를 소비한다. 모델은 도구 응답을 보고 다음 조회를 고를 수 있다. 이번 모의 실행에서 그 경로는 미리 정해졌다. 모델의 자발적 탐색 능력은 미측정이다.
5. Personal은 검증 결과와 user_id를 뺀 단일 프로필을 받는다. 조회 도구가 없다. 공통 및 직무별 필수 ID, 참조 필드와 인덱스, 누락 여부를 코드가 확인한다. `app/schemas/assessment.py:114–131`은 미충족 하나라도 있으면 ineligible, 그 외 미확인이 있으면 unknown으로 계산한다. 우대와 역량·선호·성장 평가는 자격과 분리된다. 사용자 간 재사용은 Verification에 한정된다.
6. Manager에게는 검증 상태, 직무별 자격과 평점, 마감, 선택적인 과거 판단 요약이 전달된다. `app/agents/policy.py:179–끝`에서 마감, 필수 자격, 변화, 제안 직무 부분집합과 update의 이력 조회를 검사한다. 모델은 보류와 침묵을 선택할 수 있다. 원문과 과거 상세 조건은 Manager가 직접 보지 못해 변경 이유를 설명하는 데 한계가 있다.
7. Phase 1의 `app/agents/manager.py:50–끝`, `app/tools/posting.py:10–끝`은 별도 legacy 경로다. 세 읽기 도구 성공과 비어 있지 않은 자유문을 요구한다. Phase 2의 구조화 검증과 실행 이력은 적용되지 않는다.
8. `app/agents/model.py:model_tracing`은 선택적으로 LangSmith 프로젝트와 입력·출력·메타데이터 숨김을 설정한다. 그래프 run_id와 로컬 UUID를 맞추며 사용량 콜백을 붙인다. 모델 호출 전 중복 반환, 정책 판정과 파일 기록은 그래프 밖이다. 실제 업로드, 하위 span 연결, 오류 문자열의 민감정보 제거는 확인하지 않았다.

단일 LLM 호출과 비교하면 원문 조회 권한과 개인정보 접근의 분리, 사용자 간 사실 재사용, 단계별 거절·기록에 구조적 이점이 있다. 지연·비용·정확도 우위는 비교 실험이 없다. 여러 모델 왕복과 전역 직렬화 비용이 있다. 핵심 추출·개인화·행동 제안은 실제 그래프에 맡겨져 있고 최종 권한은 코드가 가진다. 모델이 조건을 통째로 누락하면 코드가 비교할 기준도 사라진다.

## 발견 사항과 재현

심각도는 실제 사용자 데이터 연결 시의 영향을 포함한다. P0는 제출 전 조치 또는 시연 범위 제한, P1은 서비스 연동 전, P2는 확장 전 과제다. T는 [추가 테스트](../../services/agent/tests/test_review.py)를 가리킨다.

| ID · 심각도 · 위치 | 재현과 영향 | 해결 방법 · 상태 · 검사 |
|---|---|---|
| R1 · Critical · P0 · app/main.py:44–70, agents/evaluation.py:167–175 | 인증 없이 phase2_master로 POST하거나 알려진 UUID로 GET하면 모두 200이다. 요청자가 타인의 자격·평가를 조회할 수 있다. UUID 열거 가능성은 시험하지 않았다. | 미수정. 가상 데이터와 로컬 접근으로 제한하고, 연동 시 서버 인증 주체로 프로필을 결정하며 이력도 소유자로 필터링한다. T의 anonymous 두 건 strict XFAIL. |
| R2 · High · P0 · app/agents/policy.py:62–164, schemas/assessment.py:124 | 학사 이상 인용을 유지하고 주장만 박사 필수로 바꾸면 검증이 True다. 존재하는 필드가 결론을 지지하는지 확인하지 않는다. 필수 조건을 모두 누락하면 빈 qualifications도 eligible이 된다. | 미수정. 필수 조건의 원문 구간과 정규화 값을 연결하고 누락·모순에 별도 검증을 둔다. 독립 정답으로 측정한다. T false_paraphrase strict XFAIL. 빈 목록은 코드 판독. |
| R3 · High · P1 · app/repositories/history.py:28–66 | 두 인스턴스가 같은 빈 파일 상태를 읽은 뒤 하나씩 저장하면 재시작 시 2개 중 1개만 남는다. 임시 파일 교체가 오래된 스냅샷의 덮어쓰기를 막지 못한다. | 미수정. MVP는 파일당 단일 작성자만 사용한다. 다중 프로세스에서는 중복 판정과 기록을 한 트랜잭션으로 묶는다. T two_writers strict XFAIL. |
| R4 · High · P0 · app/repositories/fixture.py:46–51, agents/evaluation.py:176–191 | JD의 2099를 2020으로 바꾸고 mtime을 복원하면 조회 없이 중복 처리됐다. 타 사용자에게도 이전 사실이 재사용될 위험이 있다. | 수정. 모든 참조 문서 바이트의 SHA-256과 정책 버전 3을 사용한다. T preserved_file_metadata에서 재조회 후 낡은 인용을 거절한다. 기존 원문 추가 테스트도 통과. |
| R5 · High · P0 · app/agents/policy.py:62–107 | 공식 인용에는 3월 1일만 있고 요약 또는 과거 버전에만 2일이 있어도 2일로 통과했다. | 수정. 인용 존재를 확인한 뒤 현행 공식 출처만으로 마감 값을 대조한다. T mixed_deadline_sources 2건 통과. 현행 자료에 날짜가 여러 개일 때 의미상 어느 날짜인지는 미해결이다. |
| R6 · Medium · P0 · app/agents/policy.py:21–42 | 18:00.500을 18:00으로 잘라 인정했다. | 수정. 소수점이나 쉼표 뒤 숫자가 이어지는 부분 일치를 차단했다. T clock_precision 2건 통과. |
| R7 · High · P0 · app/agents/evaluation.py:211–244 | 17시 59분 59초 KST에 시작해 18시 마감에 도달한 호출이 recommend였다. | 수정. 그래프 완료 후 시각으로 최종 판정한다. T crossing_deadline_during_graph가 RECRUITMENT_CLOSED로 통과. |
| R8 · Medium · P0 · app/agents/policy.py:237–253 | 명시적 closed에 시각만 있고 시간대가 없으면 hold였다. 날짜만 있는 마감 당일에는 recommend가 가능했다. | 수정. 명시적 종료는 우선 silence다. 당일 시각 미상은 보수적으로 hold하도록 선택했다. 날짜만 있는 경우 기본 KST를 유지한다. T deadline_boundary 7건과 changed_hour_and_early_closure 통과. |
| R9 · High · P0 · app/schemas/event.py:20–28, schemas/assessment.py:140–145, main.py:44–85 | applied 추가나 job_applied 입력은 422다. 지원 후 변경 이벤트를 구분할 수 없고 승인 플래그 뒤에 저장·알림 실행기가 없다. | 미구현. 승인 대상 버전, 사용자, 직무, 지원 상태, 멱등 실행 결과가 필요하다. T application_status_is_unsupported 통과는 기능 부재 확인이다. |
| R10 · Medium · P1 · app/agents/evaluation.py:129–204, policy.py:207–끝 | 같은 UUID의 성공 응답은 지문 확인 전에 중복 처리한다. hold도 성공이면 같은 ID 재처리가 막힌다. 다른 사용자에게 같은 UUID를 쓰면 충돌한다. 생성된 직무·조건 ID만 바뀌어도 personal_signature가 달라질 수 있다. | 미수정. 이벤트 ID 발급 범위와 보류 후 신규 이벤트 규칙을 명시하고 안정적 직무 키를 사용한다. 기존 conflict_and_restart, T distinct_event_ids 및 invalid_structure_then_retry 통과. ID 흔들림은 정적 검토. |
| R11 · High · P1 · apps/frontend/src/lib/storage/job-repository.ts:38–45, infra/supabase/migrations/202612020000_jobs.sql:30 | 같은 사용자가 공고 하나의 연구·플랫폼 직무를 각각 저장하면 두 번째 URL이 충돌한다. | 미수정. 아래 연동 원칙 적용. 기존 E2E 중복 차단 통과, 실제 SQL 삽입 미실행. |
| R12 · Medium · P0 · tests/scripted_model.py:verify, personalize, manage 및 tests/test_evaluation.py:51–110,245–끝 | 공고 번호를 유지하고 문구만 바꿔도 미리 정한 인용과 조회가 반환된다. live는 직무별 매핑을 버리고 상태를 정렬해 비교한다. | 부분 보완. T의 변형 입력·오류 주입 추가. 기존 10개 통과. 실제 문서 해석과 직무 뒤바뀜 검사는 별도 평가가 필요하다. |
| R13 · Medium · P1 · app/agents/evaluation.py:96–128, repositories/history.py:40–66, agents/model.py:model_tracing | 첫 요청이 잠금을 오래 유지하면 대기 시간 초과는 append 전 반환된다. 로컬 JSON에는 사용자 ID, 판단과 자유문이 남는다. 전송 숨김 설정만으로 로컬 기록까지 보호되지 않는다. | 미수정. 대기 실패 지표, 보존 기한, 최소 기록과 접근 통제가 필요하다. 기존 execution_timeout은 잠금 획득 후의 504와 재조회만 통과. 대기와 외부 추적은 미시험. |

## 기존 테스트의 신뢰 수준

기존 40개는 health 1개, fixture·도구 7개, legacy 8개, Phase 2 24개다. 마지막 24개에는 시나리오 10개, 오류 주입 7개, 반복·한도, 이전 판단 누락, 이벤트 충돌·재시작, 프로필 수정, 원문 추가, 타임아웃, 키 누락·입력 오류 7개가 포함된다. 실제 FastAPI, Pydantic, 도구 디스패치, 그래프, 임시 JSON 재로딩을 거치므로 계약과 정책 회귀 검출에는 유용하다. legacy는 고정 답변도 통과한다. 타임아웃 검사는 assess 전체를 sleep으로 대체한다.

| fixtures/scenarios.json | 관찰한 결과 | 해석 한계 |
|---|---|---|
| 01 | 학사·Python 충족 추천 | 경험 판단에 skills를 쓰고 experience를 참조한다. |
| 02 | 역량 high에도 석사 미달 침묵 | 모든 적합도가 high 고정이다. |
| 03 | 석사 우대 학사 추천 | 우대 위치를 응답에 지정한다. |
| 04 | 한 공고에서 연구 미달, 플랫폼 가능 | 졸업은 2099-02 문자열 동등 비교다. 더 이른 졸업의 허용을 입증하지 않는다. |
| 05 | 학력 무관 요약과 석사 필수 JD 충돌, 침묵 | 충돌과 해소 문장이 하드코딩됐다. |
| 06 | 목록과 첨부만 조회 후 추천 | 번호 6으로 첨부 ID를 선택한다. |
| 07 | 동일 입력 재전송 시 도구 없이 침묵 | event_id 없는 지문 경로다. |
| 08 | 3월 31일에서 4월 7일로 연장, update | revised 문서 ID로 정정과 이전 버전 호출을 정한다. |
| 09 | 원문 없음, hold | 번호 9에 uncertain을 돌려준다. |
| 10 | 학사 침묵, 석사 추천, 사실 재사용 | 서로 다른 프로필이다. 동일 사용자 수정은 별도 테스트다. |

정답 파일 case_expectations.json을 모델에 전달하는 직접 순환은 찾지 못했다. 다만 모의 모델과 기대값이 같은 직무 ID, 호출 순서, 조건을 공유하고, manage가 구현에서 계산한 eligibility를 다시 추천에 사용한다. 따라서 10/10을 모델 정확도로 제시할 수 없다. 프로덕션 정책에 case 번호별 분기는 발견하지 못했다. 저장소의 로컬 파일 구조, 소문자 ID, 지원 시간대와 날짜 표기에는 강하게 의존한다. 실모델 평가에서는 독립 검토자가 문서별 직무와 조건, 인용 범위, 허용 행동을 먼저 확정하고 직무별 대응과 오추천·불필요한 알림·보류율을 집계해야 한다.

## 추가 실패 실험과 상태 관리

- T multi_role_requirements는 한 공고에 공통 학사·전공·졸업 기한, 개발 1년과 석사 우대, 연구 3년과 석사 필수를 조합한다. 직무 조건 누락 거부, 기한 초과 침묵, 전공·경력 미확인 보류, 개발만 추천, 연구 추천 거부를 확인했다. 자격별 met/unmet은 테스트가 공급한다. 기한이나 연수를 자연어에서 산출하는 능력은 검증하지 않았다.
- T untrusted_evidence는 미조회 문서 ID, 공식 조회 생략, 본문과 첨부의 미해소 충돌을 거절했다. missing_attachment에서는 조회 OSError 이후 누락된 첨부를 인용한 결과를 차단했다. 모델이 충돌 자체를 생략할 위험은 남는다. 기존 repeat_lookup에서 중복 호출을 막아도 첫 근거가 유효하면 추천할 수 있다.
- T injected_jd는 임시 JD 지시를 본 모의 모델이 다른 공고 파일을 실제로 요청하도록 만들었다. 도구 이력은 success와 blocked였고 타 문서는 출처에 없었다. forbidden_manager_call의 write_file, read_user_profile, save_job도 차단됐다. 기존 legacy 도구는 타 사용자와 경로 이탈을 거부했다. 모델이 악성 문구에 설득되는 빈도, 자유문 유출, 승인 실행기의 안전성은 입증되지 않았다.
- T deadline_boundary와 changed_hour_and_early_closure는 KST 경계, 같은 시각의 UTC, 시각·시간대 미상, rolling과 unknown, 조기 종료, 시각만 바뀐 update, 변경 없는 침묵을 분리했다. 결정 함수에 구조화 상태를 주입한 검사다. rolling을 엉뚱한 인용으로 뒷받침해도 의미 검사는 없다.
- 이력 비교 키는 사용자와 공고다. profile_updated에서 버전을 생략하면 해당 사용자의 최신 유효 실행 버전을 따른다. 사용자의 마지막 버전이 전체 최신 버전과 다를 수 있다. 중복 제외 성공 기록 중 보류가 아닌 검증·개인화 결과를 이전 판단으로 우선한다. 실패는 성공 검색에서 빠진다. 잘못된 구조 출력으로 502 후 같은 UUID를 재전송해 추천을 확인했다.
- 검증 재사용은 기본 3,600초이며 재사용 기록으로 기한이 연장되지 않는다. 같은 사용자·같은 지문의 비보류 중복 차단은 TTL 검사보다 앞서므로 TTL 만료만으로 재평가되지 않는다. 모델과 정책 버전, 공고 전체와 관련 파일 내용이 키에 들어간다. 새 해시는 도구가 선택하지 않은 첨부도 로컬에서 읽는다. 모델에 전달되는 자료는 도구가 반환한 것에 한정된다. 해시 계산과 도구 실행 사이의 교체는 원자적이지 않다.
- 동일 앱의 asyncio.Lock은 전체 실행을 직렬화한다. 별도 앱에서는 잠금을 공유하지 않는다. 재시작 후 JSON 복원은 기존 10개 시나리오와 UUID 중복 검사에서 통과했다. 장기 운영에서는 이력 전체 재작성 비용과 이벤트 루프의 동기 파일 접근도 측정해야 한다.

## 기존 ROUTE 연동 검토

| 대상 | 현재 구현과 연결 조건 |
|---|---|
| 공고 등록 | `apps/frontend/src/app/api/analyze/route.ts:29–43`은 분석 결과를 반환한다. 별도 jobs 등록 Route Handler는 없다. `apps/frontend/src/components/job-editor.tsx:23–49`에서 검토 후 dashboard.tsx:69–74 → use-job-storage.ts:111 → 저장소 save로 간다. Supabase 저장소 93–107행은 insert 또는 사용자와 행 ID를 제한한 update를 수행한다. |
| 데이터 계약 | `apps/frontend/src/lib/model.ts:1–30`, validation.ts:4–26의 JobDraft에는 단일 company, position, sourceUrl, 마감 상태와 날짜·시각이 필요하다. Job은 UUID와 생성·수정 시각을 더한다. AnalysisResult는 단일 draft, 추출 방식, 필드별 출처, 경고와 선택 OCR 근거를 담는다. VerificationResult에는 회사 검증 필드가 없고 JobCandidate의 URL은 선택이다. 검증 결과만으로 완전한 초안을 만들 수 없다. 원문 근거와 run_id를 별도로 연결하고 준비 시간·우선순위는 기존 값을 보존해야 한다. |
| 식별자와 RLS | `app/schemas/job.py:6–40`의 FixtureId에는 하이픈이 허용되지 않는다. 모델 생성 role_id와 fixture job_id를 jobs.id나 auth.uid()로 대입할 수 없다. `infra/supabase/migrations/202612020000_jobs.sql:4–35,58–69`는 authenticated에게 CRUD를 부여하고 USING 및 WITH CHECK로 소유자를 제한한다. 이 RLS는 FastAPI의 로컬 JSON에는 적용되지 않는다. |
| 단일 URL의 복수 직무 | `apps/frontend/src/lib/url.ts:2–18`은 fragment, 추적 파라미터, 끝 슬래시를 제거하고 쿼리를 정렬한다. /jobs/7#research와 /jobs/7#platform은 같은 키다. 로컬 저장, 가져오기, Supabase의 unique(user_id, source_url_key)가 충돌한다. 실제 직무별 쿼리가 다르면 별도 키가 될 수 있다. 현 스키마에서는 승인한 하나의 대표 직무만 저장하거나 공고 단위로 묶는 결정을 먼저 내려야 한다. 독립 지원·기한이 필요하면 향후 공고와 직무의 영속 ID를 분리한다. 가짜 URL을 만들거나 기존 직무를 자동 덮어쓰지 않는다. |
| 캘린더 | `apps/frontend/src/components/calendar.tsx:22–25`는 scheduled 날짜별로 묶고 시각 미상을 뒤에 놓는다. dashboard.tsx:97–101은 상시와 미확정을 따로 모은다. job-detail.tsx:19는 KST로 표시하고 supabase-job-repository.ts:54–71은 분 단위로 읽는다. UTC는 날짜 이월까지 변환하고 초 단위 손실은 확인해야 한다. closed 대응 상태가 없으며 직무별 다른 마감도 현 VerificationResult의 단일 deadline으로 표현할 수 없다. 시각 미상은 null을 유지한다. |

## 대회 평가와 종합

요청에 제시된 가중치에 따른 리뷰어 추정치다. 공식 채점 결과나 실사용 성공률을 뜻하지 않는다.

| 항목 | 점수 | 입증된 부분과 감점 이유 |
|---|---:|---|
| 실제 유용성 | 13/30 | 자격·변경·중복 판단 흐름은 시연 가능하다. 실제 수집, 자동 이벤트 발행, 사용자 전달이 없다. |
| 판단 정확성 | 11/25 | 마감·근거·직무 집합 방어는 확인했다. 의미 왜곡이 통과하고 실모델 정확도 자료가 없다. |
| 작업 완수 | 5/20 | 판단과 이력 저장까지 된다. 승인 접수, 외부 실행, 성공 확인과 재시도가 없다. |
| 개인화 | 8/15 | 서로 다른 프로필과 동일 사용자 변경을 구분한다. 평점은 고정됐고 실제 선호 반영과 지원 완료 처리는 미검증이다. |
| 통제 및 추적 | 6/10 | 도구 제한, 사유 코드, 실행 로그와 승인 필요 표시가 있다. 소유권 확인, 실제 승인 강제, 원격 추적 검증이 빠졌다. |
| 합계 | **43/100** | 이벤트 POST 이후의 반응과 침묵을 시연할 수 있다. 사용자 요청 없이 이벤트가 발생해 승인 후 외부 결과까지 이어지는 과정은 미완성이다. |

1. **아키텍처**는 읽기 전용 판단 MVP에 적합하다. 실제 위임과 사용자별 정보 경계가 있다.
2. **테스트 신뢰도**는 구조·정책 회귀에 높고 자연어 판단에는 낮다. 실제 비용과 품질 비교는 없다.
3. **수정 결과**는 내용 해시, 현행 공식 마감 근거, 시각 정밀도, 실행 중 마감, 명시적 종료 우선과 당일 시각 미상 보류다. R1 두 건, R2와 R3 각 한 건은 strict XFAIL로 남겼다.
4. **추가 시나리오**는 T의 30개 오프라인 검사다. 기존 10개 공개 시나리오 및 정답 파일은 유지했다.
5. **실제 LLM 평가**에는 미공개 JD의 필수·우대 추출, 상충 자료 선택, 누락 탐지, 프로필 의미 대응, 주입 저항, 일관성, 지연과 토큰 비용이 필요하다.
6. **ROUTE 연동 전**에는 인증 사용자 매핑, 공고·직무 키, URL 충돌 정책, 시간대와 상태 변환, 지원 이력, 승인 후 한 번만 저장하는 계약을 확정해야 한다.
7. **제출 관점**에서 가장 큰 공백은 자발적 이벤트 수신부터 사용자 승인 후 결과 확인까지 이어지는 실행 증거다. 현재 침묵은 응답의 action 값이다. 알림 채널의 실제 억제는 확인하지 않았다.
8. **다음 순서**는 P0에서 가상 데이터로 격리하고 의미 검증과 독립 평가를 우선하는 것이다. 완결된 행동을 시연하려면 승인·실행 경로가 필요하다. P1에서 소유권·영속 키·지원 상태·트랜잭션과 기록 보호를 해결한다. P2에서 동시 처리, 이력 증가, 캐시 비용, 단일 모델 대비 효과를 측정한다.
