import { useCallback, useEffect, useId, useRef, useState } from "react";
import { tr, type NoticeTone } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  Drawer,
  Field,
  Notice,
  formatVortexError,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { PluginVerifyReportCard } from "./PluginVerifyReportCard.js";
import type { PluginVerifyResult, ReleaseSignature } from "./types.js";

export interface PluginInstallDrawerProps {
  open: boolean;
  reverifySeq: number;
  resetSeq: number;
  onClose: () => void;
  onRequestTrust: (pluginId: string) => void;
  onInstalled: (signature: ReleaseSignature) => void;
}

type SourceMode = "local" | "https";
type SignatureMode = "auto" | "paste";

export function PluginInstallDrawer({
  open,
  reverifySeq,
  resetSeq,
  onClose,
  onRequestTrust,
  onInstalled,
}: PluginInstallDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const sourceInputId = useId();
  const sigInputId = useId();
  const allowId = useId();

  const [sourceMode, setSourceMode] = useState<SourceMode>("local");
  const [source, setSource] = useState("");
  const [sigMode, setSigMode] = useState<SignatureMode>("auto");
  const [signaturePath, setSignaturePath] = useState("");
  const [signatureJson, setSignatureJson] = useState("");
  const [allowAdapter, setAllowAdapter] = useState(false);

  const [report, setReport] = useState<PluginVerifyResult | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [status, setStatus] = useState<{ tone: NoticeTone; title?: string; text: string } | null>(null);

  const canPickFile = typeof bridge?.chooseFile === "function";
  const lastReverifyRef = useRef(reverifySeq);
  const lastResetRef = useRef(resetSeq);
  const verifySeqRef = useRef(0);

  const invalidateReport = () => {
    verifySeqRef.current += 1;
    setReport(null);
    setStatus(null);
    setAllowAdapter(false);
    setVerifying(false);
  };

  const resetAll = useCallback(() => {
    verifySeqRef.current += 1;
    setSourceMode("local");
    setSource("");
    setSigMode("auto");
    setSignaturePath("");
    setSignatureJson("");
    setAllowAdapter(false);
    setReport(null);
    setStatus(null);
    setVerifying(false);
    setInstalling(false);
  }, []);

  useEffect(() => {
    if (resetSeq !== lastResetRef.current) {
      lastResetRef.current = resetSeq;
      resetAll();
    }
  }, [resetSeq, resetAll]);

  const handleClose = () => {
    resetAll();
    onClose();
  };

  const runVerify = useCallback(async () => {
    if (!bridge) return;
    const trimmedSource = source.trim();
    if (!trimmedSource) {
      setStatus({
        tone: "warn",
        text: sourceMode === "local"
          ? tr("sky.install.needLocal", "请先选择或填写本地 .tar.gz 安装包路径。")
          : tr("sky.install.needHttps", "请先填写 HTTPS 安装包链接。"),
      });
      return;
    }

    let parsedInline: unknown;
    if (sigMode === "paste" && signatureJson.trim()) {
      try {
        parsedInline = JSON.parse(signatureJson);
      } catch {
        setReport(null);
        setStatus({
          tone: "error",
          title: tr("sky.install.invalidSigTitle", "签名 JSON 格式无效"),
          text: tr("sky.install.invalidSigText", "请检查粘贴的 .signature.json 是否为合法 JSON 对象。"),
        });
        return;
      }
    }

    const reqId = ++verifySeqRef.current;
    setVerifying(true);
    setStatus(null);
    try {
      const result = await bridge.invoke<PluginVerifyResult>("throne.plugins.verify", {
        source: trimmedSource,
        ...(parsedInline !== undefined ? { signature: parsedInline } : {}),
        ...(sigMode === "auto" && signaturePath.trim() ? { signaturePath: signaturePath.trim() } : {}),
      });
      if (reqId !== verifySeqRef.current) return;
      setReport(result);
    } catch (error) {
      if (reqId !== verifySeqRef.current) return;
      setReport(null);
      setStatus({
        tone: "error",
        title: tr("sky.install.verifyFailed", "签名预检失败"),
        text: formatVortexError(error),
      });
    } finally {
      if (reqId === verifySeqRef.current) setVerifying(false);
    }
  }, [bridge, source, sourceMode, sigMode, signaturePath, signatureJson]);

  useEffect(() => {
    if (reverifySeq !== lastReverifyRef.current) {
      lastReverifyRef.current = reverifySeq;
      if (open && source.trim()) void runVerify();
    }
  }, [reverifySeq, open, source, runVerify]);

  const pickArchive = async () => {
    if (!bridge?.chooseFile) return;
    const files = await bridge
      .chooseFile({
        title: tr("sky.install.pickArchiveTitle", "选择插件发布包 (.tar.gz)"),
        filters: [{ name: "Plugin Archive", extensions: ["gz", "tgz"] }],
      })
      .catch(() => null);
    if (files?.[0]) {
      setSource(files[0]);
      setSignaturePath("");
      invalidateReport();
    }
  };

  const pickSignatureFile = async () => {
    if (!bridge?.chooseFile) return;
    const files = await bridge
      .chooseFile({
        title: tr("sky.install.pickSigTitle", "选择签名声明文件 (.signature.json)"),
        filters: [{ name: "Signature JSON", extensions: ["json"] }],
      })
      .catch(() => null);
    if (files?.[0]) {
      setSigMode("auto");
      setSignaturePath(files[0]);
      invalidateReport();
    }
  };

  const handleInstall = async () => {
    if (!bridge || !report?.ok || !report.signature) return;
    setInstalling(true);
    setStatus(null);
    try {
      await bridge.invoke("throne.plugins.install", {
        source: source.trim(),
        signature: report.signature,
        allowAdapter: report.isOfficial ? false : allowAdapter,
      });
      const installedSig = report.signature;
      resetAll();
      onInstalled(installedSig);
    } catch (error) {
      setStatus({
        tone: "error",
        title: tr("sky.install.failedTitle", "安装或升级失败"),
        text: formatVortexError(error),
      });
    } finally {
      setInstalling(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={handleClose}
      form
      eyebrow={tr("sky.install.eyebrow", "插件分发 · 签名校验")}
      title={tr("sky.install.title", "安装 / 升级签名插件")}
    >
      <div className="hikoo-drawer-body">
        <div className="hikoo-mode-switch paper-chips" role="group" aria-label={tr("sky.install.sourceGroupAria", "安装包来源")}>
          <button
            type="button"
            className="paper-chip"
            aria-pressed={sourceMode === "local"}
            onClick={() => {
              setSourceMode("local");
              setSource("");
              setSignaturePath("");
              invalidateReport();
            }}
          >
            {tr("sky.install.sourceLocal", "本地发布包 (.tar.gz)")}
          </button>
          <button
            type="button"
            className="paper-chip"
            aria-pressed={sourceMode === "https"}
            onClick={() => {
              setSourceMode("https");
              setSource("");
              setSignaturePath("");
              setSigMode("paste");
              invalidateReport();
            }}
          >
            {tr("sky.install.sourceHttps", "HTTPS 链接")}
          </button>
        </div>

        <Field
          label={sourceMode === "local" ? tr("sky.install.localLabel", "安装包路径") : tr("sky.install.httpsLabel", "HTTPS 安装包地址")}
          htmlFor={sourceInputId}
          required
          hint={sourceMode === "local" ? tr("sky.install.localHint", "") : tr("sky.install.httpsHint", "")}
        >
          <div className="hikoo-file-row">
            <input
              id={sourceInputId}
              className="sp-input sp-input--mono"
              value={source}
              placeholder={
                sourceMode === "local"
                  ? "/path/to/plugin-1.0.0-any.tar.gz"
                  : "https://github.com/.../plugin-1.0.0-any.tar.gz"
              }
              onChange={(event) => {
                setSource(event.target.value);
                invalidateReport();
              }}
            />
            {sourceMode === "local" && canPickFile && (
              <Button size="small" onClick={() => void pickArchive()}>
                {tr("sky.install.browse", "选择文件")}
              </Button>
            )}
          </div>
        </Field>

        <Field
          label={tr("sky.install.sigLabel", "签名声明 (.signature.json)")}
          htmlFor={sigInputId}
          hint={
            sigMode === "auto"
              ? signaturePath
                ? tr("sky.install.sigHintFile", "")
                : sourceMode === "local"
                  ? tr("sky.install.sigHintAutoLocal", "")
                  : tr("sky.install.sigHintAutoHttps", "")
              : tr("sky.install.sigHintPaste", "")
          }
        >
          <div className="hikoo-sig-actions">
            {canPickFile && (
              <Button size="small" variant="quiet" onClick={() => void pickSignatureFile()}>
                {tr("sky.install.chooseSig", "选择 .signature.json")}
              </Button>
            )}
            <Button
              size="small"
              variant="quiet"
              onClick={() => {
                setSigMode((prev) => (prev === "paste" ? "auto" : "paste"));
                invalidateReport();
              }}
            >
              {sigMode === "paste"
                ? tr("sky.install.useFile", "改用文件 / 自动探测")
                : tr("sky.install.pasteJson", "手动粘贴 JSON")}
            </Button>
          </div>
          {sigMode === "paste" ? (
            <textarea
              id={sigInputId}
              className="sp-input sp-input--mono hikoo-textarea"
              rows={5}
              value={signatureJson}
              placeholder='{"pluginId":"...","version":"...","target":"any","sha256":"...","signature":"..."}'
              onChange={(event) => {
                setSignatureJson(event.target.value);
                invalidateReport();
              }}
            />
          ) : (
            <input
              id={sigInputId}
              className="sp-input sp-input--mono"
              value={signaturePath}
              placeholder={
                sourceMode === "local"
                  ? tr("sky.install.sigPlaceholderLocal", "自动探测同目录 .signature.json（可选手动指定）")
                  : tr("sky.install.sigPlaceholderHttps", "选择或填写本地 .signature.json 路径")
              }
              onChange={(event) => {
                setSignaturePath(event.target.value);
                invalidateReport();
              }}
            />
          )}
        </Field>

        <div className="hikoo-verify-bar">
          <Button size="small" busy={verifying} disabled={!source.trim() || installing} onClick={() => void runVerify()}>
            {tr("sky.install.verifyBtn", "执行签名校验")}
          </Button>
        </div>

        {report && <PluginVerifyReportCard report={report} onRequestTrust={onRequestTrust} />}

        {report?.signature && report.isOfficial === false && (
          <label className="hikoo-checkbox-row" htmlFor={allowId}>
            <input
              id={allowId}
              type="checkbox"
              checked={allowAdapter}
              onChange={(event) => setAllowAdapter(event.target.checked)}
            />
            <span>{tr("sky.install.allowAdapter", "")}</span>
          </label>
        )}

        {status && (
          <div className="hikoo-drawer-status" aria-live="polite">
            <Notice tone={status.tone} title={status.title} text={status.text} />
          </div>
        )}

        <div className="sp-form-actions">
          <Button size="small" disabled={installing} onClick={handleClose}>
            {tr("shared.action.close", "关闭")}
          </Button>
          <Button
            size="small"
            variant="primary"
            disabled={!report?.ok || !report.signature || verifying}
            busy={installing}
            onClick={() => void handleInstall()}
          >
            {report?.action === "upgrade"
              ? tr("sky.install.confirmUpgrade", "确认升级")
              : tr("sky.install.confirmInstall", "确认安装")}
          </Button>
        </div>
      </div>
    </Drawer>
  );
}
