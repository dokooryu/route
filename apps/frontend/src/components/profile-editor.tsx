"use client";

import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import { Check, Plus, Trash2 } from "lucide-react";
import {
  emptyExperience,
  exampleCareerProfile,
  joinNarrative,
  normalizeProfile,
  parseExperience,
  serializeExperience,
  splitNarrative,
  validateProfile,
  type CareerProfile,
  type ExperienceItem,
} from "@/lib/profile";

type Props = {
  reassessing: boolean;
  onProfileChange: (profile: Record<string, string | string[] | null>) => void;
  refresh: () => Promise<void>;
};

const sections = [
  ["education", "학력 정보"],
  ["skills", "보유 기술"],
  ["experience", "경력 및 경험"],
  ["preferences", "희망 직무 및 근무 조건"],
  ["goals", "커리어 목표 및 지원 제약"],
] as const;

function TagList({ label, values, onChange, placeholder }: {
  label: string; values: string[]; onChange: (values: string[]) => void; placeholder: string;
}) {
  const [draft, setDraft] = useState("");
  function add() {
    const value = draft.trim();
    if (!value || values.some(item => item.toLocaleLowerCase() === value.toLocaleLowerCase())) return;
    onChange([...values, value]);
    setDraft("");
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      add();
    }
  }
  return <div className="profile-tag-field">
    <span className="profile-field-label">{label}</span>
    <div className="profile-tag-list">
      {values.map((value, index) => <span className="profile-tag" key={`${index}-${value}`}>
        <input aria-label={`${label} ${index + 1}`} value={value} maxLength={500}
          onChange={event => onChange(values.map((item, itemIndex) => itemIndex === index ? event.target.value : item))}/>
        <button type="button" aria-label={`${label} ${value} 삭제`} onClick={() => onChange(values.filter((_, itemIndex) => itemIndex !== index))}>
          <Trash2 size={14}/>
        </button>
      </span>)}
      {!values.length && <span className="profile-tag-empty">아직 추가한 항목이 없습니다.</span>}
    </div>
    <div className="profile-tag-add">
      <input aria-label={`${label} 추가`} value={draft} maxLength={500} placeholder={placeholder}
        onChange={event => setDraft(event.target.value)} onKeyDown={onKeyDown}/>
      <button className="button secondary" type="button" onClick={add} disabled={!draft.trim()}><Plus size={15}/>추가</button>
    </div>
  </div>;
}

function ExperienceCard({ item, index, onChange, onDelete }: {
  item: ExperienceItem; index: number; onChange: (item: ExperienceItem) => void; onDelete: () => void;
}) {
  const field = (key: keyof ExperienceItem, value: string) => onChange({ ...item, [key]: value });
  return <article className="profile-experience-card" aria-label={`${item.kind === "project" ? "프로젝트" : "경력"} ${index + 1}`}>
    <div className="profile-experience-header">
      <span>{item.kind === "project" ? "프로젝트" : "경력 및 경험"} {index + 1}</span>
      <button type="button" className="profile-remove-button" onClick={onDelete} aria-label={`${item.title || `경험 ${index + 1}`} 삭제`}>
        <Trash2 size={15}/>삭제
      </button>
    </div>
    <div className="profile-experience-grid">
      <label>항목 유형<select value={item.kind} onChange={event => field("kind", event.target.value as ExperienceItem["kind"])}>
        <option value="experience">경력 및 경험</option><option value="project">프로젝트</option>
      </select></label>
      <label>항목명<input value={item.title} maxLength={100} placeholder="직무 또는 프로젝트명" onChange={event => field("title", event.target.value)}/></label>
      <label>기업·기관<input value={item.organization} maxLength={100} placeholder="선택 입력" onChange={event => field("organization", event.target.value)}/></label>
      <label>기간<input value={item.period} maxLength={80} placeholder="예: 2025.03 – 2025.12" onChange={event => field("period", event.target.value)}/></label>
      <label className="profile-experience-wide">주요 역할<input value={item.role} maxLength={100} placeholder="담당한 역할" onChange={event => field("role", event.target.value)}/></label>
      <label className="profile-experience-wide">수행 업무 및 주요 기여<textarea value={item.description} maxLength={260} rows={5}
        placeholder="맡은 업무와 해결한 문제를 구체적으로 작성해 주세요." onChange={event => field("description", event.target.value)}/></label>
      <label className="profile-experience-wide">결과 및 성과<textarea value={item.outcome} maxLength={140} rows={3}
        placeholder="확인 가능한 결과가 있다면 적어 주세요." onChange={event => field("outcome", event.target.value)}/></label>
    </div>
  </article>;
}

function Preview({ profile, experiences }: { profile: CareerProfile; experiences: ExperienceItem[] }) {
  return <details className="profile-preview">
    <summary>프로필 미리보기</summary>
    <div className="profile-preview-content">
      <h3>{profile.education || "학력 정보"}{profile.major ? ` · ${profile.major}` : ""}</h3>
      <p>{profile.graduation_status === "expected" ? "졸업 예정" : profile.graduation_status === "graduated" ? "졸업" : profile.graduation_status === "enrolled" ? "재학" : "졸업 상태 미입력"}
        {profile.expected_graduation ? ` · ${profile.expected_graduation.replace("-", "년 ")}월` : ""}</p>
      <p className="profile-preview-hint">현재 입력 내용이 미리보기에 반영됩니다. 저장 전 변경도 포함됩니다.</p>
      <PreviewGroup label="보유 기술" values={profile.skills}/>
      <PreviewGroup label="희망 직무" values={profile.preferred_roles}/>
      <PreviewGroup label="경력 및 프로젝트" values={experiences.map(item => item.title || item.description).filter(Boolean)}/>
      <PreviewGroup label="커리어 목표" values={profile.career_goals}/>
    </div>
  </details>;
}

function PreviewGroup({ label, values }: { label: string; values: string[] }) {
  return <div className="profile-preview-group"><strong>{label}</strong><span>{values.length ? values.join(" · ") : "입력된 내용이 없습니다."}</span></div>;
}

export function ProfileEditor({ reassessing, onProfileChange, refresh }: Props) {
  const [profile, setProfile] = useState<CareerProfile>();
  const [experiences, setExperiences] = useState<ExperienceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError("");
      try {
        const response = await fetch("/api/agent-demo?view=profile", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("저장된 프로필을 불러오지 못했습니다.");
        const loaded = normalizeProfile(await response.json());
        setProfile(loaded);
        setExperiences(parseExperience(loaded.experience));
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "저장된 프로필을 불러오지 못했습니다.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  const hasProfileContent = useMemo(() => !!profile && Object.values(profile).some(value => Array.isArray(value)
    ? value.length > 0 : value !== null), [profile]);

  function update<K extends keyof CareerProfile>(key: K, value: CareerProfile[K]) {
    setProfile(current => current ? { ...current, [key]: value } : current);
    setSaved(false);
    setQueuedCount(0);
    setError("");
  }
  function updateGraduationMonth(value: string) {
    setProfile(current => current ? {
      ...current,
      expected_graduation: value || null,
      expected_graduation_date: value && current.expected_graduation_date?.startsWith(value)
        ? current.expected_graduation_date : null,
    } : current);
    setSaved(false);
    setQueuedCount(0);
    setError("");
  }
  function updateGraduationDate(value: string) {
    setProfile(current => current ? {
      ...current,
      expected_graduation_date: value || null,
      expected_graduation: value ? value.slice(0, 7) : current.expected_graduation,
    } : current);
    setSaved(false);
    setQueuedCount(0);
    setError("");
  }
  function updateExperiences(next: ExperienceItem[]) {
    setExperiences(next);
    setProfile(current => current ? { ...current, experience: next.map(serializeExperience) } : current);
    setSaved(false);
    setQueuedCount(0);
    setError("");
  }
  function fillExample() {
    const example = exampleCareerProfile();
    setProfile(example);
    setExperiences(parseExperience(example.experience));
    setSaved(false);
    setQueuedCount(0);
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile) return;
    const invalid = validateProfile(profile);
    if (invalid) { setError(invalid); setSaved(false); return; }
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const response = await fetch("/api/agent-demo", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "profile", data: profile }),
      });
      const answer = await response.json().catch(() => ({})) as { detail?: string; queued?: number };
      if (!response.ok) throw new Error(answer.detail || "프로필을 저장하지 못했습니다.");
      setSaved(true);
      setQueuedCount(typeof answer.queued === "number" ? answer.queued : 0);
      onProfileChange(profile);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "프로필을 저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <div className="profile-loading" role="status">저장된 프로필을 불러오고 있습니다.</div>;
  if (!profile) return <div className="alert error" role="alert">{error || "프로필을 불러오지 못했습니다."}
    <button className="button secondary" type="button" onClick={() => window.location.reload()}>다시 불러오기</button>
  </div>;

  return <div className="career-profile-page">
    <div className="career-profile-heading">
      <div className="career-profile-heading-actions">
        <Preview profile={profile} experiences={experiences}/>
        <button className="button secondary" type="button" onClick={fillExample} disabled={saving}>샘플 프로필 불러오기</button>
      </div>
    </div>
    {!hasProfileContent && <p className="profile-empty-note">아직 저장된 프로필이 없습니다. 항목을 입력해 프로필을 시작해 보세요.</p>}

    <div className="career-profile-layout">
      <nav className="profile-section-nav" aria-label="프로필 섹션 이동">
        <strong>프로필 항목</strong>
        {sections.map(([id, label]) => <a key={id} href={`#profile-${id}`}>{label}</a>)}
      </nav>
      <form className="career-profile-form" onSubmit={save}>
        <section id="profile-education" className="profile-section" aria-labelledby="profile-education-title">
          <div className="profile-section-heading"><div><span>01</span><h3 id="profile-education-title">학력 정보</h3></div><p>최종 학력과 졸업 시점을 알려 주세요.</p></div>
          <div className="profile-field-grid">
            <label>최종 학력<input name="education" value={profile.education ?? ""} maxLength={240} placeholder="예: 대학교(4년제), 학사" onChange={event => update("education", event.target.value || null)}/></label>
            <label>전공<input name="major" value={profile.major ?? ""} maxLength={240} placeholder="전공" onChange={event => update("major", event.target.value || null)}/></label>
            <label>졸업 상태<select name="graduation_status" value={profile.graduation_status ?? ""} onChange={event => update("graduation_status", (event.target.value || null) as CareerProfile["graduation_status"])}>
              <option value="">선택해 주세요</option><option value="enrolled">재학</option><option value="expected">졸업 예정</option><option value="graduated">졸업</option><option value="other">기타</option>
            </select></label>
            <label>졸업 예정 월<input name="expected_graduation" type="month" value={profile.expected_graduation ?? ""} onChange={event => updateGraduationMonth(event.target.value)}/></label>
            <label>졸업 예정일 <span className="profile-optional">선택</span><input name="expected_graduation_date" type="date" value={profile.expected_graduation_date ?? ""} onChange={event => updateGraduationDate(event.target.value)}/></label>
          </div>
        </section>

        <section id="profile-skills" className="profile-section" aria-labelledby="profile-skills-title">
          <div className="profile-section-heading"><div><span>02</span><h3 id="profile-skills-title">보유 기술</h3></div><p>기술명은 입력하거나 기존 태그를 바로 수정할 수 있습니다.</p></div>
          <TagList label="보유 기술" values={profile.skills} onChange={value => update("skills", value)} placeholder="기술명을 입력해 주세요"/>
        </section>

        <section id="profile-experience" className="profile-section" aria-labelledby="profile-experience-title">
          <div className="profile-section-heading"><div><span>03</span><h3 id="profile-experience-title">경력 및 프로젝트 경험</h3></div><p>맡은 역할과 수행 업무를 구체적으로 적어 주세요.</p></div>
          <div className="profile-experience-list">
            {experiences.map((item, index) => <ExperienceCard key={index} item={item} index={index}
              onChange={value => updateExperiences(experiences.map((current, itemIndex) => itemIndex === index ? value : current))}
              onDelete={() => updateExperiences(experiences.filter((_, itemIndex) => itemIndex !== index))}/>) }
            {!experiences.length && <p className="profile-empty-note">추가한 경력이나 프로젝트가 없습니다.</p>}
          </div>
          <div className="profile-add-actions">
            <button className="button secondary" type="button" onClick={() => updateExperiences([...experiences, emptyExperience()])} disabled={experiences.length >= 20}><Plus size={16}/>경력 추가</button>
            <button className="button secondary" type="button" onClick={() => updateExperiences([...experiences, emptyExperience("project")])} disabled={experiences.length >= 20}><Plus size={16}/>프로젝트 추가</button>
          </div>
        </section>

        <section id="profile-preferences" className="profile-section" aria-labelledby="profile-preferences-title">
          <div className="profile-section-heading"><div><span>04</span><h3 id="profile-preferences-title">희망 직무 및 근무 조건</h3></div><p>관심 있는 역할과 일할 때 중요하게 생각하는 조건을 선택하세요.</p></div>
          <div className="profile-preference-grid">
            <TagList label="희망 직무" values={profile.preferred_roles} onChange={value => update("preferred_roles", value)} placeholder="예: AI Engineer"/>
            <TagList label="희망 경력 단계" values={profile.preferred_career_levels} onChange={value => update("preferred_career_levels", value)} placeholder="예: 신입"/>
            <TagList label="희망 고용 형태" values={profile.preferred_employment_types} onChange={value => update("preferred_employment_types", value)} placeholder="예: 정규직"/>
            <TagList label="희망 근무 지역" values={profile.preferred_regions} onChange={value => update("preferred_regions", value)} placeholder="예: 서울"/>
            <TagList label="기타 근무 조건" values={profile.preferred_work_conditions} onChange={value => update("preferred_work_conditions", value)} placeholder="예: 유연 근무"/>
          </div>
        </section>

        <section id="profile-goals" className="profile-section" aria-labelledby="profile-goals-title">
          <div className="profile-section-heading"><div><span>05</span><h3 id="profile-goals-title">커리어 목표 및 지원 제약</h3></div><p>관심 업무와 지원 시 고려해야 할 조건을 적어 주세요.</p></div>
          <div className="profile-long-fields">
            <label>커리어 목표<textarea value={joinNarrative(profile.career_goals)} rows={5} maxLength={3000}
              placeholder="어떤 분야에서 어떤 역량을 키우고 싶은지 적어 주세요. 항목이 여러 개면 빈 줄로 구분할 수 있습니다."
              onChange={event => update("career_goals", splitNarrative(event.target.value))}/></label>
            <label>지원 제약 조건<textarea value={joinNarrative(profile.application_constraints)} rows={5} maxLength={3000}
              placeholder="입사 가능 시점, 학업 병행 등 지원 시 고려할 내용을 적어 주세요."
              onChange={event => update("application_constraints", splitNarrative(event.target.value))}/></label>
          </div>
        </section>

        <div className="profile-save-bar">
          <div className="profile-save-status" aria-live="polite">
            {saving ? <span role="status">프로필을 저장하고 있습니다.</span> : saved ? <span className="is-saved" role="status"><Check size={15}/>{queuedCount ? `프로필을 저장했습니다. ${queuedCount}건이 재평가 대기 중입니다.` : "프로필을 저장했습니다."}</span> : null}
            {reassessing && <span className="is-reassessing" role="status">저장된 프로필을 반영해 채용 기회를 재평가하고 있습니다.</span>}
            {error && <span className="profile-error" role="alert">{error}</span>}
          </div>
          <button className="button primary" type="submit" disabled={saving || reassessing}>
            {saving ? "저장 중…" : reassessing ? "재평가 중…" : "프로필 저장"}
          </button>
        </div>
      </form>
    </div>
  </div>;
}
