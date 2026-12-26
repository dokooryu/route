# Vercel 배포

> **임시 보관 중:** 배포 구성 파일은 `infra/deployment-hold/`로 옮겼습니다. 루트의 Docker/Vercel 진입점이 없어 현재 배포는 일시 중단 상태입니다. 재개할 때 `Dockerfile.vercel`, `.dockerignore`, `.vercelignore`를 루트 배치 기준으로 다시 정리해야 합니다.

공개 주소: [ROUTE](https://route-rsj0402-6579.vercel.app). 현재 CLI로 배포하며 Git 자동 배포는 연결하지 않았습니다.

Next.js·Python·OCR을 함께 실행하기 위해 **Container Runtime**을 사용합니다. `Dockerfile.vercel`이 Container 프리셋을 선택하며 별도 Python 서버는 필요하지 않습니다.

## 프로젝트 설정

1. Vercel에서 개인 **Hobby** 요금제로 GitHub 저장소를 가져옵니다. Root Directory는 프로젝트 루트, Framework Preset은 **Container**인지 확인합니다.
2. 아래 표에 따라 환경변수를 등록합니다. Supabase 변수와 `PORT`는 Production과 Preview 모두에 설정합니다.

| 변수 | 값 |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | `.env.local`에 입력한 프로젝트 URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | `.env.local`에 입력한 공개 키 |
| `PORT` | `3000` |
| `APP_ORIGIN` | Production에만 고정 도메인의 `https://…` 주소 설정, 경로 없이 입력 |

`APP_ORIGIN`은 Production에만 설정합니다. Preview에서는 비워 두면 요청 호스트와 일치하는 Vercel 배포 주소를 자동으로 사용합니다. 로컬에서도 비워 둡니다. 프로덕션 도메인이 정해지면 값을 설정하고 재배포합니다. Supabase 설정은 컨테이너 실행 시 읽으므로 Docker 빌드 인수는 필요하지 않습니다. `service_role`, Secret key, DB 비밀번호는 사용하지 않습니다.

CLI로 진행할 경우:

```powershell
npx vercel@68.2.0 login
npx vercel@68.2.0 link
npx vercel@68.2.0 deploy
```

프로젝트의 첫 CLI 배포는 Production으로 자동 배정됩니다. 이후 Preview에서 기능을 확인한 뒤 `npx vercel@68.2.0 deploy --prod`로 게시합니다. Git 연결 배포는 설정 파일과 변경 사항을 저장소에 반영해야 합니다. `.env.local`, `.vercel/`, 로컬 의존성·빌드 파일은 업로드에서 제외합니다.

## Supabase 인증 주소

Supabase → Authentication → URL Configuration에서 설정합니다.

- **Site URL**: 프로덕션 사이트의 `https://…` 주소
- **Redirect URLs**: `https://…/auth/callback`
- Preview에서 이메일 인증을 시험하려면 해당 Preview의 `/auth/callback`도 추가

로컬 개발을 계속한다면 기존 `http://127.0.0.1:3000/auth/callback`도 유지합니다.

## 배포 후 확인

- 로그인과 저장된 공고 조회, 수정·삭제
- 실제 URL 분석과 이미지 공고 OCR
- 공고 선택 후 Python 지원 조합 비교
- 모바일 캘린더와 이메일 확인 후 복귀

컨테이너는 Linux에서 의존성과 OCR 모델을 다시 설치합니다. Docker가 설치된 환경에서는 `docker build -f Dockerfile.vercel -t route .`로 이미지 빌드를 확인할 수 있습니다.

Hobby는 무료 사용량 범위에서 운영합니다. OCR은 CPU 사용량에 영향을 주므로 Vercel Usage에서 확인합니다. Container Runtime은 베타입니다.

공식 문서: [Container Runtime](https://vercel.com/docs/functions/runtimes/container), [Hobby 요금제](https://vercel.com/docs/plans/hobby), [무료 사용량](https://vercel.com/pricing).
