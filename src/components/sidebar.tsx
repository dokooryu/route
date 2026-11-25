"use client";
import { useEffect, useRef, useState, type RefObject } from "react";
import { CalendarDays, Clock3, FolderOpen, GitCompareArrows, Pin, PinOff, X } from "lucide-react";
export type View = "calendar" | "all" | "pending" | "compare";
interface SidebarProps {
  view: View;
  onNavigate: (view: View) => void;
  jobCount: number;
  pendingCount: number;
  pinned: boolean;
  onPinnedChange: (value: boolean) => void;
  mobileOpen: boolean;
  onMobileChange: (value: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}
export function Sidebar({ view, onNavigate, jobCount, pendingCount, pinned, onPinnedChange, mobileOpen, onMobileChange, triggerRef }: SidebarProps) {
  const [isMobile, setIsMobile] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const pinRef = useRef<HTMLButtonElement>(null);
  const skipPinFocus = useRef(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expanded = isMobile ? mobileOpen : pinned || (!dismissed && (hovered || focused));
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
      panelRef.current?.querySelector<HTMLButtonElement>('button[aria-current="page"]')?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      if (main) main.inert = wasInert;
      document.body.style.overflow = previousOverflow;
      if (window.matchMedia("(max-width: 760px)").matches) triggerRef.current?.focus();
      else pinRef.current?.focus();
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
          onPinnedChange(false); setHovered(false); setFocused(false); setDismissed(true);
          skipPinFocus.current = true; pinRef.current?.focus();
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
  }, [expanded, isMobile, mobileOpen, onMobileChange, onPinnedChange]);
  function navigate(next: View) {
    onNavigate(next);
    if (isMobile) { onMobileChange(false); return; }
    if (!pinned) {
      if (leaveTimer.current) clearTimeout(leaveTimer.current);
      setHovered(false); setFocused(false); setDismissed(true);
      requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true }));
    }
  }
  const items = [
    { id: "calendar" as const, label: "지원 캘린더", icon: CalendarDays },
    { id: "all" as const, label: "모든 공고", icon: FolderOpen, count: jobCount },
    { id: "pending" as const, label: "미확정·상시채용", icon: Clock3, count: pendingCount },
    { id: "compare" as const, label: "지원 조합 비교", icon: GitCompareArrows },
  ];
  return <>
    {isMobile && mobileOpen && <button className="sidebar-backdrop" aria-label="메뉴 바깥 영역 닫기" tabIndex={-1} onClick={() => onMobileChange(false)}/>}
    <aside id="app-navigation" className="sidebar" ref={panelRef} aria-label="주 메뉴 패널"
      role={isMobile && mobileOpen ? "dialog" : undefined} aria-modal={isMobile && mobileOpen ? true : undefined}
      aria-hidden={isMobile && !mobileOpen ? true : undefined} inert={isMobile && !mobileOpen}
      data-expanded={expanded} data-pinned={pinned}
      onPointerEnter={event => {
        if (isMobile || event.pointerType !== "mouse") return;
        if (leaveTimer.current) clearTimeout(leaveTimer.current);
        skipPinFocus.current = false; setDismissed(false); setHovered(true);
      }}
      onPointerLeave={() => {
        if (isMobile) return;
        leaveTimer.current = setTimeout(() => { setHovered(false); setDismissed(false); skipPinFocus.current = false; }, 140);
      }}
      onFocusCapture={event => {
        if (isMobile || (skipPinFocus.current && event.target === pinRef.current)) return;
        skipPinFocus.current = false; setDismissed(false); setFocused(true);
      }}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocused(false); setDismissed(false); skipPinFocus.current = false;
        }
      }}>
      <div className="sidebar-header"><a className="brand" href="/" aria-label="마감노트 홈"><span className="brand-mark"><CalendarDays size={22}/></span><span className="brand-name">마감노트</span></a><button className="icon-button sidebar-close" aria-label="메뉴 닫기" onClick={() => onMobileChange(false)}><X size={20}/></button></div>
      <button className="sidebar-pin" ref={pinRef} aria-label={pinned ? "메뉴 고정 해제" : "메뉴 고정"} aria-pressed={pinned} aria-expanded={expanded} aria-controls="main-navigation" title={pinned ? "메뉴 고정 해제" : "메뉴 고정"} onClick={() => { onPinnedChange(!pinned); setDismissed(false); }}>
        {pinned ? <PinOff size={18}/> : <Pin size={18}/>}<span className="sidebar-control-label">{pinned ? "메뉴 고정 해제" : "메뉴 고정"}</span>
      </button>
      <div className="workspace-label">지원 관리</div>
      <nav id="main-navigation" aria-label="주 메뉴">{items.map(item => <button key={item.id} className={view === item.id ? "active" : ""} aria-label={item.label} aria-current={view === item.id ? "page" : undefined} title={!expanded ? item.label : undefined} onClick={() => navigate(item.id)}><item.icon size={19}/><span className="nav-label">{item.label}</span>{item.count !== undefined && <span className="nav-count">{item.count}</span>}</button>)}</nav>
    </aside>
  </>;
}