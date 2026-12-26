# 기존 ROUTE 구조

`dokooryu/route`의 `f0a02be`를 기준으로 소스와 개발 지침을 확인했다. 루트 `AGENTS.md`는 Next.js 코드를 작성할 때 설치된 버전의 로컬 문서를 읽도록 안내한다. Agent는 별도 Python 서비스로 추가한다.

| 영역 | 현재 구현 |
| --- | --- |
| 웹 | `apps/frontend/src/app`의 Next.js 16.4.6 App Router, React 19.3.1, TypeScript, Tailwind CSS. `/`에서 `apps/frontend/src/components/dashboard.tsx`를 제공하며 캘린더와 공고 편집, 지원 조합 비교를 처리한다. |
| API | `POST /api/analyze`는 URL을 받아 `AnalysisResult`를 반환한다. `POST /api/optimize`는 후보 공고와 시간이 포함된 입력을 검증해 optimizer를 실행한다. 두 API는 Node.js Route Handler이며 요청 출처와 본문 크기를 검사한다. |
| URL 분석 | `apps/frontend/src/lib/extraction/analyze.ts`가 안전한 공개 URL 조회, Cheerio의 JSON-LD·HTML·메타데이터 추출, 카카오뱅크·기아 공개 데이터 조회를 조합한다. 이미지가 필요한 경우 Sharp와 Tesseract.js를 사용하고, 결과에 필드별 출처·경고·선택적 OCR 근거를 표시한다. |
| 인증 | `apps/frontend/src/lib/supabase`의 브라우저·서버 클라이언트가 Supabase Auth를 사용한다. `/auth/callback`은 세션 코드를 교환하고 `/auth/confirm`은 이메일 OTP를 검증한다. `apps/frontend/src/proxy.ts`는 홈 요청의 인증 쿠키를 갱신한다. |
| 저장 | 비로그인 상태에서는 `LocalJobRepository`로 localStorage를 사용하고, 계정 상태에서는 `SupabaseJobRepository`를 사용한다. `public.jobs`는 인증 사용자 UUID와 정규화된 URL 키로 중복을 제한하며 RLS가 JWT 소유자만 접근하게 한다. 후속 마이그레이션의 `route_save_job_preparation` RPC는 준비 시간·우선순위를 일괄 저장한다. |
| 데이터 모델 | `apps/frontend/src/lib/model.ts`의 `JobDraft`는 기업·직무·출처 URL·마감 날짜/시간/상태 및 선택적 준비 시간과 점수를 갖는다. `Job`은 ID와 생성·수정 시각을 추가한다. 마감 기준은 Asia/Seoul이며 시간 미기재 시 `null`을 허용한다. |
| Python | `services/optimizer/optimizer.py`는 Python 3.11+ 표준 라이브러리 기반 Branch & Bound CLI다. Node.js의 `python-runner.ts`가 자식 프로세스를 띄워 JSON을 교환한다. `services/optimizer/test_optimizer.py`에 단위 테스트가 있다. |
| 설정·검증 | `apps/frontend/.env.example`은 `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `APP_ORIGIN`을 안내하고 `apps/frontend/.env.local`로 복사한다. optimizer의 `PYTHON_EXECUTABLE`은 선택값이다. Node.js 22.12+에서 루트에서 `npm ci`, `npm run dev`, `npm run typecheck`, `npm run test`, `npm run test:python`, `npm run build`를 사용한다. Playwright는 실행 중인 개발 서버에서 `npm run test:e2e`로 검증한다. |

## 연결 후보와 빈 데이터

- URL 분석 결과의 `draft`, `sources`, `warnings`, OCR 근거를 수집 이벤트의 초기 입력으로 재사용할 수 있다. 공식 JD의 독립 보존과 출처별 버전·수집 시각은 별도 계약이 필요하다.
- 사용자 승인 후 `JobDraft`로 변환해 기존 저장 흐름에 전달하면 캘린더와 최적화 기능을 재사용할 수 있다. 동일 URL에 세부 직무가 여러 개인 경우 현재 URL 단위 중복 정책과 충돌한다. 승인 UI에서 묶음으로 저장할지 직무별 식별자를 도입할지 정해야 한다.
- 현재 공고 테이블은 필수·우대 자격, 직무별 근거, 공식 마감 시각과 플랫폼 마감의 차이, 사용자 경력·선호, 실제 검토·지원·승인 상태를 보존하지 않는다. 캘린더에 저장된 공고로 실제 지원 여부를 추정할 수 없다.
- 추후 연동에서는 Agent 이벤트의 사용자 ID를 인증된 Supabase 세션과 연결하고, RLS를 유지한 채 승인 시점에 쓰기 권한을 부여해야 한다. fixture ID와 기존 공고 UUID의 매핑도 필요하다.
- 서비스별 Python 환경과 포트를 사용한다. 웹은 기존 `127.0.0.1:3000`, Agent는 `127.0.0.1:8000`으로 실행한다. Agent 의존성 설치에 기존 optimizer 환경 변수를 사용할 필요가 없다.
- 배포 구성은 재정리를 위해 `infra/deployment-hold/`에 임시 보관 중이며, 루트 Docker/Vercel 진입점은 현재 비워 두었다. 복원 후 Agent 가상환경과 `.agent-state`가 빌드 컨텍스트에서 제외되는지 확인해야 한다. Agent는 별도 로컬 프로세스로 실행한다.
