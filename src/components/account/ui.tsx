"use client";

import { cloneElement, isValidElement, useId, useRef, useState, useSyncExternalStore, type ChangeEventHandler, type ReactElement, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Check, CheckCircle, Copy, Eye, EyeSlash, Info, SpinnerGap, WarningCircle, X } from "@phosphor-icons/react";
import { AccountLink as Link } from "./navigation";
import { ApiError } from "@/lib/account/api";
export { CopyValue } from "@/components/ui/copy-value";

export function Notice({ children, kind = "info" }: { children: ReactNode; kind?: "info" | "error" | "success" }) {
  const Icon = kind === "error" ? WarningCircle : kind === "success" ? CheckCircle : Info;
  return <div className={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}><Icon size={18} aria-hidden="true" /><div>{children}</div></div>;
}
export function Loading({ text = "正在读取…" }: { text?: string }) {
  return <div className="loading" role="status"><SpinnerGap size={23} className="spin" /><span>{text}</span></div>;
}
export function Title({ title, description, children }: { title: string; description?: string; children?: ReactNode }) {
  return <header className="page-title"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{children}</header>;
}
export function Panel({ title, description, children, action }: { title: string; description?: string; children: ReactNode; action?: ReactNode }) {
  return <section className="panel"><div className="panel-heading"><div><h2>{title}</h2>{description && <p>{description}</p>}</div>{action}</div><div className="panel-body">{children}</div></section>;
}
export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | null; children: ReactNode }) {
  const id = useId();
  const describedBy = [error ? `${id}-error` : "", !error && hint ? `${id}-hint` : ""].filter(Boolean).join(" ") || undefined;
  return <div className="field"><label htmlFor={id}>{label}</label>{isValidElement(children) ? cloneElement(children as ReactElement<{ id?: string; "aria-describedby"?: string; "aria-invalid"?: boolean }>, { id, "aria-describedby": describedBy, ...(error ? { "aria-invalid": true } : {}) }) : children}{error ? <small id={`${id}-error`} className="field-error" role="alert">{error}</small> : hint && <small id={`${id}-hint`}>{hint}</small>}</div>;
}
export function Password({ name = "password", autoComplete = "current-password", required = true, value, onChange, id: suppliedId, "aria-describedby": description }: { name?: string; autoComplete?: string; required?: boolean; value?: string; onChange?: ChangeEventHandler<HTMLInputElement>; id?: string; "aria-describedby"?: string }) {
  const [visible, setVisible] = useState(false);
  const generatedId = useId();
  const id = suppliedId || generatedId;
  return <span className="password-input"><input id={id} aria-describedby={description} name={name} type={visible ? "text" : "password"} autoComplete={autoComplete} required={required} value={value} onChange={onChange} /><button type="button" className="icon-button" aria-label={visible ? "隐藏密码" : "显示密码"} aria-controls={id} onClick={() => setVisible(!visible)}>{visible ? <EyeSlash size={18} /> : <Eye size={18} />}</button></span>;
}
const subscribeToHydration = () => () => undefined;
const clientHydrated = () => true;
const serverHydrated = () => false;
export function Submit({ busy, children, disabled }: { busy: boolean; children: ReactNode; disabled?: boolean }) {
  const hydrated = useSyncExternalStore(subscribeToHydration, clientHydrated, serverHydrated);
  return <><button className="primary-button" type="submit" disabled={!hydrated || busy || disabled}>{busy && <SpinnerGap size={16} className="spin" />}{busy ? "正在处理…" : children}</button><noscript><p className="field-error">请启用 JavaScript 并重新加载页面后再提交。</p></noscript></>;
}
export function CodeBlock({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return <div className="code-block"><button className="small-button" onClick={async () => { try { await navigator.clipboard.writeText(value); setCopied(true); setFailed(false); } catch { setFailed(true); } }}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? "已复制" : "复制代码"}</button><pre><code>{value}</code></pre>{failed && <p role="alert">请选中代码手动复制。</p>}</div>;
}
export function Modal({ open, onClose, title, description, children, busy = false }: { open: boolean; onClose: () => void; title: string; description: string; children: ReactNode; busy?: boolean }) {
  return <Dialog.Root open={open} onOpenChange={value => { if (!value && !busy) onClose(); }}><Dialog.Portal><div className="account-ui"><Dialog.Overlay className="dialog-overlay" /><Dialog.Content className="dialog-content" onEscapeKeyDown={e => { if (busy) e.preventDefault(); }} onPointerDownOutside={e => { if (busy) e.preventDefault(); }}><Dialog.Title>{title}</Dialog.Title><Dialog.Description>{description}</Dialog.Description><Dialog.Close className="icon-button dialog-close" aria-label="关闭" disabled={busy}><X size={20} /></Dialog.Close>{children}</Dialog.Content></div></Dialog.Portal></Dialog.Root>;
}
export function useTask() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [loginRequired, setLoginRequired] = useState(false);
  const [reauth, setReauth] = useState(false);
  async function run(action: () => Promise<void>, success = "") {
    if (running.current) return;
    running.current = true;
    setBusy(true); setError(""); setMessage(""); setLoginRequired(false); setReauth(false);
    try { await action(); if (success) setMessage(success); }
    catch (error) {
      setError(error instanceof Error ? error.message : "操作失败，请重试。");
      const code = error instanceof ApiError ? error.code : "";
      setLoginRequired(["authentication_required", "authentication_incomplete", "session_expired", "session_mismatch", "step_up_required", "reauthentication_required"].includes(code));
      setReauth(code === "reauthentication_required" || code === "step_up_required");
    }
    finally { running.current = false; setBusy(false); }
  }
  return { busy, error, message, loginRequired, reauth, run, clear: () => { setError(""); setMessage(""); setLoginRequired(false); setReauth(false); } };
}
export function TaskNotice({ task }: { task: ReturnType<typeof useTask> }) {
  return <>{task.error && <Notice kind="error">{task.error}{task.loginRequired && <Link href={task.reauth ? "/login?reauth=1" : "/login"}>重新登录</Link>}</Notice>}{task.message && <Notice kind="success">{task.message}</Notice>}</>;
}
export const formValue = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) || "");
export const formatDate = (value: string) => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "—";
