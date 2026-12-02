# ROUTE

채용 공고 URL에서 기업명·직무·마감을 추출하고, 캘린더와 지원 조합 비교로 지원 일정을 관리하는 웹앱입니다.

[서비스 바로가기](https://route-rsj0402-6579.vercel.app)

## 주요 기능

- 공고 URL 분석과 이미지 OCR, 추출 결과 확인·수정
- 월간 캘린더, 공고 검색·수정·삭제·중복 방지
- Supabase 회원가입·이메일 인증과 계정별 공고 저장
- 선택한 공고의 준비 시간·우선순위·가용 시간을 반영한 Python Branch & Bound 비교

날짜는 Asia/Seoul 기준입니다. 불명확한 마감은 미확정으로 남기며, 마감 시간 미기재 시 `null`로 저장합니다. 분석 실패 시 수동 입력을 지원합니다.

## 기술 스택

Next.js App Router · TypeScript · Tailwind CSS · Cheerio · Tesseract.js · Sharp · Python · Supabase

## 로컬 실행

Node.js **22.12 이상**, Python **3.11 이상**, npm이 필요합니다.

```powershell
npm ci
npm run dev
```

접속 주소: **http://127.0.0.1:3000**

OCR 언어 데이터는 설치·실행 시 자동 준비됩니다. Python은 표준 라이브러리만 사용하며, 별도 Python 서버나 pip 설치는 필요하지 않습니다. 실행 파일을 직접 지정하려면 `PYTHON_EXECUTABLE`을 설정합니다.

## Supabase 설정

계정 저장을 사용하려면 [.env.example](.env.example)을 `.env.local`로 복사하고, 프로젝트 Connect 화면의 값을 입력합니다.

```dotenv
NEXT_PUBLIC_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_YOUR_KEY
```

Supabase SQL Editor에서 다음 파일을 순서대로 한 번 실행합니다.

1. [공고 테이블·RLS 생성](supabase/migrations/202612020000_jobs.sql)
2. [준비 시간·점수 일괄 저장 함수](supabase/migrations/202612020001_job_preparation_rpc.sql)

공고 테이블을 이미 생성했다면 두 번째 SQL만 실행합니다.

Authentication에서 이메일 로그인을 활성화하고 URL Configuration을 설정합니다.

```text
Site URL: http://127.0.0.1:3000
Redirect URLs: http://127.0.0.1:3000/auth/callback
```

이메일 확인이 켜져 있으면 회원가입 후 확인 링크를 누릅니다. 메일 발송 제한에 걸리면 Supabase의 SMTP 설정을 확인합니다.

로그인 전에는 브라우저에, 로그인 후에는 계정에 저장합니다. **기존 공고 가져오기**로 브라우저 공고를 계정에 추가하며, 중복은 건너뛰고 원본은 유지합니다.

환경변수를 변경하면 서버를 다시 시작합니다. `.env.local`은 Git에서 제외됩니다. Vercel 배포 설정은 [배포 안내](docs/deployment.md)를 참고합니다.

## 검증

```powershell
npm run typecheck
npm run test
npm run test:python
npm run build
```

브라우저 테스트는 별도 터미널에서 개발 서버를 실행한 상태로 `npm run test:e2e`를 사용합니다. Supabase 연결 설정이 필요하며, 인증 요청은 모의 응답으로 검증합니다. Windows는 설치된 Edge를 사용하고, 다른 환경은 `npx playwright install chromium`으로 브라우저를 준비합니다. 실제 외부 공고 테스트는 선택 실행입니다.

Supabase 읽기 전용 연결 점검: `node scripts/check-supabase.mjs`

프로덕션 로컬 실행: `npm run build` 후 `npm run start`

## 주요 코드

- [공고 추출](src/lib/extraction/): JSON-LD·HTML·공개 데이터·OCR 분석
- [B&B 계산](python/optimizer.py): 지원 조합 최적화
- [저장소](src/lib/storage/): 브라우저·Supabase 저장과 기존 공고 가져오기
- [인증](src/lib/supabase/): Supabase 클라이언트와 세션 설정
- [DB 설정](supabase/migrations/): 테이블·접근 권한·일괄 저장 함수
- [테스트](tests/): 추출·저장·보안·최적화·브라우저 검증
