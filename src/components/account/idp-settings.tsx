"use client";

import { useEffect, useState } from "react";
import { IdentityProviderIcon } from "@/components/auth/idp-icon";
import { api, cachedApiData, post, readApi } from "@/lib/account/api";
import type { IdentityProvidersResponse, LinkedIdentityProvider } from "@/lib/account/types";
import { AccountLink as Link } from "./navigation";
import { Loading, Modal, Notice, Panel, Submit, TaskNotice, useTask } from "./ui";

const linkNotices: Record<string, { kind: "success" | "error"; text: string }> = {
  linked: { kind: "success", text: "第三方账号已关联。" },
  already_linked: { kind: "success", text: "此第三方账号已关联到当前账号。" },
  in_use: { kind: "error", text: "此第三方账号已关联到其他账号，无法重复绑定。" },
  disabled: { kind: "error", text: "此身份提供者当前未开启账号关联。" },
  failed: { kind: "error", text: "关联第三方账号未完成，请重试。" },
};

export function IdentityProviderSettings({ refreshKey = 0 }: { refreshKey?: number }) {
  const [data, setData] = useState<IdentityProvidersResponse | null>(() => cachedApiData<IdentityProvidersResponse>("/me/idps"));
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [statusNotice, setStatusNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<LinkedIdentityProvider | null>(null);
  const [postForm, setPostForm] = useState<{ action: string; fields: Record<string, string> } | null>(null);
  const [linkingId, setLinkingId] = useState("");
  const linkTask = useTask();
  const removeTask = useTask();

  useEffect(() => {
    let active = true;
    const url = new URL(window.location.href);
    const status = url.searchParams.get("idpLink");
    if (status) {
      url.searchParams.delete("idpLink");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    }
    const fresh = Boolean(status) || revision > 0 || refreshKey > 0;
    readApi<IdentityProvidersResponse>("/me/idps", fresh)
      .then(value => {
        if (!active) return;
        setData(value);
        setLoadError("");
        if (status) setStatusNotice(linkNotices[status] || linkNotices.failed);
      })
      .catch(error => {
        if (!active) return;
        setLoadError(error.message);
        if (status) setStatusNotice(linkNotices[status] || linkNotices.failed);
      });
    return () => { active = false; };
  }, [revision, refreshKey]);

  const activeIds = new Set(data?.providers.map(provider => provider.id) || []);
  const orphanLinks = data?.links.filter(link => !activeIds.has(link.idpId)) || [];
  const visible = !data || data.providers.length > 0 || data.links.length > 0;
  if (!visible) return null;

  async function startLink(idpId: string) {
    setStatusNotice(null);
    setPostForm(null);
    setLinkingId(idpId);
    try {
      await linkTask.run(async () => {
        const result = await post<{ url?: string; form?: { action: string; fields: Record<string, string> } }>("/me/idps/start", { idpId });
        if (result.url) {
          window.location.assign(result.url);
          return;
        }
        if (result.form) {
          setPostForm(result.form);
          return;
        }
        throw new Error("身份提供者未返回可用的授权地址。");
      });
    } finally {
      setLinkingId("");
    }
  }

  function closeRemove() {
    if (removeTask.busy) return;
    setRemoveTarget(null);
  }

  return <>
    <Panel title="第三方账号">
      {statusNotice && <Notice kind={statusNotice.kind}>{statusNotice.text}</Notice>}
      <TaskNotice task={linkTask} />
      {loadError ? <>
        <Notice kind="error">{loadError}</Notice>
        <div className="form-actions">
          <Link href="/login" className="text-link">继续身份验证</Link>
          <button type="button" className="small-button" onClick={() => setRevision(value => value + 1)}>重新读取</button>
        </div>
      </> : !data ? <Loading /> : <>
        {data.providers.map(provider => {
          const linked = data.links.filter(link => link.idpId === provider.id);
          return <section key={provider.id} className="setting-group">
            <div className="setting-row">
              <div className="setting-label">
                <IdentityProviderIcon type={provider.type} size={22} />
                <div>
                  <h3>{provider.name}</h3>
                  <p>{linked.length ? `已关联 ${linked.length} 个账号` : provider.linkingAllowed ? "未关联" : "当前组织未开启关联"}</p>
                </div>
              </div>
              {provider.linkingAllowed && linked.length === 0 && (
                <button type="button" className="small-button" disabled={linkTask.busy} onClick={() => startLink(provider.id)}>
                  {linkingId === provider.id ? "正在跳转…" : "关联"}
                </button>
              )}
            </div>
            {linked.map(link => (
              <div className="setting-row setting-item" key={`${link.idpId}:${link.linkedUserId}`}>
                <div>
                  <h3>{link.userName || link.linkedUserId}</h3>
                  <p>已关联</p>
                </div>
                <button type="button" className="small-button" disabled={linkTask.busy} onClick={() => { removeTask.clear(); setStatusNotice(null); setRemoveTarget(link); }}>
                  解绑
                </button>
              </div>
            ))}
          </section>;
        })}
        {orphanLinks.map(link => (
          <section key={`${link.idpId}:${link.linkedUserId}`} className="setting-group">
            <div className="setting-row">
              <div className="setting-label">
                <IdentityProviderIcon type={link.idpType} size={22} />
                <div>
                  <h3>{link.idpName}</h3>
                  <p>{link.userName || link.linkedUserId}</p>
                </div>
              </div>
              <button type="button" className="small-button" disabled={linkTask.busy} onClick={() => { removeTask.clear(); setStatusNotice(null); setRemoveTarget(link); }}>
                解绑
              </button>
            </div>
          </section>
        ))}
        {postForm && <form method="post" action={postForm.action} className="form">
          {Object.entries(postForm.fields).map(([name, value]) => <input type="hidden" key={name} name={name} value={value} />)}
          <Submit busy={false}>继续前往身份提供者</Submit>
        </form>}
      </>}
    </Panel>
    <Modal
      open={!!removeTarget}
      onClose={closeRemove}
      title={removeTarget ? `解绑 ${removeTarget.idpName}？` : "解绑第三方账号？"}
      description="解绑后将无法再使用此第三方账号登录当前账号。"
      busy={removeTask.busy}
    >
      <TaskNotice task={removeTask} />
      {data && !data.canUnlink && (
        <Notice kind="error">至少需要保留一种登录方式，请先设置密码、通行密钥或其他第三方账号后再解绑。</Notice>
      )}
      <div className="form-actions">
        <button type="button" className="small-button" disabled={removeTask.busy} onClick={closeRemove}>取消</button>
        <button
          type="button"
          className="danger-button"
          disabled={removeTask.busy || Boolean(data && !data.canUnlink)}
          onClick={() => removeTarget && removeTask.run(async () => {
            await api("/me/idps", { method: "DELETE", body: JSON.stringify({ idpId: removeTarget.idpId, linkedUserId: removeTarget.linkedUserId }) });
            setRemoveTarget(null);
            setStatusNotice({ kind: "success", text: `已解绑 ${removeTarget.idpName}。` });
            setRevision(value => value + 1);
          })}
        >
          {removeTask.busy ? "正在解绑…" : "确认解绑"}
        </button>
      </div>
    </Modal>
  </>;
}
