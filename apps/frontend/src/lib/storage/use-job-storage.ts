"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { User } from "@supabase/supabase-js";
import type { SupabaseConfig } from "../supabase/config";
import type { Job, JobDraft } from "../model";
import { normalizeSourceUrl } from "../url";
import { createClient, isSupabaseConfigured } from "../supabase/client";
import { LocalJobRepository, type JobRepository, type PreparationInput } from "./job-repository";
import { SupabaseJobRepository } from "./supabase-job-repository";

interface Context { repository: JobRepository; userId: string | null; epoch: number }
const changedAccount = () => new Error("로그인 계정이 변경되었습니다. 다시 시도해 주세요.");
export function useJobStorage(supabaseConfig: SupabaseConfig | null) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [sourceKey, setSourceKey] = useState(0);
  const [storageError, setStorageError] = useState("");
  const [authError, setAuthError] = useState("");
  const [authReady, setAuthReady] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [localCount, setLocalCount] = useState(0);
  const [authAttempt, setAuthAttempt] = useState(0);
  const context = useRef<Context | null>(null);
  const generation = useRef(0);
  const request = useRef(0);
  const mounted = useRef(false);
  const configured = isSupabaseConfigured(supabaseConfig);

  const reload = useCallback(async () => {
    const current = context.current;
    if (!current) return;
    const ticket = ++request.current;
    try {
      const items = await current.repository.list();
      if (mounted.current && context.current === current && request.current === ticket) {
        setJobs(items); setStorageError("");
      }
    } catch (cause) {
      if (mounted.current && context.current === current && request.current === ticket)
        setStorageError(cause instanceof Error ? cause.message : "공고를 불러오지 못했습니다.");
    } finally {
      if (mounted.current && context.current === current && request.current === ticket) setReady(true);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    let live = true;
    let authChanges = 0;
    const local = new LocalJobRepository(window.localStorage);
    const countLocal = () => {
      void local.list().then(items => { if (live) setLocalCount(items.length); })
        .catch(() => { if (live) setLocalCount(0); });
    };
    function activate(nextUser: User | null) {
      if (!live) return;
      const previous = context.current;
      if (previous && previous.userId === (nextUser?.id ?? null)) {
        setUser(nextUser); setAuthReady(true); return;
      }
      const epoch = ++generation.current;
      context.current = { epoch, userId: nextUser?.id ?? null,
        repository: nextUser ? new SupabaseJobRepository(createClient(supabaseConfig), nextUser.id) : local };
      request.current++;
      setJobs([]); setStorageError(""); setReady(false); setUser(nextUser);
      setAccountBusy(false); setSourceKey(epoch); setAuthReady(true);
      countLocal();
      // Never await an auth/client request inside onAuthStateChange's lock.
      void Promise.resolve().then(() => { if (live && context.current?.epoch === epoch) return reload(); });
    }
    countLocal();
    const onStorage = () => { countLocal(); if (!context.current?.userId) void reload(); };
    const onFocus = () => { if (context.current?.userId) void reload(); };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", onFocus);
    let unsubscribe = () => {};
    if (configured) {
      const client = createClient(supabaseConfig);
      const { data } = client.auth.onAuthStateChange((event, session) => {
        if (!live || event === "INITIAL_SESSION") return;
        authChanges++;
        setAuthError("");
        activate(session?.user ?? null);
      });
      unsubscribe = () => data.subscription.unsubscribe();
      const initialRevision = authChanges;
      void client.auth.getUser().then(({ data, error }) => {
        if (!live || authChanges !== initialRevision) return;
        if (error && error.name !== "AuthSessionMissingError")
          setAuthError("로그인 상태를 확인하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.");
        activate(data.user ?? null);
      }).catch(() => {
        if (!live || authChanges !== initialRevision) return;
        setAuthError("로그인 상태를 확인하지 못했습니다. 다시 확인해 주세요.");
        activate(null);
      });
    } else activate(null);
    return () => {
      live = false; mounted.current = false; unsubscribe();
      context.current = null; request.current++;
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", onFocus);
    };
  }, [authAttempt, configured, reload, supabaseConfig?.url, supabaseConfig?.publishableKey]);

  const getContext = () => {
    if (!context.current || !ready) throw new Error("공고를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.");
    return context.current;
  };
  const check = (current: Context) => { if (!mounted.current || context.current !== current) throw changedAccount(); };
  async function saveJob(draft: JobDraft, id?: string) {
    const current = getContext();
    const saved = await current.repository.save(draft, id);
    check(current); await reload(); check(current);
    if (!current.userId) setLocalCount((await current.repository.list()).length);
    return saved;
  }
  async function removeJob(id: string) {
    const current = getContext();
    await current.repository.remove(id); check(current); await reload(); check(current);
    if (!current.userId) setLocalCount((await current.repository.list()).length);
  }
  async function savePreparation(inputs: PreparationInput[]) {
    const current = getContext();
    const updated = await current.repository.savePreparation(inputs);
    check(current); request.current++; setJobs(updated); setStorageError("");
    return updated;
  }
  async function importLocalJobs() {
    const current = getContext();
    if (!current.userId || accountBusy) throw new Error("로그인 후 다시 시도해 주세요.");
    setAccountBusy(true);
    let imported = 0, skipped = 0;
    try {
      const localJobs = await new LocalJobRepository(window.localStorage).list(); check(current);
      const existing = await current.repository.list(); check(current);
      const urls = new Set(existing.map(job => normalizeSourceUrl(job.sourceUrl)));
      for (const job of localJobs) {
        check(current);
        const key = normalizeSourceUrl(job.sourceUrl);
        if (urls.has(key)) { skipped++; continue; }
        try { await current.repository.save(job); check(current); imported++; urls.add(key); }
        catch (cause) {
          check(current);
          // A second tab may have imported this URL while this tab was saving.
          const latest = await current.repository.list(); check(current);
          if (latest.some(item => normalizeSourceUrl(item.sourceUrl) === key)) {
            skipped++; urls.add(key);
          } else throw cause;
        }
      }
      await reload(); check(current);
      return { imported, skipped };
    } catch (cause) {
      if (context.current === current) await reload();
      throw new Error((cause instanceof Error ? cause.message : "가져오기를 완료하지 못했습니다.")
        + (imported ? " 저장된 " + imported + "개는 유지됩니다. 다시 시도하면 중복을 건너뜁니다." : ""));
    } finally { if (mounted.current && context.current === current) setAccountBusy(false); }
  }
  async function signOut() {
    if (accountBusy) return;
    setAccountBusy(true);
    try {
      const { error } = await createClient(supabaseConfig).auth.signOut({ scope: "local" });
      if (error) throw error;
    } catch { setAuthError("로그아웃하지 못했습니다. 연결을 확인하고 다시 시도해 주세요."); }
    finally { if (mounted.current) setAccountBusy(false); }
  }
  return { jobs, ready, user, sourceKey, storageError, authError, authReady, accountBusy,
    localCount, configured, reload, saveJob, removeJob, savePreparation, importLocalJobs, signOut,
    retryAuth: () => { setAuthError(""); setAuthReady(false); setAuthAttempt(old => old + 1); } };
}
export type JobStorage = ReturnType<typeof useJobStorage>;
