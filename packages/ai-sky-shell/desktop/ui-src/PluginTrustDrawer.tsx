import { useEffect, useId, useState, type FormEvent } from "react";
import { tr, type NoticeTone } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  ConfirmDialog,
  Drawer,
  EmptyState,
  Field,
  Notice,
  StatusBadge,
  formatVortexError,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { formatFingerprint, type PluginInventory } from "./types.js";

export interface PluginTrustDrawerProps {
  open: boolean;
  inventory: PluginInventory | null;
  initialPluginId?: string;
  returnToInstall?: boolean;
  onClose: () => void;
  onChanged: (trustedPluginId?: string) => void;
}

const OFFICIAL_PREFIX = /^(hikoo|vortex)(\.|$)/;

export function PluginTrustDrawer({
  open,
  inventory,
  initialPluginId,
  returnToInstall = false,
  onClose,
  onChanged,
}: PluginTrustDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const pluginIdInput = useId();
  const pemInput = useId();

  const [pluginId, setPluginId] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [publicKeyPath, setPublicKeyPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [status, setStatus] = useState<{ tone: NoticeTone; text: string } | null>(null);

  const canPickFile = typeof bridge?.chooseFile === "function";

  useEffect(() => {
    if (!open) {
      setPluginId("");
      setPublicKey("");
      setPublicKeyPath("");
      setStatus(null);
      setRemovingId(null);
      return;
    }
    if (initialPluginId) setPluginId(initialPluginId);
    setStatus(null);
  }, [open, initialPluginId]);

  const pickKeyFile = async () => {
    if (!bridge?.chooseFile) return;
    const files = await bridge
      .chooseFile({
        title: tr("sky.trust.pickKeyTitle", "选择 Ed25519 公钥文件 (.pem)"),
        filters: [{ name: "PEM Public Key", extensions: ["pem", "pub"] }],
      })
      .catch(() => null);
    if (files?.[0]) {
      setPublicKeyPath(files[0]);
      setPublicKey("");
      setStatus(null);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!bridge) return;
    const id = pluginId.trim();
    if (!id) return;
    if (OFFICIAL_PREFIX.test(id)) {
      setStatus({
        tone: "error",
        text: tr("sky.trust.officialReadonlyErr", ""),
      });
      return;
    }
    if (!publicKey.trim() && !publicKeyPath.trim()) {
      setStatus({
        tone: "warn",
        text: tr("sky.trust.needKey", "请粘贴 Ed25519 PEM 公钥或导入 .pem 文件。"),
      });
      return;
    }
    setSaving(true);
    setStatus(null);
    try {
      await bridge.invoke("throne.plugins.trust", {
        id,
        ...(publicKeyPath.trim() ? { publicKeyPath: publicKeyPath.trim() } : { publicKey: publicKey.trim() }),
      });
      setPluginId("");
      setPublicKey("");
      setPublicKeyPath("");
      setStatus({
        tone: "ok",
        text: tr("sky.trust.trustedOk", "已信任 {id} 的发布者公钥。", { id }),
      });
      onChanged(id);
    } catch (error) {
      setStatus({
        tone: "error",
        text: formatVortexError(error),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleUntrust = async () => {
    if (!bridge || !removingId) return;
    const id = removingId;
    setRemoving(true);
    try {
      await bridge.invoke("throne.plugins.untrust", { id });
      setRemovingId(null);
      setStatus({
        tone: "ok",
        text: tr("sky.trust.untrustedOk", "已移除 {id} 的发布者公钥信任。", { id }),
      });
      onChanged();
    } catch (error) {
      setRemovingId(null);
      setStatus({
        tone: "error",
        text: formatVortexError(error),
      });
    } finally {
      setRemoving(false);
    }
  };

  const publishers = inventory?.trustedPublishers ?? [];

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        form
        eyebrow={tr("sky.trust.eyebrow", "签名信任 · Ed25519 公钥")}
        title={tr("sky.trust.title", "发布者公钥管理")}
      >
        <div className="hikoo-drawer-body">
          <div className="hikoo-target-card">
            <div className="hikoo-secret-row-head">
              <span className="sp-field-label">{tr("sky.trust.officialCardTitle", "官方发布者公钥（只读）")}</span>
              {!inventory ? (
                <StatusBadge tone="waiting">{tr("sky.trust.invUnavailable", "无法读取台账")}</StatusBadge>
              ) : inventory.officialKeyConfigured ? (
                <StatusBadge tone="ok">{tr("sky.trust.embedded", "已随应用内置")}</StatusBadge>
              ) : (
                <StatusBadge tone="waiting">{tr("sky.trust.notEmbedded", "未内置")}</StatusBadge>
              )}
            </div>
            <p className={inventory?.officialKeyConfigured ? "hikoo-plugin-desc sp-selectable" : "hikoo-plugin-desc"}>
              {!inventory
                ? tr("sky.trust.returnRefresh", "请返回插件管理页刷新台账。")
                : inventory.officialKeyConfigured
                  ? tr("sky.trust.fingerprint", "指纹：{value}", { value: formatFingerprint(inventory.officialKeyFingerprint) })
                  : tr("sky.trust.devNoKey", "")}
            </p>
          </div>

          <section className="hikoo-trust-section">
            <h3 className="sp-field-label">
              {tr("sky.trust.thirdPartyHeading", "已信任的第三方发布者")}
              {inventory && ` (${publishers.length})`}
            </h3>
            {!inventory ? (
              <EmptyState inline text={tr("sky.trust.cannotLoad", "无法读取已信任的发布者。")} />
            ) : publishers.length ? (
              <div className="hikoo-version-list">
                {publishers.map((pub) => (
                  <div className="hikoo-version-row" key={pub.pluginId}>
                    <div className="hikoo-version-info">
                      <span className="sp-mono strong">{pub.pluginId}</span>
                      <span className="sp-mono hikoo-version-sha">{formatFingerprint(pub.fingerprint)}</span>
                    </div>
                    <div className="hikoo-version-end">
                      <Button size="small" variant="danger" onClick={() => setRemovingId(pub.pluginId)}>
                        {tr("sky.trust.untrust", "移除信任")}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState inline text={tr("sky.trust.emptyThirdParty", "尚未登记第三方发布者公钥。")} />
            )}
          </section>

          <form className="sp-form" onSubmit={(event) => void handleSubmit(event)}>
            <h3 className="sp-field-label">{tr("sky.trust.addHeading", "新增第三方发布者公钥")}</h3>
            <Field label={tr("sky.plugins.fieldId", "插件 ID")} htmlFor={pluginIdInput} required>
              <input
                id={pluginIdInput}
                className="sp-input sp-input--mono"
                value={pluginId}
                placeholder="acme.my-plugin"
                required
                onChange={(event) => setPluginId(event.target.value)}
              />
            </Field>

            <Field label={tr("sky.trust.pemLabel", "Ed25519 公钥（PEM 文本或 .pem 文件）")} htmlFor={pemInput} required>
              {canPickFile && (
                <div className="hikoo-sig-actions">
                  <Button size="small" variant="quiet" onClick={() => void pickKeyFile()}>
                    {tr("sky.trust.importPem", "导入 .pem 公钥文件")}
                  </Button>
                  {publicKeyPath && (
                    <Button size="small" variant="quiet" onClick={() => setPublicKeyPath("")}>
                      {tr("sky.trust.clearFile", "清除文件")}
                    </Button>
                  )}
                </div>
              )}
              {publicKeyPath ? (
                <input className="sp-input sp-input--mono" value={publicKeyPath} readOnly />
              ) : (
                <textarea
                  id={pemInput}
                  className="sp-input sp-input--mono hikoo-textarea"
                  rows={4}
                  value={publicKey}
                  placeholder={"-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"}
                  onChange={(event) => setPublicKey(event.target.value)}
                />
              )}
            </Field>

            {status && (
              <div className="hikoo-drawer-status" aria-live="polite">
                <Notice tone={status.tone} text={status.text} />
              </div>
            )}

            <div className="sp-form-actions">
              <Button size="small" disabled={saving} onClick={onClose}>
                {returnToInstall ? tr("sky.trust.backToInstall", "返回安装") : tr("shared.action.close", "关闭")}
              </Button>
              <Button
                type="submit"
                size="small"
                variant="primary"
                disabled={!pluginId.trim() || (!publicKey.trim() && !publicKeyPath.trim())}
                busy={saving}
              >
                {returnToInstall ? tr("sky.trust.trustAndReverify", "保存并返回校验") : tr("sky.trust.saveKey", "保存信任公钥")}
              </Button>
            </div>
          </form>
        </div>
      </Drawer>

      <ConfirmDialog
        open={Boolean(removingId)}
        danger
        title={tr("sky.trust.confirmUntrustTitle", "确认移除发布者信任？")}
        text={removingId ? tr("sky.trust.confirmUntrustText", "", { id: removingId }) : ""}
        confirmLabel={tr("sky.trust.confirmUntrustBtn", "确认移除")}
        busy={removing}
        onConfirm={() => void handleUntrust()}
        onCancel={() => setRemovingId(null)}
      />
    </>
  );
}
