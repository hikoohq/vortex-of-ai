import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isValidHikooId, OFFICIAL_MARKET_CATEGORIES } from "@hikoo-core/ai-law-contracts";
import { validateHikooIdInput } from "../hikoo-id.js";
import { tr } from "../i18n.js";
import { sound } from "../sound.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button, Notice } from "./controls.js";
import { formatMarketCategoryLabel, normalizeTokenList, TokenListInput, UserTagEditor } from "./dual-tag-fields.js";
import { formatVortexError } from "./errors.js";
import { Field, focusFormField } from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";
import { ResourceIdField } from "./resource-id-field.js";
import { Drawer } from "./surfaces.js";

const EMPTY_STRINGS: readonly string[] = [];

export function suggestUniqueLocalId(baseId: string, existingIds: readonly string[]): string {
  const clean = baseId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 64);
  const seed = isValidHikooId(clean) ? clean : "market-item";
  const taken = new Set(existingIds.map((id) => id.trim()));
  if (!taken.has(seed)) return seed;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${seed.slice(0, 64 - suffix.length).replace(/-+$/, "") || "item"}${suffix}`;
    if (isValidHikooId(candidate) && !taken.has(candidate)) return candidate;
  }
  return seed;
}

export interface DownloadCategoryResult {
  userTags: string[];
  localId?: string;
}

export type DownloadMarketResult = DownloadCategoryResult;

export interface DownloadCategoryDialogProps {
  open: boolean;
  onClose: () => void;
  onExited?: () => void;
  itemTitle: string;
  itemKindLabel: string;
  marketCategories?: readonly string[];
  version?: string;
  sourceLabel?: string;
  existingUserTags?: readonly string[];
  defaultUserTags?: readonly string[];
  localIdSuggestion?: string;
  existingIds?: readonly string[];
  allowRenameId?: boolean;
  confirmLabel?: string;
  fixed?: boolean;
  /** Optional domain-specific fields (e.g. Harness selector, Gateway protocol, Secretary identity). */
  children?: ReactNode;
  onConfirm: (result: DownloadCategoryResult) => Promise<void> | void;
}

export type DownloadMarketDialogProps = DownloadCategoryDialogProps;

/**
 * Shared drawer invoked when downloading/forking a market item into local space.
 * Lets the user attach private local userTags (or leave untagged) and resolve duplicate
 * local IDs while keeping upstream market categories strictly read-only.
 */
export function DownloadCategoryDialog({
  open,
  onClose,
  onExited,
  itemTitle,
  itemKindLabel,
  marketCategories = EMPTY_STRINGS,
  version,
  sourceLabel,
  existingUserTags = EMPTY_STRINGS,
  defaultUserTags = EMPTY_STRINGS,
  localIdSuggestion,
  existingIds = EMPTY_STRINGS,
  allowRenameId,
  confirmLabel,
  fixed = true,
  children,
  onConfirm,
}: DownloadCategoryDialogProps) {
  useUiLocale();
  const toast = usePaperToast();
  const idFieldId = useId();
  const showIdInput = allowRenameId ?? Boolean(localIdSuggestion);
  const suggestedId = useMemo(
    () => (localIdSuggestion ? suggestUniqueLocalId(localIdSuggestion, existingIds) : ""),
    [localIdSuggestion, existingIds],
  );
  const existingSet = useMemo(() => new Set(existingIds.map((id) => id.trim())), [existingIds]);
  const cleanMarketCats = useMemo(() => normalizeTokenList(marketCategories, 16), [marketCategories]);
  const cleanSuggestions = useMemo(() => normalizeTokenList(existingUserTags, 64), [existingUserTags]);

  const [userTags, setUserTags] = useState<string[]>([]);
  const [localId, setLocalId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    setUserTags(normalizeTokenList(defaultUserTags, 32));
    setLocalId(suggestedId);
    setSubmitted(false);
    setOpenSeq((n) => n + 1);
    setSubmitting(false);
  }, [open, suggestedId, defaultUserTags]);

  const trimmedId = localId.trim();

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitted(true);
    if (showIdInput) {
      const idCheck = validateHikooIdInput(localId, { required: true, existingIds: existingSet });
      if (!idCheck.valid) {
        toast.push({ tone: "error", text: idCheck.message });
        focusFormField(idFieldId);
        return;
      }
    }
    setSubmitting(true);
    try {
      await onConfirm({
        userTags: normalizeTokenList(userTags, 32),
        ...(showIdInput && trimmedId ? { localId: trimmedId } : {}),
      });
      sound.play("stamp");
      onClose();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      onExited={onExited}
      eyebrow={tr("shared.market.downloadEyebrow", "从市场拉取为本地副本（Fork）")}
      title={tr("shared.market.downloadTitle", "下载「{title}」", { title: itemTitle })}
      form
      fixed={fixed}
    >
      <form className="sp-form sp-market-dialog-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="sp-market-meta-card">
          <div className="sp-market-meta-head">
            <span className="sp-market-kind-pill">{itemKindLabel}</span>
            <strong className="sp-market-meta-title">{itemTitle}</strong>
            {version && <span className="sp-market-source-pill">v{version.replace(/^v/i, "")}</span>}
          </div>
          <div className="sp-market-source-row">
            <span className="sp-market-meta-label">
              {sourceLabel?.trim() || tr("shared.market.officialSource", "市场")}
              {cleanMarketCats.length > 0 ? ` · ${tr("shared.tags.marketCategories", "市场分类")}` : ""}
            </span>
            {cleanMarketCats.length > 0 && (
              <span className="sp-tags">
                {cleanMarketCats.map((cat) => <span className="sp-tag sp-tag--category" key={cat}>{formatMarketCategoryLabel(cat)}</span>)}
              </span>
            )}
          </div>
        </div>

        <Notice
          tone="info"
          text={tr(
            "shared.market.downloadForkHint",
            "下载后将在本地创建独立副本，可自由修改参数与「我的标签」；上游更新时可三方 Diff 合并，保留你的本地微调。",
          )}
        />

        {showIdInput && (
          <ResourceIdField id={idFieldId} label={tr("shared.market.localIdLabel", "本地保存标识（ID）")} value={localId} onChange={setLocalId}
            existingIds={existingSet} required disabled={submitting} showEmptyError={submitted} resetKey={`dl-${openSeq}-${suggestedId}`}
            hint={tr("shared.market.localIdHint", "仅用于本机目录命名，不改变上游追踪关系。")} />
        )}

        <UserTagEditor
          itemKey={`download:${itemTitle}:${open ? "1" : "0"}`}
          label={tr("shared.market.downloadTagsLabel", "添加我的标签（选填）")}
          hint={tr(
            "shared.market.downloadTagsHint",
            "选择已有标签或直接输入新标签；留空即暂不打标，后续可随时调整。",
          )}
          placeholder={tr("shared.market.downloadTagsPlaceholder", "选择或新建我的标签（留空即暂不打标）…")}
          userTags={userTags}
          suggestions={cleanSuggestions}
          presets={cleanSuggestions.slice(0, 8)}
          maxItems={32}
          onChange={setUserTags}
        />

        {children && <div className="sp-market-domain-slot">{children}</div>}

        <div className="sp-form-actions">
          <Button size="small" disabled={submitting} onClick={onClose}>{tr("shared.feedback.cancel", "取消")}</Button>
          <Button size="small" variant="primary" type="submit" busy={submitting}>{confirmLabel ?? tr("shared.market.downloadConfirm", "确认下载到本地")}</Button>
        </div>
      </form>
    </Drawer>
  );
}

export const DownloadMarketDialog = DownloadCategoryDialog;

export interface PublishCategoryResult {
  marketCategories: string[];
  version?: string;
  description?: string;
  marketTags?: string[];
  outputDir?: string;
}

export interface PublishCategoryReceipt {
  savedPath?: string;
  relativePath?: string;
  fingerprint?: string;
  strippedFields?: readonly string[];
  previewJson?: string;
  catalogEntryJson?: string;
}

export interface PublishCategoryDialogProps {
  open: boolean;
  onClose: () => void;
  onExited?: () => void;
  itemTitle: string;
  itemKindLabel: string;
  officialCategories?: readonly string[];
  initialMarketCategories?: readonly string[];
  existingUserTags?: readonly string[];
  initialVersion?: string;
  initialDescription?: string;
  initialMarketTags?: readonly string[];
  defaultOutputDir?: string;
  showOutputDir?: boolean;
  strippedItems?: readonly string[];
  confirmLabel?: string;
  fixed?: boolean;
  /** Optional domain-specific publish controls. */
  children?: ReactNode;
  /** Return void to close immediately, or return a PublishCategoryReceipt to display an in-drawer preview/receipt. */
  onConfirm: (
    result: PublishCategoryResult,
  ) => Promise<PublishCategoryReceipt | void> | PublishCategoryReceipt | void;
}

/**
 * Shared drawer invoked ONLY when exporting/packaging a resource for Market of AI.
 * Strictly separates market shelf classification from private userTags and honestly describes
 * offline sanitized package export (no centralized cloud backend).
 */
export function PublishCategoryDialog({
  open,
  onClose,
  onExited,
  itemTitle,
  itemKindLabel,
  officialCategories = OFFICIAL_MARKET_CATEGORIES,
  initialMarketCategories = EMPTY_STRINGS,
  existingUserTags = EMPTY_STRINGS,
  initialVersion = "1.0.0",
  initialDescription = "",
  initialMarketTags = EMPTY_STRINGS,
  defaultOutputDir = "",
  showOutputDir = true,
  strippedItems,
  confirmLabel,
  fixed = true,
  children,
  onConfirm,
}: PublishCategoryDialogProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const catId = useId();
  const catMsgId = `${catId}-msg`;
  const versionId = useId();
  const descId = useId();
  const tagsId = useId();
  const dirId = useId();
  const resolvedStrippedItems = strippedItems ?? [
    tr("shared.market.publishStripUserTags", "我的标签（userTags）"),
    tr("shared.market.publishStripForkHeader", "本地 Fork 追踪头（x-hikoo-market）"),
    tr("shared.market.publishStripVaultSecrets", "全部 Vault 密钥、API Key 与敏感凭据"),
  ];

  const [marketCategories, setMarketCategories] = useState<string[]>([]);
  const [version, setVersion] = useState(initialVersion);
  const [description, setDescription] = useState(initialDescription);
  const [marketTags, setMarketTags] = useState<string[]>([]);
  const [outputDir, setOutputDir] = useState(defaultOutputDir);
  const [submitting, setSubmitting] = useState(false);
  const [catError, setCatError] = useState<string | undefined>(undefined);
  const [versionError, setVersionError] = useState<string | undefined>(undefined);
  const [receipt, setReceipt] = useState<PublishCategoryReceipt | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const wasOpenRef = useRef(false);

  const officialSet = useMemo(() => new Set(officialCategories), [officialCategories]);
  const cleanUserTagSuggestions = useMemo(() => normalizeTokenList(existingUserTags, 32), [existingUserTags]);

  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    const initialCats = normalizeTokenList(initialMarketCategories, 16);
    const matchedFromUser = initialCats.length === 0
      ? cleanUserTagSuggestions.filter((t) => officialSet.has(t))
      : [];
    setMarketCategories(initialCats.length > 0 ? initialCats : matchedFromUser);
    setVersion(initialVersion || "1.0.0");
    setDescription(initialDescription || "");
    setMarketTags(normalizeTokenList(initialMarketTags, 16));
    setOutputDir(defaultOutputDir || "");
    setCatError(undefined);
    setVersionError(undefined);
    setSubmitting(false);
    setReceipt(null);
    setCopiedKey("");
  }, [open, initialMarketCategories, initialVersion, initialDescription, initialMarketTags, defaultOutputDir, cleanUserTagSuggestions, officialSet]);

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
    } catch {
      toast.push({ tone: "error", text: tr("shared.market.copyFailed", "无法写入剪贴板，请手动选中复制。") });
    }
  };

  const handleChooseDir = async () => {
    if (!bridge?.chooseDirectory || submitting) return;
    try {
      const picked = await bridge.chooseDirectory({
        title: tr("shared.market.chooseExportDir", "选择脱敏市场发布包导出目录"),
        defaultPath: outputDir || undefined,
        createDirectory: true,
      });
      if (picked) setOutputDir(picked);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    }
  };

  const availableUserTagPresets = useMemo(
    () => cleanUserTagSuggestions.filter((t) => !marketTags.includes(t)),
    [cleanUserTagSuggestions, marketTags],
  );

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setCatError(undefined);
    setVersionError(undefined);
    const cleanCats = normalizeTokenList(marketCategories, 16);
    if (cleanCats.length === 0) {
      const msg = tr("shared.market.publishCategoryRequired", "请至少选择 1 项市场分类。");
      setCatError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(catId);
      return;
    }
    const invalidCats = cleanCats.filter((cat) => !officialSet.has(cat));
    if (invalidCats.length > 0) {
      const msg = tr("shared.market.publishCategoryInvalid", "市场分类仅支持官方选项，请移除：{items}", {
        items: invalidCats.join("、"),
      });
      setCatError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(catId);
      return;
    }
    const cleanVersion = version.trim();
    if (cleanVersion && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(cleanVersion)) {
      const msg = tr("shared.market.publishVersionInvalid", "版本号请使用语义化格式（如 1.0.0）。");
      setVersionError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(versionId);
      return;
    }
    setSubmitting(true);
    try {
      const cleanTags = normalizeTokenList(marketTags, 16);
      const outcome = await onConfirm({
        marketCategories: cleanCats,
        ...(cleanVersion ? { version: cleanVersion } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(cleanTags.length > 0 ? { marketTags: cleanTags } : {}),
        ...(showOutputDir && outputDir.trim() ? { outputDir: outputDir.trim() } : {}),
      });
      sound.play("stamp");
      if (outcome && typeof outcome === "object") {
        setReceipt(outcome);
        setCopiedKey("");
      } else {
        onClose();
      }
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      onExited={onExited}
      eyebrow={tr("shared.market.publishEyebrow", "导出脱敏市场发布包 · 无中心云上传")}
      title={tr("shared.market.publishTitle", "发布「{title}」到市场", { title: itemTitle })}
      form
      fixed={fixed}
    >
      {receipt ? (
        <div className="sp-form sp-market-dialog-form sp-publish-receipt">
          <Notice
            tone="ok"
            title={
              receipt.savedPath
                ? tr("shared.market.publishSavedTitle", "已导出脱敏市场发布包")
                : tr("shared.market.publishPreviewTitle", "已生成脱敏市场发布包预览")
            }
            text={
              receipt.savedPath
                ? tr("shared.market.publishSavedPath", "已写入本地路径：{path}", { path: receipt.savedPath })
                : tr("shared.market.publishPreviewNote", "未指定导出目录，以下脱敏内容仅用于预览与复制，未写入本地磁盘。")
            }
          >
            {(receipt.relativePath || receipt.fingerprint || (receipt.strippedFields?.length ?? 0) > 0) && (
              <ul className="sp-publish-strip-list">
                {receipt.relativePath && (
                  <li>{tr("shared.market.receiptRelPath", "市场相对路径：{path}", { path: receipt.relativePath })}</li>
                )}
                {receipt.fingerprint && (
                  <li>{tr("shared.market.receiptFingerprint", "包指纹：{fp}", { fp: receipt.fingerprint.slice(0, 16) })}</li>
                )}
                {receipt.strippedFields && receipt.strippedFields.length > 0 && (
                  <li>
                    {tr("shared.market.receiptStripped", "本次自动剥离：{fields}", {
                      fields: receipt.strippedFields.join("、"),
                    })}
                  </li>
                )}
              </ul>
            )}
          </Notice>

          {receipt.catalogEntryJson && (
            <section className="sp-publish-preview-block">
              <div className="sp-publish-preview-head">
                <strong>{tr("shared.market.receiptCatalogEntry", "市场索引片段（catalog/index.json）")}</strong>
                <Button size="small" variant="quiet" onClick={() => void handleCopyText("catalog", receipt.catalogEntryJson!)}>
                  {copiedKey === "catalog" ? tr("shared.feedback.copied", "已复制") : tr("shared.feedback.copy", "复制")}
                </Button>
              </div>
              <pre className="sp-merge-code sp-merge-code--compact">{receipt.catalogEntryJson}</pre>
            </section>
          )}

          {receipt.previewJson && (
            <section className="sp-publish-preview-block">
              <div className="sp-publish-preview-head">
                <strong>{tr("shared.market.receiptPayload", "脱敏发布包内容")}</strong>
                <Button size="small" variant="quiet" onClick={() => void handleCopyText("payload", receipt.previewJson!)}>
                  {copiedKey === "payload" ? tr("shared.feedback.copied", "已复制") : tr("shared.feedback.copy", "复制")}
                </Button>
              </div>
              <pre className="sp-merge-code sp-merge-code--compact sp-publish-preview-code">{receipt.previewJson}</pre>
            </section>
          )}

          <div className="sp-form-actions">
            <Button size="small" onClick={() => setReceipt(null)}>
              {tr("shared.market.publishBackToEdit", "返回调整")}
            </Button>
            <Button size="small" variant="primary" onClick={onClose}>
              {tr("shared.feedback.done", "完成")}
            </Button>
          </div>
        </div>
      ) : (
        <form className="sp-form sp-market-dialog-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="sp-market-meta-card">
            <div className="sp-market-meta-head">
              <span className="sp-market-kind-pill">{itemKindLabel}</span>
              <strong className="sp-market-meta-title">{itemTitle}</strong>
            </div>
            <p className="sp-market-meta-label">
              {tr("shared.market.publishOfflineNote", "本操作生成可提交至市场仓库的脱敏发布包及索引片段，不联网上传个人数据。")}
            </p>
          </div>

          <Notice
            tone="info"
            title={tr("shared.market.publishStripTitle", "导出前将自动剥离以下本机私密信息")}
          >
            <ul className="sp-publish-strip-list">
              {resolvedStrippedItems.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </Notice>

          <Field
            label={tr("shared.market.publishCategoryLabel", "市场分类")}
            required
            htmlFor={catId}
            messageId={catMsgId}
            reserveMessageSlot={2}
            error={catError}
            hint={tr("shared.market.publishCategoryHint", "仅用于市场分类浏览，不影响你本机的「我的标签」。")}
          >
            <TokenListInput
              id={catId}
              values={marketCategories}
              options={officialCategories}
              presets={officialCategories}
              maxQuickPresets={Math.max(16, officialCategories.length)}
              allowCustom={false}
              invalid={Boolean(catError)}
              ariaDescribedBy={catMsgId}
              formatLabel={formatMarketCategoryLabel}
              onChange={(next) => { setMarketCategories(next); if (catError) setCatError(undefined); }}
              placeholder={tr("shared.market.publishCategoryPlaceholder", "选择官方货架分类（至少 1 项）…")}
              ariaLabel={tr("shared.market.publishCategoryLabel", "市场分类")}
              maxItems={16}
              disabled={submitting}
              tone="category"
            />
          </Field>

        <div className="sp-form-row">
          <Field label={tr("shared.market.publishVersionLabel", "发布版本号")} htmlFor={versionId} reserveMessageSlot={2} error={versionError}>
            <input id={versionId} className="sp-input" value={version} placeholder="1.0.0" disabled={submitting}
              aria-invalid={Boolean(versionError) || undefined}
              onChange={(e) => { setVersion(e.target.value); if (versionError) setVersionError(undefined); }} />
          </Field>
          <Field label={tr("shared.market.publishDescLabel", "对外简介（选填）")} htmlFor={descId}>
            <input id={descId} className="sp-input" value={description} maxLength={240} disabled={submitting}
              placeholder={tr("shared.market.publishDescPlaceholder", "写给其他用户看：适合做什么、有哪些核心特点")}
              onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>

        <Field
          label={tr("shared.market.publishTagsLabel", "公开检索关键词（选填）")}
          htmlFor={tagsId}
          hint={tr("shared.market.publishTagsHint", "仅供他人搜索；默认不自动带入本机「我的标签」以防泄露私密信息，如需公开可一键点选。")}
        >
          <TokenListInput
            id={tagsId}
            values={marketTags}
            options={cleanUserTagSuggestions}
            presets={availableUserTagPresets}
            maxQuickPresets={12}
            onChange={setMarketTags}
            placeholder={tr("shared.market.publishTagsPlaceholder", "输入公开关键词或点选下方我的标签…")}
            ariaLabel={tr("shared.market.publishTagsLabel", "公开检索关键词")}
            maxItems={16}
            disabled={submitting}
            tone="category"
          />
        </Field>

        {showOutputDir && (
          <details className="market-meta-disclosure" open={Boolean(outputDir.trim()) || undefined}>
            <summary>{tr("shared.market.publishDirDisclosure", "高级：同步写入本地导出目录（默认仅预览脱敏内容）")}</summary>
            <Field
              label={tr("shared.market.publishDirLabel", "导出目录（选填）")}
              htmlFor={dirId}
              hint={tr("shared.market.publishDirHint", "可指向本地 market-of-ai 仓库目录或任意空目录以生成发布包；留空则仅生成脱敏预览。")}
            >
              <div className="sp-token-input-row">
                <input
                  id={dirId}
                  className="sp-input"
                  value={outputDir}
                  placeholder={tr("shared.form.noDirectory", "还没有选择文件夹")}
                  disabled={submitting}
                  onChange={(e) => setOutputDir(e.target.value)}
                />
                {bridge?.chooseDirectory && (
                  <Button size="small" disabled={submitting} onClick={() => void handleChooseDir()}>
                    {tr("shared.market.chooseDirButton", "选择目录")}
                  </Button>
                )}
              </div>
            </Field>
          </details>
        )}

        {children && <div className="sp-market-domain-slot">{children}</div>}

        <div className="sp-form-actions">
          <Button size="small" disabled={submitting} onClick={onClose}>
            {tr("shared.feedback.cancel", "取消")}
          </Button>
          <Button
            size="small"
            variant="primary"
            type="submit"
            busy={submitting}
          >
            {confirmLabel ?? (outputDir.trim()
              ? tr("shared.market.publishConfirm", "导出脱敏市场发布包")
              : tr("shared.market.publishPreviewButton", "预览脱敏内容"))}
          </Button>
        </div>
      </form>
      )}
    </Drawer>
  );
}
