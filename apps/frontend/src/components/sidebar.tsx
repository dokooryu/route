"use client";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Activity, CalendarDays, ClipboardCheck, Clock3, FolderOpen, GitCompareArrows, Search, Settings, UserRound, X } from "lucide-react";
import { careerRoutes } from "@/lib/career-routes";
export type View = "home" | "calendar" | "all" | "pending" | "compare" | "settings";
export type AgentSection = keyof typeof careerRoutes;
interface SidebarProps {
  view: View;
  onNavigate: (view: View) => void;
  jobCount: number;
  pendingCount: number;
  mobileOpen: boolean;
  onMobileChange: (value: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  agentMode?: boolean;
  agentDemoEnabled?: boolean;
  agentSection?: AgentSection;
  agentPendingCount?: number;
  onAgentNavigate?: (section: AgentSection) => void;
}
export function Sidebar({ view, onNavigate, jobCount, pendingCount, mobileOpen, onMobileChange, triggerRef,
  agentMode = false, agentDemoEnabled = false, agentSection = "review", agentPendingCount = 0, onAgentNavigate }: SidebarProps) {
  const [isMobile, setIsMobile] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const homeRef = useRef<HTMLAnchorElement>(null);
  const skipHomeFocus = useRef(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expanded = isMobile ? mobileOpen : true;
  useEffect(() => {
    const media = window.matchMedia("(max-width: 760px)");
    const sync = () => {
      setIsMobile(media.matches); setHovered(false); setFocused(false); setDismissed(false);
      onMobileChange(false);
    };
    sync(); media.addEventListener("change", sync);
    return () => { media.removeEventListener("change", sync); if (leaveTimer.current) clearTimeout(leaveTimer.current); };
  }, [onMobileChange]);
  useEffect(() => {
    if (!isMobile || !mobileOpen) return;
    const main = document.querySelector<HTMLElement>(".main-shell");
    const wasInert = main?.inert ?? false;
    const previousOverflow = document.body.style.overflow;
    if (main) main.inert = true;
    document.body.style.overflow = "hidden";
    const frame = requestAnimationFrame(() => {
      (panelRef.current?.querySelector<HTMLElement>('[aria-current="page"]') ?? homeRef.current)?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      if (main) main.inert = wasInert;
      document.body.style.overflow = previousOverflow;
      if (window.matchMedia("(max-width: 760px)").matches) triggerRef.current?.focus();
      else homeRef.current?.focus();
    };
  }, [isMobile, mobileOpen, triggerRef]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
      if (event.key === "Escape" && expanded) {
        event.preventDefault();
        if (isMobile) onMobileChange(false);
        else {
          if (leaveTimer.current) clearTimeout(leaveTimer.current);
          setHovered(false); setFocused(false); setDismissed(true);
          skipHomeFocus.current = true; homeRef.current?.focus();
        }
      }
      if (event.key === "Tab" && isMobile && mobileOpen) {
        const targets = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('a[href],button:not([disabled])') ?? []).filter(element => element.getClientRects().length > 0);
        const first = targets[0], last = targets.at(-1);
        if (!first || !last) return;
        if (!panelRef.current?.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
        else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [expanded, isMobile, mobileOpen, onMobileChange]);
  function navigate(next: View) {
    onNavigate(next);
    if (isMobile) { onMobileChange(false); return; }
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    setHovered(false); setFocused(false); setDismissed(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true }));
  }
  function navigateAgent(next: AgentSection) {
    onAgentNavigate?.(next);
    if (isMobile) { onMobileChange(false); return; }
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    setHovered(false); setFocused(false); setDismissed(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true }));
  }
  const items = [
    { id: "calendar" as const, label: "지원 캘린더", icon: CalendarDays },
    { id: "all" as const, label: "모든 공고", icon: FolderOpen, count: jobCount },
    { id: "pending" as const, label: "미확정·상시채용", icon: Clock3, count: pendingCount },
    { id: "compare" as const, label: "지원 조합 비교", icon: GitCompareArrows },
  ];
  const agentItems = [
    { id: "review" as const, label: "검토 목록", icon: ClipboardCheck, count: agentPendingCount },
    { id: "search" as const, label: "채용 기회 탐색", icon: Search },
    { id: "profile" as const, label: "내 프로필", icon: UserRound },
    { id: "runs" as const, label: "에이전트 실행 기록", icon: Activity },
  ];
  const routeHref = (id: View) => `/?view=${id}`;
  return <>
    {isMobile && mobileOpen && <button className="sidebar-backdrop" aria-label="메뉴 바깥 영역 닫기" tabIndex={-1} onClick={() => onMobileChange(false)}/>}
    <aside id="app-navigation" className="sidebar" ref={panelRef} aria-label="주 메뉴 패널"
      role={isMobile && mobileOpen ? "dialog" : undefined} aria-modal={isMobile && mobileOpen ? true : undefined}
      aria-hidden={isMobile && !mobileOpen ? true : undefined} inert={isMobile && !mobileOpen}
      data-expanded={expanded}
      onPointerEnter={event => {
        if (isMobile || event.pointerType !== "mouse") return;
        if (leaveTimer.current) clearTimeout(leaveTimer.current);
        skipHomeFocus.current = false; setDismissed(false); setHovered(true);
      }}
      onPointerLeave={() => {
        if (isMobile) return;
        leaveTimer.current = setTimeout(() => { setHovered(false); setDismissed(false); skipHomeFocus.current = false; }, 140);
      }}
      onFocusCapture={event => {
        if (isMobile || (skipHomeFocus.current && event.target === homeRef.current)) return;
        skipHomeFocus.current = false; setDismissed(false); setFocused(true);
      }}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocused(false); setDismissed(false); skipHomeFocus.current = false;
        }
      }}>
      <div className="sidebar-header"><a className="brand" ref={homeRef} href="/" aria-label="ROUTE 홈"><span className="brand-mark"><Image className="brand-logo" src="/route-logo.png" alt="" width={1261} height={1247} sizes="56px" loading="eager"/></span><span className="brand-name">ROUTE</span></a><button className="icon-button sidebar-close" aria-label="메뉴 닫기" onClick={() => onMobileChange(false)}><X size={20}/></button></div>
      <div className="workspace-label">ROUTE</div>
      <nav aria-label="홈">
        {agentMode ? <Link className="sidebar-link" href="/" aria-label="홈"
          onClick={() => isMobile && onMobileChange(false)}>
          <Activity size={19}/><span className="nav-label">홈</span>
        </Link> : <button className={view === "home" ? "active" : ""} aria-label="홈"
          aria-current={view === "home" ? "page" : undefined} title={!expanded ? "홈" : undefined}
          onClick={() => navigate("home")}>
          <Activity size={19}/><span className="nav-label">홈</span>
        </button>}
      </nav>
      {agentDemoEnabled && <>
      <div className="workspace-label agent-nav-label">채용 기회</div>
      <nav aria-label="채용 기회 메뉴">
        {agentItems.slice(0, 2).map(item => (
          <Link key={item.id} className={`sidebar-link ${agentMode && agentSection === item.id ? "active" : ""}`}
            href={careerRoutes[item.id]} aria-label={item.label}
            aria-current={agentMode && agentSection === item.id ? "page" : undefined}
            title={!expanded ? item.label : undefined}
            onClick={() => navigateAgent(item.id)}>
            <item.icon size={19}/><span className="nav-label">{item.label}</span>
            {item.count !== undefined && item.count > 0 && <span className="nav-count">{item.count}</span>}
          </Link>
        ))}
      </nav>
      </>}
      <div className="workspace-label">지원 관리</div>
      <nav id="main-navigation" aria-label="주 메뉴">
        {items.map(item => (
          agentMode ? <Link key={item.id} className="sidebar-link" href={routeHref(item.id)} aria-label={item.label}
            title={!expanded ? item.label : undefined} onClick={() => isMobile && onMobileChange(false)}>
            <item.icon size={19}/><span className="nav-label">{item.label}</span>
            {item.count !== undefined && <span className="nav-count">{item.count}</span>}
          </Link> : <button key={item.id} className={view === item.id ? "active" : ""} aria-label={item.label}
            aria-current={view === item.id ? "page" : undefined} title={!expanded ? item.label : undefined}
            onClick={() => navigate(item.id)}>
            <item.icon size={19}/><span className="nav-label">{item.label}</span>
            {item.count !== undefined && <span className="nav-count">{item.count}</span>}
          </button>
        ))}      </nav>
      <div className="workspace-label agent-nav-label">개인 설정</div>
      <nav aria-label="개인 설정 메뉴">
        {agentDemoEnabled && agentItems.slice(2).map(item => (
          <Link key={item.id} className={`sidebar-link ${agentMode && agentSection === item.id ? "active" : ""}`}
            href={careerRoutes[item.id]} aria-label={item.label}
            aria-current={agentMode && agentSection === item.id ? "page" : undefined}
            title={!expanded ? item.label : undefined}
            onClick={() => navigateAgent(item.id)}>
            <item.icon size={19}/><span className="nav-label">{item.label}</span>
            {item.count !== undefined && item.count > 0 && <span className="nav-count">{item.count}</span>}
          </Link>
        ))}
        {agentMode ? (
          <Link className="sidebar-link" href={routeHref("settings")} onClick={() => isMobile && onMobileChange(false)}>
            <Settings size={19}/><span className="nav-label">설정</span>
          </Link>
        ) : (
          <button className={view === "settings" ? "active" : ""} aria-current={view === "settings" ? "page" : undefined} onClick={() => navigate("settings")}>
            <Settings size={19}/><span className="nav-label">설정</span>
          </button>
        )}
      </nav>
    </aside>
  </>;
}
