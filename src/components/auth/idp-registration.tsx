"use client";

import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowRight } from "@phosphor-icons/react";
import { loginSchema, type LoginInput } from "@/lib/auth";
import { confirmIdentityProviderRegistration, linkIdentityProviderAccount } from "@/server/actions";
import { AppLink } from "@/components/ui/app-link";
import { Feedback, Field, Submit, useAuthAction } from "@/components/ui/form";

type Props = {
  state: string;
  accountLabel: string;
  accountExists?: boolean;
  canCreate?: boolean;
  canLink?: boolean;
  loginHref?: string;
};

export function IdentityProviderRegistration({ state, accountLabel, accountExists = false, canCreate = true, canLink = false, loginHref = "/login" }: Props) {
  const action = useAuthAction();
  const linkAction = useAuthAction();
  const form = useForm<LoginInput>({ resolver: zodResolver(loginSchema), defaultValues: { loginName: "", password: "" } });
  const busy = action.pending || linkAction.pending;

  return <div className="form">
    {accountLabel && <p className="body-copy">提供方账号：{accountLabel}</p>}
    <Feedback result={action.result} />
    {(accountExists || canCreate) && <button className="button primary-button wide" type="button" disabled={busy} onClick={() => action.run(() => confirmIdentityProviderRegistration({ state }))}>
      {action.pending ? "正在处理…" : <>{accountExists ? "继续登录" : "创建账号并继续"}<ArrowRight size={16} /></>}
    </button>}
    {!accountExists && canCreate && canLink && <div className="method-divider"><span>或关联已有账号</span></div>}
    {!accountExists && canLink && <form method="post" className="form" noValidate onSubmit={form.handleSubmit(input => linkAction.run(() => linkIdentityProviderAccount({ ...input, state })))}>
      <Feedback result={linkAction.result} />
      <fieldset disabled={busy} className="form-fieldset">
        <Field label="用户名" registration={form.register("loginName")} error={form.formState.errors.loginName?.message}
          autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={100} />
        <Field label="密码" type="password" registration={form.register("password")} error={form.formState.errors.password?.message}
          autoComplete="current-password" maxLength={1024} />
        <Submit pending={linkAction.pending}>{canCreate ? "验证并关联已有账号" : "验证并关联账号"}<ArrowRight size={16} aria-hidden="true" /></Submit>
      </fieldset>
    </form>}
    <AppLink className="text-link centered" href={loginHref}>返回登录</AppLink>
  </div>;
}
