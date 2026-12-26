export type ExperienceItem = {
  kind: "experience" | "project";
  title: string;
  organization: string;
  period: string;
  role: string;
  description: string;
  outcome: string;
};

export type CareerProfile = {
  education: string | null;
  major: string | null;
  graduation_status: "graduated" | "expected" | "enrolled" | "other" | null;
  expected_graduation: string | null;
  expected_graduation_date: string | null;
  experience: string[];
  skills: string[];
  preferred_roles: string[];
  preferred_career_levels: string[];
  preferred_employment_types: string[];
  preferred_regions: string[];
  preferred_work_conditions: string[];
  career_goals: string[];
  application_constraints: string[];
};

export const emptyProfile: CareerProfile = {
  education: null,
  major: null,
  graduation_status: null,
  expected_graduation: null,
  expected_graduation_date: null,
  experience: [],
  skills: [],
  preferred_roles: [],
  preferred_career_levels: [],
  preferred_employment_types: [],
  preferred_regions: [],
  preferred_work_conditions: [],
  career_goals: [],
  application_constraints: [],
};

const listFields: (keyof CareerProfile)[] = [
  "experience", "skills", "preferred_roles", "preferred_career_levels", "preferred_employment_types",
  "preferred_regions", "preferred_work_conditions", "career_goals", "application_constraints",
];

export function normalizeProfile(value: unknown): CareerProfile {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const profile: CareerProfile = { ...emptyProfile };
  for (const field of ["education", "major", "expected_graduation", "expected_graduation_date"] as const) {
    const candidate = input[field];
    profile[field] = typeof candidate === "string" && candidate.trim() ? candidate : null;
  }
  const graduationStatus = input.graduation_status;
  profile.graduation_status = graduationStatus === "graduated" || graduationStatus === "expected"
    || graduationStatus === "enrolled" || graduationStatus === "other" ? graduationStatus : null;
  for (const field of listFields) {
    const candidate = input[field];
    const values = Array.isArray(candidate)
      ? candidate.filter((item): item is string => typeof item === "string")
      : typeof candidate === "string" && candidate.trim() ? [candidate] : [];
    (profile as Record<string, unknown>)[field] = values;
  }
  return profile;
}

export function emptyExperience(kind: ExperienceItem["kind"] = "experience"): ExperienceItem {
  return { kind, title: "", organization: "", period: "", role: "", description: "", outcome: "" };
}

const labels = {
  organization: "기관",
  period: "기간",
  role: "주요 역할",
  description: "수행 업무",
  outcome: "주요 성과",
} as const;
type ExperienceDetailKey = keyof typeof labels;
const detailByLabel = Object.fromEntries(Object.entries(labels).map(([key, label]) => [label, key])) as Record<string, ExperienceDetailKey>;

export function serializeExperience(item: ExperienceItem): string {
  const marker = item.kind === "project" ? "프로젝트" : "경력";
  return [
    `[${marker}] ${item.title.trim()}`,
    `${labels.organization}: ${item.organization.trim()}`,
    `${labels.period}: ${item.period.trim()}`,
    `${labels.role}: ${item.role.trim()}`,
    `${labels.description}: ${item.description.trim()}`,
    `${labels.outcome}: ${item.outcome.trim()}`,
  ].join("\n");
}

export function parseExperience(value: string[]): ExperienceItem[] {
  return value.map(raw => {
    const lines = raw.split(/\r?\n/);
    const heading = lines.shift() ?? "";
    const match = heading.match(/^\[(경력|프로젝트)\]\s*(.*)$/);
    if (!match) return { ...emptyExperience(), description: raw };
    const item = emptyExperience(match[1] === "프로젝트" ? "project" : "experience");
    item.title = match[2] ?? "";
    let active: ExperienceDetailKey | null = null;
    for (const line of lines) {
      const prefix = /^(기관|기간|주요 역할|수행 업무|주요 성과):\s?(.*)$/.exec(line);
      if (prefix) {
        active = detailByLabel[prefix[1]] ?? null;
        if (active) item[active] = prefix[2] ?? "";
      } else if (active) {
        item[active] += `${item[active] ? "\n" : ""}${line}`;
      } else if (line.trim()) {
        item.description += `${item.description ? "\n" : ""}${line}`;
      }
    }
    return item;
  });
}

export function splitNarrative(value: string): string[] {
  return value.split(/\n\s*\n/).map(item => item.trim()).filter(Boolean);
}

export function joinNarrative(value: string[]): string {
  return value.join("\n\n");
}

export function validateProfile(profile: CareerProfile): string | null {
  for (const field of listFields) {
    const values = profile[field] as string[];
    if (values.length > 20) return "각 항목은 최대 20개까지 저장할 수 있습니다.";
    if (values.some(item => !item.trim() || item.length > 500)) return "각 항목은 비워 둘 수 없고 500자 이내로 작성해 주세요.";
  }
  if (parseExperience(profile.experience).some(item => !item.title.trim() && !item.description.trim())) {
    return "각 경력 또는 프로젝트에 항목명이나 수행 업무를 입력해 주세요.";
  }
  for (const field of ["education", "major"] as const) {
    if (profile[field] && profile[field]!.length > 240) return "학력과 전공은 각각 240자 이내로 입력해 주세요.";
  }
  return null;
}

export function exampleCareerProfile(): CareerProfile {
  const experiences: ExperienceItem[] = [
    {
      kind: "experience", title: "학부 연구 경험", organization: "연구 프로젝트", period: "2025.08 – 2026.12",
      role: "실험 설계 및 평가 자동화", description: "모델 실패 사례를 분류하고 재현 가능한 평가 흐름을 정리했습니다.",
      outcome: "반복 평가에 사용할 기준과 기록 형식을 만들었습니다.",
    },
    {
      kind: "project", title: "개인 커리어 지원 도구", organization: "개인 프로젝트", period: "2026.12",
      role: "API와 화면 기능 구현", description: "공고 근거와 프로필을 함께 살펴보는 웹 기능을 구성했습니다.",
      outcome: "출처 확인, 결과 검토, 저장 흐름을 연결했습니다.",
    },
  ];
  return {
    ...emptyProfile,
    education: "학사",
    major: "정보기술",
    graduation_status: "expected",
    expected_graduation: "2027-02",
    experience: experiences.map(serializeExperience),
    skills: ["Python", "TypeScript", "React", "FastAPI"],
    preferred_roles: ["AI Engineer", "Backend"],
    preferred_career_levels: ["신입"],
    preferred_employment_types: ["정규직", "채용연계형 인턴"],
    preferred_regions: ["서울", "경기"],
    preferred_work_conditions: [],
    career_goals: ["AI와 백엔드 기술을 연결해 실제 사용자의 문제를 해결하는 제품을 만들고 싶습니다."],
    application_constraints: [],
  };
}
