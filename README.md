# ROUTE · 채용 지원 캘린더 MVP

실제 공고 URL을 서버에서 가져와 기업명·직무·마감 정보를 추출하고, 사용자가 확인·수정한 뒤 월간 캘린더에 등록하는 Next.js 앱입니다. 선택한 공고의 지원 조합은 Python의 Branch & Bound로 비교합니다. 외부 AI API와 Google Calendar는 사용하지 않습니다. 앱은 샘플 데이터 없이 시작합니다.

## 실행

Node.js 22.12 이상, npm, Python 3.11 이상이 필요합니다. Python 최적화는 표준 라이브러리만 사용하므로 pip 설치나 별도 Python 서버 실행은 필요하지 않습니다. 검증 환경은 Windows / Node.js 24.12.0 / Python 3.13.9입니다.

```powershell
python --version
npm ci
npm run dev
```

브라우저에서 **http://127.0.0.1:3000** 을 엽니다. 서버는 기본적으로 로컬 주소에서만 수신합니다.

```powershell
npm run typecheck
npm run test
npm run test:python
npm run build
npm run start
```

`npm run start`는 빌드 후 실행합니다. dev와 start를 같은 포트에서 동시에 실행하지 마세요.

## 사용 방법

1. **공고 등록**을 눌러 개별 채용 공고 URL을 붙여넣습니다.
2. **공고 분석하기**로 서버가 공개 HTML을 가져옵니다.
3. 추출된 값, 필드별 출처와 경고를 원본과 비교하고 수정합니다.
4. 마감일 지정 / 상시채용 / 마감 미확정 중 상태를 선택합니다. 시간이 미기재된 공고는 시간 입력란을 비워 둡니다.
5. **확인 후 등록**을 눌러야 저장됩니다. 분석만으로는 저장하지 않습니다.
6. 날짜가 있는 공고는 해당 월 캘린더, 나머지는 **미확정·상시채용** 목록에 보관합니다.
7. 공고를 눌러 상세와 원본 링크를 보고 수정·삭제할 수 있습니다.

접근 제한이나 분석 실패 시 **직접 입력하기**로 이어갈 수 있습니다. 원본 URL, 기업명, 직무는 필수입니다. 검색, 오늘/이전 달/다음 달 이동, 선택 날짜 일정 조회, JSON 내보내기도 지원합니다.

## 프로젝트 구조

```text
src/
  app/
    page.tsx                 월간 캘린더 진입점
    layout.tsx               한국어 문서·메타데이터
    globals.css              Tailwind CSS 4 및 반응형 스타일
    error.tsx                화면 오류 복구
    api/analyze/route.ts     POST 분석 API (Node.js runtime)
    api/optimize/route.ts    POST Python 최적화 API (Node.js runtime)
  components/
    dashboard.tsx            화면 상태·조회·저장소 연결
    calendar.tsx             월간 42칸 캘린더
    job-editor.tsx           URL 분석 → 확인·수정 → 저장
    job-detail.tsx           상세·원본 링크·수정·삭제
    modal.tsx                키보드 접근 가능한 native dialog
  lib/
    model.ts                 공고·분석 결과 타입
    dates.ts                 Asia/Seoul 날짜 및 캘린더 계산
    url.ts                   원본 URL 보존과 중복 키 정규화
    validation.ts            입력·저장 데이터 검증
    extraction/
      analyze.ts             HTML 분석과 지원 사이트 공개 데이터 수집 연결
      kakaobank.ts           카카오뱅크 공개 공고 응답 검증·추출
      kia.ts                 기아 공개 여부·공고 식별자·접수 종료 검증
      ocr.ts                 공고 이미지 탐색·신뢰도 검증·결과 병합
      ocr-runtime.ts         OCR 동시 실행·시간 제한과 작업자 종료
      ocr-worker.cjs         별도 작업자에서 로컬 Tesseract·Sharp 실행
      extract.ts             Cheerio 기반 JSON-LD/HTML 추출
      deadline.ts            보수적인 날짜·시간 분석
    security/
      safe-fetch.ts          공개 주소 검사·DNS 고정·제한된 수집
      errors.ts              외부에 표시 가능한 오류
    optimization/
      types.ts               UI/API/Python JSON 계약
      input.ts               계산 요청 검증
      python-runner.ts       Python 실행·취소·시간/용량/동시 실행 제한
      groups.ts              비교 대상 날짜 필터·그룹 제안
    storage/
      job-repository.ts      저장 인터페이스와 localStorage 어댑터
python/
  optimizer.py              실제 B&B 계산기와 JSON 입출력 진입점
  test_optimizer.py         Python 전수 탐색·경계값·CLI 테스트
tests/
  extraction.test.ts         구조화 데이터·HTML·모호한 마감·안전한 텍스트
  security.test.ts           SSRF·리디렉션·응답 크기·압축 제한
  storage.test.ts            CRUD·중복·손상·저장 공간·확장 필드
  dates.test.ts              서울 날짜·윤년·월간 그리드
  api.test.ts                실제 추출기와 API 연결·입력·Origin·오류
  live.test.ts               선택한 실제 URL의 네트워크 검증 (선택 실행)
  e2e/                      브라우저 사용 흐름과 모바일 화면
```

구현 순서: ① 모델·저장소 ② 안전한 서버 수집·추출 ③ 확인 폼·캘린더·공고 관리 ④ 단위/API/브라우저 테스트·빌드·개발 서버 검증.

## 데이터 모델과 저장

```ts
type DeadlineStatus = "scheduled" | "rolling" | "unknown";
interface Job {
  id: string;
  company: string;
  position: string;
  deadlineDate: string | null; // YYYY-MM-DD, Asia/Seoul
  deadlineTime: string | null; // HH:mm, 미기재 시 null
  deadlineStatus: DeadlineStatus;
  sourceUrl: string;
  createdAt: string;           // UTC ISO timestamp
  updatedAt: string;           // UTC ISO timestamp
  estimatedHours?: number | null; // 비교용 준비 시간 (분 단위 입력 가능)
  priorityScore?: number | null;  // 비교용 우선순위 점수 (0 이상 정수)
}
```

- `scheduled`: 유효한 날짜 필수, 시간 선택.
- `rolling`: 명시적 상시채용 / 채용 시 마감. 날짜·시간은 null.
- `unknown`: 확인할 수 없는 마감. 날짜·시간은 null.
- 저장 키는 `deadline-note:jobs:v1`, 형식은 `{ version: 1, jobs: Job[] }`입니다.
- 읽기·쓰기 실패와 손상된 데이터를 감지하며, 손상 데이터를 빈 배열로 덮어쓰지 않습니다.
- 브라우저·프로필·origin마다 저장소가 분리됩니다. localhost와 127.0.0.1도 저장소가 다릅니다. 다른 기기로 동기화되지 않으며, 브라우저 데이터 삭제 시 공고도 삭제됩니다.
- 원본 링크는 경로 끝 `/`와 의미 있는 쿼리 문자열을 보존합니다. 중복 키에만 fragment·UTM·gclid·fbclid 제거, 쿼리 정렬, 끝 `/` 정규화를 적용합니다. 의미 있는 job id 쿼리는 보존합니다.
- localStorage는 트랜잭션 저장소가 아닙니다. 탭 간 변경은 반영하지만 여러 탭의 정확히 동시 쓰기에는 마지막 쓰기가 우선할 수 있습니다.

Supabase 전환 시 `JobRepository`의 비동기 `list / save / savePreparation / remove`를 구현하고 `dashboard.tsx`의 저장소 생성부를 교체하면 됩니다. 사용자 인증, 사용자별 RLS와 정규화 URL의 unique constraint는 전환 단계에서 추가하세요. 비교 계산기는 저장소와 독립적이며, `savePreparation`은 선택한 공고의 입력을 한 번에 검증·저장합니다.

## 추출 규칙

1. `application/ld+json`에서 `JobPosting`을 우선합니다. 배열, `@graph`, `@type` 배열을 지원하고, 깨진 블록은 다른 정상 블록을 방해하지 않습니다.
2. `hiringOrganization.name`, `title`, `validThrough`를 우선합니다. 공고가 여러 개면 현재 URL과 일치하는 한 건만 선택하며 모호하면 수동 입력을 요청합니다.
3. 없거나 비어 있는 필드는 본문 라벨, microdata, 제목·메타데이터에서 보완합니다. 플랫폼의 `og:site_name`을 고용 기업명으로 사용하지 않습니다. 제목에서 얻은 후보는 확인 경고를 표시합니다.
4. `validThrough`가 없다는 이유로 상시채용으로 분류하지 않습니다. 명시적인 상시채용 문구가 있어야 합니다.
5. 마감 라벨 가까이의 완전한 연·월·일과 명확한 접수기간 종료일만 사용합니다. 게시일, 연도 없는 날짜, D-day, 상대 날짜, 모호한 월말은 마감일로 추정하지 않습니다.
6. offset 또는 Z가 명시된 날짜시간은 Asia/Seoul로 변환합니다. 날짜만 있으면 시간은 null입니다. 시간대 없는 날짜시간은 날짜만 보존하고 시간은 비워 두며 경고합니다. 본문 시간도 KST/한국 시간 등 명확한 시간대가 필요합니다.
7. 여러 마감 후보나 구조화 데이터·본문 간 충돌은 사용자 확인 대상으로 남깁니다. 결과는 사용자가 확인하기 전까지 저장하지 않습니다.
8. 원본 HTML은 렌더링하지 않고 텍스트만 React로 출력합니다.

카카오뱅크처럼 JavaScript로 상세 정보를 채우는 지원 사이트는, 해당 페이지가 인증 없이 사용하는 공개 공고 데이터 응답을 검증한 후 보완합니다. 카카오뱅크의 초기 HTML에는 현재 시각을 표시하는 임시 값이 있으므로 마감으로 사용하지 않습니다. 공개 데이터 요청에도 동일한 SSRF 방어를 적용하고, HTML·공개 데이터 수집은 하나의 12초 제한을 공유합니다. JSON-LD가 완전하게 제공되면 이를 우선합니다. 사이트별 어댑터가 없는 JavaScript 전용 공고와 불규칙한 HTML은 수동 보정이 필요할 수 있습니다. 로그인·접근 제한 우회와 비공개 API 수집은 하지 않습니다.

## URL 수집과 오류

- HTTP(S) 기본 포트만 허용하며 URL 계정 정보, 내부 호스트명, 내부·특수 IPv4/IPv6를 거부합니다.
- DNS 전체 결과를 검사하고, 검증한 IP를 실제 연결에 고정합니다. Host/SNI와 TLS 인증서 검증은 유지합니다.
- 리디렉션마다 URL·DNS를 다시 검사하고 최대 3회로 제한합니다.
- DNS·연결·수신 전체 12초, 헤더 32 KiB, 압축 전후 본문 각각 2 MiB로 제한합니다.
- 서버는 사용자 쿠키·인증 정보를 전달하지 않습니다. 401/403/429, 로그인·접근 제한 화면은 오류와 수동 입력으로 처리합니다.
- API 요청은 8 KiB, URL은 2,048자, 동시 외부 수집은 프로세스당 4개로 제한합니다.
- 외부 HTML의 HTTP charset과 meta/BOM 인코딩을 Cheerio로 처리합니다.
- Node.js DNS·소켓을 사용하므로 Node.js 서버가 필요합니다. 정적 export나 Edge-only 런타임용 앱은 아닙니다.

## API

```http
POST /api/analyze
Content-Type: application/json

{"url":"https://example.com/jobs/123"}
```

성공: `{ draft, method, sources, warnings }`. 실패: `{ error: { code, message } }`. 응답은 `no-store`이며 수집·분석된 HTML 원문은 클라이언트로 보내지 않습니다.

## 검증

개발 서버를 실제 실행하고 데스크톱·모바일 화면을 브라우저로 확인했습니다. 자동 테스트 218개와 브라우저 테스트 10개를 통과했습니다. 브라우저 검증은 빌드된 프로덕션 서버에서 실제 IBK 이미지 공고의 분석·원문 확인·캘린더 등록을 포함합니다. 카카오뱅크 실제 URL의 분석·마감 확인·캘린더 등록도 별도 브라우저 테스트로 검증합니다. 실제 URL 테스트 1개는 환경 변수 지정 시만 실행되며 기본 테스트에서는 skip합니다.

```powershell
# 별도 터미널에서 npm run dev 실행 후
npm run test:e2e
```

Windows에서는 설치된 Microsoft Edge의 headless 모드를 사용합니다. 다른 환경에서는 `npx playwright install chromium` 후 실행하거나, 설치된 채널을 `PLAYWRIGHT_CHANNEL=chrome` 등으로 지정할 수 있습니다. 테스트 스크린샷은 `test-results/desktop.png`, `test-results/mobile.png`에 생성됩니다.

E2E 범위: 수동 등록 → 새로고침 후 보존 → 수정 → 중복 차단 → 삭제, 실제 API의 URL 거부, 달력 42칸, 모바일 가로 넘침, 날짜 지정·상시·미확정 분석 결과의 확인/수정 후 저장. 마지막 세 시나리오의 외부 분석 응답은 고정하여 UI를 검증하고, API 테스트에서는 수집 계층만 대체한 상태로 실제 추출기를 실행합니다.

실제 URL 검증은 고정 응답을 사용하지 않습니다. 검증한 URL의 동작은 네트워크와 사이트 정책에 따라 달라집니다.

| 실제 URL | 관찰한 결과 |
| --- | --- |
| [사용자 제공 IBK기업은행 이미지 공고](https://ibk1.incruit.com/hire/viewhire.asp?projectid=114) | 로컬 OCR로 이미지의 체험형 청년인턴 제목을 읽고, 본문의 축약 접수기간과 결합해 2026-11-16 10:00 (Asia/Seoul)를 실제 URL과 프로덕션 서버에서 검증했습니다. 이미지에 쓰인 2027년 동계와 지원 연도 ’26을 구분합니다. |
| [사용자 제공 기아 공고](https://career.kia.com/apply/applyView.kc?recuYy=2026&recuType=N3&recuCls=21) | 공개 여부 확인 후 상세 데이터를 읽어 2026-11-04 11:00 (Asia/Seoul)를 추출했습니다. 빌드된 앱에서 실제 캘린더 등록과 원본 링크를 검증했습니다. |
| [사용자 제공 카카오뱅크 공고](https://recruit.kakaobank.com/jobs/269180) | 실제 공개 응답을 읽어 카카오뱅크 / 인증 플랫폼 기획 담당자 (채용연계형 인턴) / 2026-11-02 23:59 (Asia/Seoul)를 추출했습니다. 초기 HTML의 임시 날짜를 사용하지 않는 회귀 테스트를 추가했습니다. |
| [사용자 제공 CLASS101 공고](https://jobs.class101.net/job_posting/eRRjbKNN) | 직접 서버 요청에 HTTP 429. 우회하지 않았으며 자동 추출 성공을 확인하지 못했습니다. 수동 입력으로 진행할 수 있습니다. |
| [Python.org 개별 채용 공고](https://www.python.org/jobs/8135/) | 실제 API가 HTTP 200 HTML을 받아 직무 후보를 반환했습니다. 기업명 자동 추출 부족을 확인해 본문 직무 라벨과 OG 메타데이터를 함께 검증하는 규칙과 회귀 테스트를 추가했습니다. 이후 실제 재요청은 시간 초과여서 보완 규칙의 완전한 live 성공은 확인하지 못했습니다. |
| Google Careers 개별 URL | HTTP 200이지만 검색 화면 메타데이터만 있어 기업명·마감을 확정하지 못했습니다. 전체 추출 성공으로 계산하지 않았습니다. |
| Lever 공개 공고 | 수집 전체 12초 제한으로 TIMEOUT. 수동 입력 대상입니다. |

원하는 URL로 재검증:

```powershell
$env:LIVE_JOB_URL = 'https://실제-공고-URL'
npm run test -- tests/live.test.ts
Remove-Item Env:LIVE_JOB_URL
```

live 테스트는 기업명과 직무 모두 추출해야 성공합니다. 접근 제한 오류 자체를 검증하려면 추가로 `$env:LIVE_EXPECT_ERROR = 'ACCESS_RESTRICTED'`를 지정하고 끝나면 해당 환경 변수를 제거하세요. 일반 개발·테스트에서는 외부 사이트 호출을 자동 실행하지 않습니다.

## 참고 문서

[Next.js App Router](https://nextjs.org/docs/app), [Cheerio 문서 로딩과 인코딩](https://cheerio.js.org/docs/basics/loading/), [Schema.org validThrough](https://schema.org/validThrough), [JobPosting 지침](https://developers.google.com/search/docs/appearance/structured-data/job-posting), [OWASP SSRF 예방](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).

### 카카오뱅크 마감 누락 회귀 검증

```powershell
$env:LIVE_JOB_URL = 'https://recruit.kakaobank.com/jobs/269180'
$env:LIVE_EXPECT_DATE = '2026-11-02'
$env:LIVE_EXPECT_TIME = '23:59'
npm run test -- tests/live.test.ts --reporter=verbose --disableConsoleIntercept
Remove-Item Env:LIVE_JOB_URL,Env:LIVE_EXPECT_DATE,Env:LIVE_EXPECT_TIME

# 별도 터미널에서 npm run dev 실행 후 실제 브라우저 등록 검증
$env:LIVE_KAKAOBANK_E2E = '1'
npm run test:e2e
Remove-Item Env:LIVE_KAKAOBANK_E2E
```

이 opt-in E2E는 외부 응답을 대체하지 않고 실제 공개 URL을 분석합니다. 기본 E2E 실행에서는 네트워크 의존성을 줄이기 위해 skip합니다. 위 마감은 2026-10-30에 확인한 값이며 공고 내용이 변경되면 기대값도 확인해야 합니다. 카카오뱅크에서 `receiveEndDatetime`으로 제공하는 시간대 없는 현지 시각은 해당 사이트의 한국 시간으로 해석합니다. 다른 사이트의 시간대 없는 날짜시간에는 이 규칙을 적용하지 않습니다.
## 이미지 공고 OCR

HTML·JSON-LD·지원 사이트의 공개 데이터로 충분한 정보를 얻지 못하고 본문에 공고 이미지가 있으면 한국어·영어 OCR을 실행합니다. 로고·메뉴·추적 이미지와 중복 썸네일은 제외하고 최대 3개를 분석합니다. 이미지로 읽은 필드는 `ocr` 출처와 원본 이미지 링크, 읽은 텍스트를 표시하며 사용자가 확인해야 저장됩니다. 추출 문자는 HTML로 실행하지 않습니다.

Tesseract.js와 Sharp는 서버에서 실행합니다. 언어 데이터는 npm 패키지로 설치하며 `postinstall`, `predev`, `prebuild`가 `scripts/prepare-ocr.mjs`로 `.ocr-data/`에 준비합니다. 실행 중 외부 AI API, OCR 서비스, 모델 CDN을 호출하지 않습니다. 수동 준비 명령은 `npm run prepare:ocr`입니다. `.ocr-data/`는 생성 파일이므로 Git에 포함하지 않습니다.

- 이미지 URL과 모든 리디렉션에도 공개 IP·DNS 고정·인증정보 차단 검증을 적용합니다.
- 실제 파일 시그니처가 있는 PNG/JPEG/WebP/GIF만 사용합니다. SVG·PDF·data URL은 이번 단계에서 지원하지 않습니다.
- 이미지당 5 MiB, 24백만 픽셀을 넘기지 않습니다. 이미지 요청은 각각 8초, OCR 전체는 최대 60초이며 별도 작업자를 실제 종료합니다.
- 프로세스당 OCR은 한 건씩 실행하고, 긴 이미지는 겹치는 영역을 두고 최대 8구간을 분석합니다. 분석 범위를 넘기거나 인식에 실패하면 경고와 수동 입력을 제공합니다.
- 날짜의 숫자 신뢰도가 낮으면 채우지 않습니다. `O → 0`, `l → 1`처럼 문자를 숫자로 고치지 않습니다.
- 본문과 이미지의 마감이 충돌하면 미확정으로 남깁니다. 시간을 찾지 못하면 null입니다.
- 축약 연도 `’26`은 문서나 이미지에 명시된 네 자리 연도의 세기가 확인되어야 해석합니다. 현재 날짜로 연도를 추정하지 않습니다. 같은 접수기간의 종료일은 명시된 시작 연도를 공유할 수 있지만 연도 변경은 추정하지 않습니다.
- `ibk1.incruit.com`의 접수 시간은 해당 국내 채용 사이트의 한국 시간으로 해석합니다. 다른 사이트의 시간대 없는 시각은 기존처럼 비워 둡니다.
- OCR 후 확인 화면은 최대 90초까지 기다립니다. 서버리스 환경은 90초 실행과 작업자·WASM·로컬 데이터 파일을 지원해야 합니다. Next.js 빌드는 작업자·언어 데이터·엔진 파일을 추적 목록에 포함합니다.

아래 live 검증은 이미지를 포함한 실제 URL과 로컬 OCR 엔진을 사용합니다.

```powershell
$env:LIVE_JOB_URL = 'https://ibk1.incruit.com/hire/viewhire.asp?projectid=114'
$env:LIVE_EXPECT_COMPANY = 'IBK기업은행'
$env:LIVE_EXPECT_POSITION = '체험형 청년인턴'
$env:LIVE_EXPECT_DATE = '2026-11-16'
$env:LIVE_EXPECT_TIME = '10:00'
$env:LIVE_EXPECT_METHOD = 'ocr'
npm run test -- tests/live.test.ts --reporter=verbose --disableConsoleIntercept
Remove-Item Env:LIVE_JOB_URL,Env:LIVE_EXPECT_COMPANY,Env:LIVE_EXPECT_POSITION,Env:LIVE_EXPECT_DATE,Env:LIVE_EXPECT_TIME,Env:LIVE_EXPECT_METHOD

# npm run dev 또는 빌드 후 npm run start를 별도 터미널에서 실행한 상태에서
$env:LIVE_IBK_OCR_E2E = '1'
npm run test:e2e
Remove-Item Env:LIVE_IBK_OCR_E2E
```

고정 날짜·이미지의 회귀 예시는 테스트에만 포함됩니다. 앱은 전달받은 실제 페이지와 이미지에서 값을 읽으며 공고 ID·직무·마감일을 하드코딩하지 않습니다. 흐린 이미지나 복잡한 배치의 인식 정확도는 보장할 수 없으므로 원본 확인 단계가 필요합니다.
빌드 시 OCR 작업자를 원본 CommonJS 파일로 실행하도록 유지합니다. 이는 Turbopack이 중첩된 Tesseract 작업자의 파일 경로를 번들 모듈 번호로 바꾸는 문제를 방지하며, 실제 프로덕션 E2E로 검증했습니다.

## 화면 디자인

- 화이트 배경과 쿨톤 블루·퍼플 그라데이션 포인트를 사용합니다.
- 캘린더를 중심으로 공고 요약과 목록을 배치하고, 슬로건·팁 카드·장식 푸터는 제거했습니다.
- 버튼, 카드, 입력창, 상세/등록 창은 공통 색상·간격·모서리 규칙을 사용합니다.
- Pretendard Variable을 `src/app/fonts/PretendardVariable.woff2`에 포함하고 `next/font/local`로 로드합니다. 실행 중 폰트 CDN에 접속하지 않습니다.
- 글꼴의 SIL Open Font License는 `src/app/fonts/OFL.txt`에 보관합니다. [공식 Pretendard 저장소](https://github.com/orioncactus/pretendard).
- 디자인 변경 후 프로덕션 빌드와 기본 브라우저 테스트 9개를 통과했습니다. 실제 외부 URL 테스트 3개는 opt-in이므로 기본 실행에서는 skip합니다.
- 320/360/390/768/1024/1440px에서 메뉴별 레이아웃을 확인했고, 모바일 입력 창의 가로 넘침과 실제 Pretendard 로딩을 확인했습니다.
- 검증 시 생성한 미리보기는 `test-results/design-desktop.png`, `test-results/design-mobile.png`, `test-results/design-form-mobile.png`입니다. 미리보기의 공고는 독립된 테스트 브라우저에만 넣었으며 앱은 계속 빈 데이터로 시작합니다.

## 기아 동적 공고 지원

기아의 초기 HTML에는 공고 내용이 없으므로, 공식 공개 페이지와 같은 순서로 공개 여부를 확인한 다음 상세 데이터를 읽습니다. `career.kia.com`의 지원 페이지와 `recuYy / recuType / recuCls`를 검증하고, 응답 공고 식별자도 일치해야 합니다. 비공개·비밀번호·로그인 공고나 공개 여부가 불명확한 응답은 중단하고 수동 입력을 안내합니다.

마감은 `applyEndDt / applyEndTm`에서 읽습니다. 게시 종료인 `appDispEdDt / appDispEdTm`으로 대체하지 않고, 시간이 없으면 null로 둡니다. 기아가 접수기간을 비공개로 표시하면 날짜도 비워 둡니다. 일반 유의사항의 ‘상시 채용’ 문구로 접수 종료일을 지우지 않습니다.

이 공개 API는 비로그인 상태에도 서비스 식별 값과 문자 그대로의 `null` 헤더 표기를 요구하며, 누락하면 HTTP 400을 반환합니다. 확인된 고정 값만 기아 HTTPS 도메인에 사용합니다. 사용자 쿠키·계정 토큰은 받거나 전달하지 않고, 비밀번호 확인 API도 호출하지 않습니다. 다른 도메인으로 리디렉션되면 기아 전용 헤더를 전달하지 않습니다. 모든 요청은 기존 SSRF·DNS 고정·응답 크기 제한과 총 12초 제한을 공유합니다.

실제 URL의 추출 및 프로덕션 브라우저 등록을 검증했습니다. 전체 자동 테스트 218개와, 실제 기아 공고를 포함한 브라우저 테스트 10개를 통과했습니다. 다른 실제 URL 브라우저 테스트 2개는 선택 실행입니다.

```powershell
$env:LIVE_JOB_URL = 'https://career.kia.com/apply/applyView.kc?recuYy=2026&recuType=N3&recuCls=21'
$env:LIVE_EXPECT_COMPANY = '기아'
$env:LIVE_EXPECT_POSITION = '국내사업'
$env:LIVE_EXPECT_DATE = '2026-11-04'
$env:LIVE_EXPECT_TIME = '11:00'
$env:LIVE_EXPECT_METHOD = 'site-api'
npm run test -- tests/live.test.ts --reporter=verbose --disableConsoleIntercept
Remove-Item Env:LIVE_JOB_URL,Env:LIVE_EXPECT_COMPANY,Env:LIVE_EXPECT_POSITION,Env:LIVE_EXPECT_DATE,Env:LIVE_EXPECT_TIME,Env:LIVE_EXPECT_METHOD

# 별도 터미널에서 실행: npm run start -- --port 3001
$env:PLAYWRIGHT_BASE_URL = 'http://127.0.0.1:3001'
$env:LIVE_KIA_E2E = '1'
npm run test:e2e
Remove-Item Env:PLAYWRIGHT_BASE_URL,Env:LIVE_KIA_E2E
```

`PLAYWRIGHT_BASE_URL`을 생략하면 기존처럼 3000 포트를 사용합니다. 별도 포트 검증은 사용 중인 개발 서버에 영향을 주지 않습니다. 실제 공고 날짜가 변경되면 live 테스트의 기대값도 원본과 비교해 갱신하세요.

## 지원 조합 비교

1. 캘린더 일정이나 공고 목록의 체크박스로 공고를 선택합니다. 선택은 화면 간 공유되며 마감일이 달라도 비교할 수 있습니다.
2. **선택한 공고 비교하기** 또는 메뉴의 **지원 조합 비교**로 이동합니다. 선택 상태는 현재 세션에서 유지됩니다.
3. **직접 선택**에서 대상을 고르거나, **자동 비교**에서 D-3/7/14 필터 또는 가까운 마감 그룹을 선택합니다. D-day 필터는 오늘부터 해당 일수까지 포함합니다. 그룹은 필터와 별개로 전체 예정 공고에 적용하며, 시작일~종료일의 차이가 1/3/7일 이내가 되도록 묶습니다. 같은 날짜는 분리하지 않습니다. 공고 2개 이상인 그룹만 추천합니다.
4. 준비 시간과 우선순위 점수, 하루 가용 시간과 오늘 남은 시간을 입력합니다. 공고별 값은 공고 수정 화면에서도 입력할 수 있습니다. 시간은 1분 단위, 점수는 0 이상의 정수입니다. 기존 저장 공고는 재등록할 필요가 없습니다.
5. **비교하기**를 눌러야 공고별 입력을 저장하고 B&B를 실행합니다. 자동 선택·입력 변경으로는 계산하지 않습니다. 마감 미확정·상시채용 공고는 먼저 마감일을 확인해야 합니다.
6. 비교 대상 전체, 추천 조합과 총점·총 준비 시간, 제외 사유, 각 마감까지의 누적 가용 시간과 필요 시간을 확인합니다. 결과는 전체 저장 공고가 아닌 **비교 대상 내 최적해**입니다. 공고·선택·입력을 변경하면 이전 결과에 재계산 안내를 표시합니다.

실제 B&B 계산은 `python/optimizer.py`의 `optimize_jobs()`에 있습니다. UI는 `src/components/optimization/`, 날짜 필터·그룹 제안은 `src/lib/optimization/groups.ts`, API는 `src/app/api/optimize/route.ts`, 프로세스 연결은 `src/lib/optimization/python-runner.ts`로 분리했습니다. 사용자가 비교하기를 누르면 브라우저가 선택한 공고와 가용 시간을 `POST /api/optimize`로 보내고, Next.js가 별도 Python 프로세스에 JSON을 전달해 결과를 받습니다. 기존 TypeScript 계산기는 `tests/reference/legacy-typescript-optimizer.ts`에 회귀 검증용으로만 남겨 두었고 실제 앱 계산에 사용하지 않습니다.

Python 계산기는 지원/제외로 분기하고, 최종 마감의 가용 시간 제약으로 완화한 분수 배낭 상한으로 가지치기합니다. 각 포함 분기에서 마감일 순 누적 제약을 모두 검사하며, 점수·밀도 정렬은 탐색 순서와 상한 계산에만 사용합니다. 점수 합계가 같은 경우 총 준비 시간이 짧은 조합, 이어 공고 ID 순으로 결정합니다. 탐색 노드 1,000,000개 또는 프로세스 실행 20초를 넘으면 부분 결과를 최적해로 반환하지 않고 오류를 표시합니다. 브라우저 요청은 최대 25초 후 취소됩니다. 한 번에 2~200개를 비교하며, Node 프로세스당 동시 Python 계산은 최대 2개입니다. 입력과 출력은 각각 512KiB로 제한하고 취소·시간 초과 시 Python 프로세스를 종료합니다.

시간 기준은 Asia/Seoul입니다. 준비 작업을 여러 날에 나누어 할 수 있고 하루 가용 시간을 마감 전 원하는 시각에 사용할 수 있는 모델입니다. 오늘은 현재부터 실제로 남은 시간과 사용자 입력 중 작은 값을, 이후 각 날은 하루 한도를 사용하되 마감 당일에는 마감 시각까지 가능한 시간을 상한으로 둡니다. 특정 근무·수면 시간대는 모델링하지 않습니다. **마감 시간 null인 공고는 당일 가용 시간을 제외하고 전날까지 준비**하는 보수적 정책이며, 저장된 마감 시간을 추측하거나 변경하지 않습니다. 계산 결과는 표시된 계산 시각 기준입니다.

`python/test_optimizer.py`는 Python 계산을 독립 전수 탐색 결과와 대조합니다. `tests/optimization.test.ts`는 실제 Python 프로세스의 결과를 기존 TypeScript 참조 및 별도 전수 탐색 최적해와 비교합니다. `tests/python-runner.test.ts`는 프로세스 수명·취소·시간/용량 제한·미설치·잘못된 응답을, `tests/optimization-api.test.ts`는 API 입력·Origin·오류 처리를 검증합니다. 기존 그룹·저장소 테스트도 유지하며, 브라우저 테스트는 비교 버튼 전 호출 없음·실제 Python API 응답·오류 후 재시도·모바일 흐름을 확인합니다.
### Python 실행 환경

기본적으로 Windows에서는 `python` 다음 `py -3`, 다른 운영체제에서는 `python3` 다음 `python`을 찾습니다. 별도의 가상환경이나 특정 실행 파일을 사용한다면 Next.js 서버를 시작하기 전에 `PYTHON_EXECUTABLE`을 설정하세요. 실행 파일 경로 전체를 값으로 넣으며 명령 인자는 넣지 않습니다.

```powershell
$env:PYTHON_EXECUTABLE = 'C:\Python313\python.exe'
npm run dev
```

이 설정은 선택 사항입니다. Python이 PATH에서 정상 실행되면 `npm run dev`만 사용하면 됩니다. Python이 없으면 비교 화면에 설치 안내가 표시되며 입력값은 유지됩니다. URL 분석·캘린더 저장은 계속 사용할 수 있습니다. 배포 환경에서도 Python 실행 파일과 `python/optimizer.py`가 필요합니다. Next.js의 `/api/optimize` 출력 추적에는 해당 스크립트를 포함했습니다.

```powershell
npm run test:python
npm run test -- tests/optimization.test.ts tests/optimization-api.test.ts tests/python-runner.test.ts
```
## Supabase 로그인·계정별 저장

`.env.local`에 프로젝트 Connect 화면의 URL과 Publishable key를 입력합니다. 이 파일은 Git에서 제외됩니다.

```dotenv
NEXT_PUBLIC_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_YOUR_KEY
```

Supabase Authentication에서 이메일 로그인을 켜고 Site URL을 `http://127.0.0.1:3000`, Redirect URLs에 `http://127.0.0.1:3000/auth/callback`을 등록합니다. 배포할 때 배포 주소와 그 주소의 `/auth/callback`도 등록합니다. 개발 서버가 이미 실행 중이면 환경변수 적용을 위해 다시 시작합니다.

로그인 전에는 기존 localStorage를 사용합니다. 로그인하면 해당 계정의 `public.jobs`를 사용하고, 로그아웃하면 이 브라우저의 공고로 돌아갑니다. 상단 **기존 공고 가져오기**를 누를 때만 브라우저 공고를 계정에 추가합니다. 정규화된 URL이 같은 공고는 건너뛰고 기존 계정 공고와 브라우저 원본을 보존합니다. 일부 저장 후 연결이 끊기면 재시도할 수 있습니다.

새 Supabase 프로젝트는 **[초기 테이블·RLS SQL](supabase/migrations/202612020000_jobs.sql)**을 먼저 실행한 뒤 **[준비 시간·점수 일괄 저장 SQL](supabase/migrations/202612020001_job_preparation_rpc.sql)**을 실행합니다. 이미 `jobs` 테이블과 소유자 RLS 정책을 생성한 현재 프로젝트는 일괄 저장 SQL(`001`)만 실행하면 됩니다. 이 함수는 로그인한 사용자 권한과 RLS를 그대로 사용하며, 비교 대상 전체의 수정 시각을 검증하고 원자적으로 저장합니다. 아직 실행하지 않았으면 공고 CRUD는 가능하지만 클라우드 공고 비교 시 추가 SQL 안내가 표시됩니다.

이메일 확인이 켜져 있으면 회원가입 후 확인 링크를 누릅니다. 기본 PKCE 방식은 가입을 시작한 브라우저에서 링크를 여는 것이 좋습니다. 다른 브라우저에서도 확인하려면 Supabase 확인메일 템플릿의 링크를 `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email`로 설정할 수 있습니다. 기본 메일 발송 서비스의 수신자·횟수 제한에 걸리면 실제 서비스 운영 전에 SMTP를 설정합니다.

연결 정보만 읽기 전용으로 확인하려면 다음 명령을 사용합니다. 키나 사용자 데이터는 출력하지 않으며, 회원가입·메일 발송·공고 쓰기는 하지 않습니다.

```powershell
node scripts/check-supabase.mjs
```

실제 계정으로 로그인한 후 공고 등록·수정·삭제, 새로고침, 로그아웃, 다른 계정의 공고 비노출을 확인합니다. 자동 브라우저 인증 테스트는 더미 Supabase URL·키와 모의 응답을 사용하여 실제 프로젝트에 쓰지 않습니다.

주요 구현: `src/lib/supabase/`(클라이언트·세션), `src/proxy.ts`(쿠키 갱신), `src/lib/storage/supabase-job-repository.ts`(사용자별 CRUD), `src/lib/storage/use-job-storage.ts`(계정 전환·가져오기), `src/components/auth-dialog.tsx`(로그인·회원가입).
