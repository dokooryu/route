import { describe, expect, it } from "vitest";
import {
  emptyExperience,
  normalizeProfile,
  parseExperience,
  serializeExperience,
  splitNarrative,
  validateProfile,
} from "../src/lib/profile";

describe("career profile schema adapters", () => {
  it("loads legacy profile values without changing the API field types", () => {
    const profile = normalizeProfile({
      education: "학사", graduation_status: "expected", skills: ["Python"],
      experience: ["프로필에 저장된 기존 경험"], preferred_roles: "Backend",
    });

    expect(profile.education).toBe("학사");
    expect(profile.skills).toEqual(["Python"]);
    expect(profile.preferred_roles).toEqual(["Backend"]);
    expect(parseExperience(profile.experience)[0]?.description).toBe("프로필에 저장된 기존 경험");
  });

  it("round trips multiple experience and project cards through experience strings", () => {
    const work = { ...emptyExperience(), title: "Backend Engineer", organization: "Example", period: "2024–2025",
      role: "API 설계", description: "REST API 구현\n테스트 흐름 정리", outcome: "릴리스 전 확인 절차 개선" };
    const project = { ...emptyExperience("project"), title: "Career Helper", description: "사용자 기능 구성" };
    const restored = parseExperience([serializeExperience(work), serializeExperience(project)]);

    expect(restored).toEqual([work, project]);
  });

  it("splits multi-paragraph notes and enforces limits in the existing profile schema", () => {
    expect(splitNarrative("첫 목표\n설명\n\n두 번째 목표")).toEqual(["첫 목표\n설명", "두 번째 목표"]);
    const profile = normalizeProfile({ skills: Array.from({ length: 21 }, (_, index) => `skill-${index}`) });
    expect(validateProfile(profile)).toContain("최대 20개");
  });
});
