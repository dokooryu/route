import nextEnv from "@next/env";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
const frontendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/frontend");
nextEnv.loadEnvConfig(frontendDirectory, true, { info() {}, error() {} });
const projectUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
if (!projectUrl || !key) {
  console.error("Supabase URL 또는 Publishable key가 비어 있습니다.");
  process.exitCode = 1;
} else {
  try {
    const headers = { apikey: key };
    const settings = await fetch(new URL("/auth/v1/settings", projectUrl), { headers, signal: AbortSignal.timeout(12_000) });
    const settingsBody = await settings.json().catch(() => ({}));
    const jobs = await fetch(new URL("/rest/v1/jobs?select=id&limit=1", projectUrl), { headers, signal: AbortSignal.timeout(12_000) });
    const jobsBody = await jobs.json().catch(() => null);
    console.log(JSON.stringify({ authSettingsStatus: settings.status, emailAuthEnabled: settingsBody.external?.email === true,
      anonymousJobsStatus: jobs.status, anonymousJobsDenied: jobs.status === 401 || jobs.status === 403,
      tableMissing: ["PGRST205", "42P01"].includes(jobsBody?.code),
      note: "읽기 전용 확인입니다. 사용자 생성, 메일 발송, 데이터 변경은 하지 않습니다. 로그인 후 CRUD와 계정 분리 검증은 별도로 필요합니다."
    }, null, 2));
    if (!settings.ok || ["PGRST205", "42P01"].includes(jobsBody?.code)) process.exitCode = 1;
  } catch {
    console.error("Supabase 연결 확인에 실패했습니다. 네트워크와 .env.local 설정을 확인해 주세요.");
    process.exitCode = 1;
  }
}
