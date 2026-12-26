"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, CircleAlert, LoaderCircle, Mail } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import type { SupabaseConfig } from "@/lib/supabase/config";
import { Modal } from "./modal";

type Mode = "signin" | "signup";
function errorMessage(error: unknown): string {
  const value = error && typeof error === "object" ? error as { code?: string; status?: number; name?: string } : {};
  const messages: Record<string, string> = {
    invalid_credentials: "이메일 또는 비밀번호를 확인해 주세요.",
    email_not_confirmed: "가입 확인 메일의 링크를 먼저 눌러 주세요.",
    email_exists: "이미 가입된 이메일입니다. 로그인해 주세요.",
    user_already_exists: "이미 가입된 이메일입니다. 로그인해 주세요.",
    weak_password: "비밀번호가 보안 조건을 충족하지 않습니다. 더 긴 비밀번호를 입력해 주세요.",
    signup_disabled: "현재 회원가입이 중단되어 있습니다. 잠시 후 다시 시도해 주세요.",
    email_provider_disabled: "이메일 로그인이 아직 설정되지 않았습니다.",
    email_address_invalid: "올바른 이메일 주소를 입력해 주세요.",
    email_address_not_authorized: "이 주소로 인증 메일을 보낼 수 없습니다. 인증 메일 발송 설정을 확인해 주세요.",
    over_email_send_rate_limit: "인증 메일 요청이 많습니다. 잠시 후 다시 시도해 주세요.",
    over_request_rate_limit: "요청이 많습니다. 잠시 후 다시 시도해 주세요.",
    user_banned: "사용이 제한된 계정입니다. 관리자에게 문의해 주세요.",
  };
  if (value.code && messages[value.code]) return messages[value.code];
  if (value.status === 429) return "요청이 많습니다. 잠시 후 다시 시도해 주세요.";
  if (value.name === "AuthRetryableFetchError" || error instanceof TypeError) return "인증 서버에 연결하지 못했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.";
  return "인증 요청을 완료하지 못했습니다. 잠시 후 다시 시도해 주세요.";
}

export function AuthDialog({ supabaseConfig, onClose, onAuthenticated }: {
  supabaseConfig: SupabaseConfig | null; onClose: () => void; onAuthenticated?: () => void;
}) {
  const [mode, setMode] = useState<Mode>("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [emailSent, setEmailSent] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  function changeMode(next: Mode) {
    if (submitting.current) return;
    setMode(next); setError(""); setEmailSent(false); setPassword(""); setConfirmation("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    setError("");
    if (mode === "signup" && password !== confirmation) {
      setError("비밀번호가 일치하지 않습니다."); return;
    }
    submitting.current = true; setBusy(true);
    try {
      const client = createClient(supabaseConfig);
      if (mode === "signup") {
        const { data, error: authError } = await client.auth.signUp({
          email: email.trim(), password,
          options: { emailRedirectTo: `${window.location.origin}/auth/callback` },
        });
        if (authError) throw authError;
        if (!mounted.current) return;
        if (!data.session) {
          setEmailSent(true); setPassword(""); setConfirmation(""); return;
        }
      } else {
        const { data, error: authError } = await client.auth.signInWithPassword({ email: email.trim(), password });
        if (authError) throw authError;
        if (!data.session) throw new Error("Session missing");
      }
      if (mounted.current) { onAuthenticated?.(); onClose(); }
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return <Modal title={emailSent ? "이메일 확인" : mode === "signin" ? "로그인" : "회원가입"} onClose={onClose}>
    {emailSent ? <div className="auth-confirmation">
      <span className="auth-mail-icon"><Mail size={25}/></span>
      <div role="status"><h3>가입 확인 메일을 보냈습니다.</h3><p><strong>{email.trim()}</strong>에서 확인 링크를 눌러 주세요.</p></div>
      <p className="auth-hint">메일이 보이지 않으면 스팸함을 확인해 주세요. 이미 가입한 주소라면 로그인해 주세요.</p>
      <button className="button primary full" type="button" onClick={() => changeMode("signin")}>로그인으로 돌아가기</button>
    </div> : <>
      <div className="auth-tabs" role="tablist" aria-label="계정">
        <button type="button" role="tab" id="auth-signin-tab" aria-controls="auth-panel" aria-selected={mode === "signin"} disabled={busy} onClick={() => changeMode("signin")}>로그인</button>
        <button type="button" role="tab" id="auth-signup-tab" aria-controls="auth-panel" aria-selected={mode === "signup"} disabled={busy} onClick={() => changeMode("signup")}>회원가입</button>
      </div>
      <div id="auth-panel" role="tabpanel" aria-labelledby={mode === "signin" ? "auth-signin-tab" : "auth-signup-tab"}>
        <form className="auth-form" onSubmit={submit} aria-busy={busy}>
          <label className="form-field" htmlFor="auth-email">이메일<input id="auth-email" name="email" type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} maxLength={254} required disabled={busy} autoFocus/></label>
          <label className="form-field" htmlFor="auth-password">비밀번호<input id="auth-password" name="password" type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={event => setPassword(event.target.value)} minLength={mode === "signup" ? 8 : 1} maxLength={128} placeholder={mode === "signup" ? "8자 이상" : undefined} required disabled={busy}/></label>
          {mode === "signup" && <label className="form-field" htmlFor="auth-password-confirmation">비밀번호 확인<input id="auth-password-confirmation" name="passwordConfirmation" type="password" autoComplete="new-password" value={confirmation} onChange={event => setConfirmation(event.target.value)} minLength={8} maxLength={128} required disabled={busy}/></label>}
          {error && <div className="alert error" role="alert"><CircleAlert size={18}/><span>{error}</span></div>}
          <button className="button primary full" type="submit" disabled={busy}>
            {busy ? <LoaderCircle className="spin" size={16}/> : <Check size={16}/>}
            {busy ? mode === "signin" ? "로그인 중…" : "가입 중…" : mode === "signin" ? "로그인" : "회원가입"}
          </button>
        </form>
      </div>
    </>}
  </Modal>;
}
