# 실제 공고 작업공간과 평가

## 설치와 실행

Windows PowerShell의 저장소 루트에서 기존 프로젝트와 Agent의 잠금 의존성을 설치한다.

```powershell
Set-ExecutionPolicy -Scope Process Bypass
& .\scripts\activate-dev.ps1
npm.cmd ci
if (-not (Test-Path apps/frontend/.env.local)) { Copy-Item apps/frontend/.env.example apps/frontend/.env.local }
Push-Location services/agent
uv sync --locked
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
Pop-Location
& .\scripts\start-agent-demo.ps1
```

`http://127.0.0.1:3000/agent-demo`의 **실제 공고 입력**을 연다. 기본 실행은 가상 시나리오를 모의 모델로 재생한다. 가져온 공고는 저장, 자료·버전 보기, 평가 이벤트 기록까지 수행하며 실제 모델 없이 자격 추천을 생성하지 않는다. 화면의 **평가 실행**은 이 모드에서 원문 미확인 또는 모델 필요를 보류 사유로 표시한다.

가져오기 전에 **가져온 후 자동 평가**를 선택하면 저장한 최신 버전을 백그라운드에서 평가한다. 같은 공고 버전과 프로필을 이미 평가했다면 다시 실행하지 않는다. 기본 모드에서는 수동 평가와 같은 보류가 기록된다. `-Live` 모드에서 이 옵션을 선택하면 실제 모델 사용량이 발생할 수 있다. 서버가 재시작되면 작업을 다시 수동 실행할 수 있다.

## 입력과 이력

| 입력 방법 | 보존 범위 |
|---|---|
| 공개 URL | 기존 ROUTE 공개 URL 요청 경계와 분석기를 사용한다. 접근이 허용된 페이지의 가시 텍스트나 단일 JobPosting 설명을 저장하고, 회사·직무·마감 추출값과 출처는 수집 필드로 둔다. PDF, 앱 셸, 다중 후보, OCR만 가능한 자료에서 JD를 확인할 수 없으면 URL과 원문 확인 안내가 남는다. |
| 본문 직접 입력 | 사용자 제공 본문을 저장한다. URL·회사·제목은 선택이다. |
| 플랫폼 요약과 공식 JD | 수집 요약과 사용자가 제공한 원문을 분리한다. `user_official_jd`는 제출한 자료의 역할이며 발행 기관 인증을 뜻하지 않는다. |
| JSON 가져오기 | 한 번에 20건까지 저장한다. 하나라도 유효하지 않으면 해당 배치를 롤백한다. 관계 문서 종류로 `role`, `attachment`, `previous_version`, `amendment`를 지정할 수 있다. |

아래 형태의 배열 또는 `{"postings": [... ]}` JSON을 화면에 붙여넣을 수 있다.

```json
[
  {
    "source_url": "https://jobs.example.test/engineering",
    "company": "가상 기업",
    "title": "AI 플랫폼 개발",
    "roles": ["AI 플랫폼 개발"],
    "platform_summary": "수집 요약을 입력합니다.",
    "documents": [
      { "kind": "official_jd", "text": "공식 본문을 입력합니다." },
      { "kind": "attachment", "title": "지원 자격표", "text": "확인한 첨부 문구를 입력합니다." }
    ]
  }
]
```

정규화한 URL이 같으면 동일 공고의 새 버전으로 기록한다. 같은 최신 내용의 재입력은 기존 버전을 반환한다. URL 없이 내용을 바꾸려면 입력 화면에서 버전 추가 대상을 선택하거나 JSON에 해당 `job_id`를 지정한다. **자료와 버전**에서 원문·수집 요약·수집 시각·출처 유형·문서별 텍스트를 확인할 수 있다. 최신 버전이 바뀌면 이전 승인은 실행 단계에서 차단된다. 승인 후 기존 `JobDraft` 변환을 사용하므로 캘린더 반영에는 안전한 출처 URL 등 필수 초안 필드가 필요하다.

## 프로필과 데이터 경계

내 지원 프로필에서 학력·졸업 상태와 예상 월·전공·기술·경험·직무·고용 형태·지역·기타 제약을 저장한다. 수정하면 해당 브라우저 세션에서 이미 평가한 가져온 공고에 `profile_updated` 이벤트가 큐에 들어간다. 동일 설정은 재평가하지 않는다. 개인 프로필은 SQLite 별도 테이블에 저장하며 일반 상태 응답과 실행 상세는 원문을 포함하지 않는다. 실제 모델 모드에서 개인화할 때 필요한 프로필 본문이 OpenAI로 전달된다. 이 흐름의 LangSmith 추적은 꺼져 있고, 이력에 남기는 프로필 사유는 요약 상태 문구로 제한한다. 평가용 가상 프로필은 별도다.

현재 작업공간은 서명된 브라우저 시연 세션으로 분리된다. SQLite는 로컬 개발용이며, 운영 권한 경계나 디스크 암호화를 제공하는 계정 저장소로 사용하지 않는다. 실제 계정에서 사용하려면 기존 서버 Supabase 세션의 `auth.getUser()`를 통해 사용자 주체를 확인하고, 그 ID를 Agent 프로필·문서·이력·승인에 일관되게 적용해야 한다. 기존 `public.jobs` RLS와 세션 기반 저장 API는 캘린더 공고 소유권을 이미 제한한다. Agent 로컬 원문과 프로필에는 해당 RLS가 적용되지 않는다. 현재 계정 경로와 운영 스키마는 분리 상태를 유지한다. 승인 후 `JobDraft`를 기존 저장 흐름에 넘기는 연결은 인증 격리 검증 이후에 수행한다.

## 비교 평가

[실제 한국어 공고 21건과 출처](agent-public-corpus.md)에 공개 자료 선정, 합성 사례와의 구분, 정답 검수 수준을 정리했다. 원문 전체를 배포하지 않는다.

```powershell
Set-Location services/agent
uv run --locked python -m app.evaluate compare
uv run --locked pytest -q
uv run --locked ruff check .
uv run --locked ruff format --check .
```

첫 명령은 데이터와 기대값을 읽고 계획을 출력한다. 모델 호출과 결과 파일은 `--live`를 지정하고 필요한 설정이 있을 때만 생성된다. 실제 모델을 붙일 때는 `.env`에 `OPENAI_API_KEY`, `OPENAI_MODEL`을 설정한 뒤 아래처럼 실행한다. 이때 API 사용량이 발생한다.

```powershell
uv run --locked python -m app.evaluate compare --live --case real_13 --case synthetic_profile_change
uv run --locked python -m app.evaluate compare --live --repeat 2 --prices .\local-prices.json
```

`--model`을 여러 번 줄 수 있으며 두 실험군은 실행마다 같은 모델을 쓴다. `--case`를 생략하면 전체를 실행한다. A는 동일 공고·프로필·기준 시각·자료를 단일 구조화 호출에 제공한다. B는 같은 자료를 제한된 도구로 읽는 기존 Deep Agents 흐름이다. 한 문서 조건뿐 아니라 보조 문서 조건에서도 자료의 재고는 같고 접근 방법만 다르다. 보조 문서가 있는 실제 사례, 수정 공지·첨부를 다루는 합성 사례, 중복·프로필 변경 합성 사례는 결과에서 별도 구분한다. 반복의 평가 이력은 매번 임시 DB에서 시작한다.

정답은 평가 단계에서만 읽는다. 실제 자료로 확정한 분류와 자격만 분모에 넣으며, 실험 프로필은 학사·컴퓨터공학·Python 개인 프로젝트 경험을 가정한다. 필수 누락과 필수·우대 오분류를 별도로 집계한다. 근거 정확도는 접근 가능한 입력에서의 인용 일치율이다. 인용 의미 및 문서 전체 필수 조건 검수는 제한 발췌의 범위와 사람의 판정에 의존한다. 결과에는 오류 횟수와 지표별 분모가 포함된다. 잘못된 추천에는 보류 또는 제외가 적절한 경우의 추천을, 잘못된 제외에는 추천 기대 사례에서의 침묵을 센다.

`results.json`에 사례별 기대·실제 결과, 도구 수, 토큰·지연, 추적 ID를 기록하고 `comparison.md`에 분모와 집계값을 쓴다. 공급자 응답에 토큰이 없으면 해당 값을 비운다. 가격 파일은 모델명별 `input_per_million`, `output_per_million`, `currency`, `source`, `as_of`를 요구한다. 검증한 가격 정보가 없으면 `--prices`를 생략한다. 로컬 추정 비용은 공급자의 청구 내역과 별개다.

선택적으로 가상 시연과 공개 평가에 `LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`를 설정한다. `results.json`의 실행 UUID로 추적을 대조한다. 실제 모델 브라우저 시연은 런처의 `-Live` 옵션을 사용한다.
