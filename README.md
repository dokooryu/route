# ROUTE

ROUTE는 채용 공고를 정리하고 지원 일정을 관리하는 웹앱입니다. 기존 일정 관리·공고 분석 기능 위에 **개인 에이전트**를 더해, 사용자의 조건에 맞는 기회를 탐색하고 근거와 적합도를 확인한 뒤 사용자가 승인하도록 합니다.

[서비스 열기](https://route-rsj0402-6579.vercel.app)

## 개발 배경

기존 ROUTE는 사용자가 찾은 공고를 저장하고 마감과 지원 계획을 관리했습니다. 새 ROUTE Agent는 채용 기회를 찾는 단계부터 사용자의 프로필과 탐색 이력을 반영하고, 공고 원문 확인·자격 검토·개인화를 거쳐 기존 일정 흐름에 연결합니다. 출처나 조건이 충분히 확인되지 않은 경우 추천을 강행하지 않고 보류합니다.

## 주요 기능

- 공고 URL 분석, HTML·공개 데이터 추출과 이미지 OCR, 추출값 확인 및 수정
- 공고 저장·검색·수정·삭제, 중복 방지, 월간 캘린더
- Supabase 이메일 인증 및 계정별 공고 저장(설정 시)
- 준비 시간·우선순위·가용 시간을 반영하는 Python Branch & Bound 지원 조합 비교
- 개인 Agent의 프로필 기반 채용 탐색, 근거·지원 자격·선호 적합도 검토
- 승인·거절과 변경 감지, 중복 이벤트 침묵, 승인된 제안의 일정 반영

## 아키텍처

```mermaid
flowchart LR
  Browser[Next.js 웹앱] --> WebAPI[공고 분석·Agent 프록시]
  WebAPI --> Extract[기존 공고 수집·검증]
  WebAPI --> AgentAPI[FastAPI Agent]
  AgentAPI --> Manager[Deep Agents Manager]
  Manager --> Search[탐색 도구·검색 계획]
  Manager --> Verify[Verification: 원문·출처·조건 검증]
  Manager --> Personal[Personal: 프로필 적합도]
  Search --> Provider[오프라인 corpus 또는 실제 검색 API]
  Verify --> Docs[(세션별 SQLite 문서·버전)]
  Personal --> Profile[(세션별 SQLite 프로필)]
  Manager --> Gate[Python 결정 정책]
  Gate --> Approval[(승인 대기·실행 기록)]
  Browser -->|승인 또는 거절| Approval
  Approval --> Calendar[Agent 시연 캘린더]
  Browser --> Existing[기존 ROUTE 일정·저장소]
  Optimize[Python Branch & Bound] --> Existing
```

`apps/frontend/`에는 Next.js 화면, URL 수집 경계와 브라우저 저장소가 있습니다. `services/agent/`에는 FastAPI, Deep Agents 기반 워크플로와 SQLite 시연 저장소가 있습니다. `services/optimizer/`는 지원 일정 조합을 계산하고 `infra/supabase/`는 계정 저장 마이그레이션을 제공합니다.

Agent의 적응형 탐색은 프로필·기존 공고·검색 이력을 읽고, 검색 결과의 중복·실패·새 표현을 바탕으로 다음 질의와 조회 대상을 정합니다. 후보 원문은 기존 ROUTE 수집 경계를 거친 뒤 Verification과 Personal 단계로 전달됩니다. 모델은 근거와 행동 제안을 만들며, 최종 결정과 승인 상태 검사는 서버 정책이 담당합니다. [탐색 설계와 도구 경계](docs/architecture/adaptive-opportunity-search.md) · [Agent 시스템 구조](docs/architecture/agent-system.md)

## 추천과 사용자 승인 정책

- 공식 출처와 현재 공고 원문, 조건, 모집 상태를 확인하지 못하면 `hold`로 보류합니다. 검색 결과 요약이나 가상 fixture만으로 실제 기회라고 판정하지 않습니다.
- 지원 필수 조건의 근거가 없으면 `unknown`으로 둡니다. 확인된 필수 조건을 충족하지 않으면 적격 추천을 만들지 않습니다.
- 새 기회는 추천 제안으로 남고 사용자가 승인해야 일정에 반영됩니다. 사용자는 거절할 수 있으며, 거절·실행 결과와 공고 버전이 후속 판단에 반영됩니다.
- 이미 처리한 동일 이벤트는 `silence`로 반복 알림을 막습니다. 마감·조건 등 변경된 공고는 재검증 후 갱신 제안을 만들 수 있습니다.
- 종료 또는 부적격 상태는 자동으로 기존 일정을 삭제하지 않습니다. 현재 정책에는 일정 취소·철회 제안이 없습니다.
- 로컬 시연의 Agent 승인 일정은 별도 시연 캘린더에 저장됩니다. 기존 ROUTE 브라우저 저장소로 가져오는 동작은 공식 출처·원문·적격성 확인을 통과한 승인 건에 한해 제공되며, 세션 시연과 운영 계정 연결은 별도입니다.

## 설치 및 실행

필요 환경은 Node.js **22.12 이상**, Python **3.12**, `uv`, npm입니다. 저장소 루트에서 PowerShell을 사용합니다.

```powershell
npm ci
Push-Location services/agent
uv sync --locked
Pop-Location
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-agent-demo.ps1
```

브라우저에서 `http://127.0.0.1:3000/opportunities`를 엽니다. 실행 스크립트는 기본적으로 오프라인 시연 Agent를 사용합니다. Agent만 실행하거나 실제 모델 평가 환경을 설정하는 방법은 [Agent 작업공간 안내](docs/architecture/agent-workspace.md)를 참고하세요.

기존 웹앱의 Supabase 계정 저장은 선택 설정입니다. [프론트엔드 환경변수 예시](apps/frontend/.env.example)를 `apps/frontend/.env.local`로 복사하고 프로젝트 값을 입력한 뒤, [Supabase 마이그레이션](infra/supabase/migrations/)을 적용합니다. 실제 Agent 모델 호출에는 `services/agent/.env`의 `OPENAI_API_KEY`가 필요하며, 실제 웹 검색에는 `TAVILY_API_KEY`도 필요합니다. 비밀값 파일은 저장소에 올리지 마세요.

## 오프라인 시연과 실제 모델 실행

기본 시연은 고정 모의 모델과 합성 fixture/corpus를 사용합니다. API 키나 외부 검색 없이 프로필 입력, 탐색 흐름, 근거 표시, 승인·거절, 중복 침묵을 살펴볼 수 있습니다. 이는 실제 채용 공고 검색이나 모델 성능을 뜻하지 않습니다.

실제 모델 모드는 `scripts/start-agent-demo.ps1 -Live`로 별도 실행합니다. `OPENAI_API_KEY`와 `OPENAI_MODEL` 설정이 필요하고 실제 API 사용량이 발생합니다. 실제 웹 탐색은 Tavily 설정도 필요합니다. 실제 실행 결과는 아래 평가 기록처럼 범위와 한계를 나누어 읽어야 하며, 오프라인 시연 결과와 합산하지 않습니다. 승인된 단계별 실행 방법과 예산 안내는 [유료 API 테스트 안내](docs/architecture/paid-api-test.md)에 있습니다.

## 평가 결과와 한계

2026-12-22 통합 검증에서는 오프라인 Agent 테스트 196개 통과(11개 제외), 프론트엔드 테스트 452개 통과(1개 제외), Python optimizer 테스트 23개 통과, TypeScript 검사와 프로덕션 빌드 통과를 기록했습니다. Playwright는 Supabase 미설정 전체 실행에서 인증 화면 대기 테스트 4개가 실패했고, 테스트 설정 인증 재실행 4개와 Agent 시연 6개를 포함해 비라이브 사례는 두 실행에 걸쳐 통과했습니다. 라이브 공고 테스트 3개는 제외됐고, 단일 전체 E2E 실행에서 모두 통과한 것은 아닙니다.

실제 모델 기록도 범위가 제한됩니다. C2는 별도 Verification 실행에서 인용 29/29 일치를 기록했지만 최종 통합 코드 회귀 결과가 아닙니다. C3는 수동 구성 Verification 입력을 사용한 Personal 단독 비교 6건으로, 전체 파이프라인이나 출처 검증을 증명하지 않습니다. 원 평가에서 한 synthetic 결과의 프로필 인용이 의미상 맞지 않는 문제도 확인되어, 구조 검증 통과를 인용 정확성으로 해석하지 않습니다. C4는 Manager가 Verification과 Personal에 위임한 실제 API 실행으로 6회 호출을 완료했으나, fixture 출처가 확인되지 않아 최종 `hold`였고 승인·일정 반영은 없었습니다. 세션별 상세 기록과 비식별 요약은 공개 저장소에서 제외하고 로컬 보관합니다.

한계로는 실제 공고의 출처 확인과 복잡한 JD 해석이 남아 있고, 로컬 SQLite 시연 세션은 운영 계정 저장소가 아닙니다. 실제 계정과 Agent 프로필·승인 흐름의 통합, 일정 취소·철회 제안, 실제 모델에서의 폭넓은 성능 평가는 완료된 것으로 주장하지 않습니다.

## 제출 자료

대회 제출용 설명·시연 문서와 세션별 상세 기록은 로컬 보관소에 두며 GitHub 저장소에는 포함하지 않습니다. 스크린샷과 영상은 새 시연 후 준비합니다.

## 주요 명령

```powershell
npm run typecheck
npm run test
npm run test:python
npm run build
```

개발 서버가 실행 중일 때 브라우저 테스트를 별도로 실행할 수 있습니다.

## 관련 코드

- [공고 추출](apps/frontend/src/lib/extraction/)
- [Agent 워크플로](services/agent/app/agents/)
- [적응형 검색](services/agent/app/search.py)
- [지원 일정 최적화](services/optimizer/optimizer.py)
- [브라우저·Supabase 저장소](apps/frontend/src/lib/storage/)
