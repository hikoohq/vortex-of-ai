import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import {
  type WorkspaceServiceProtocol,
  type WorkspaceServiceSpec,
} from "@hikoo-core/ai-law-contracts";
import { validateHikooIdInput } from "../../hikoo-id.js";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button } from "../controls.js";
import { Field, focusFormField } from "../inputs.js";
import { PaperSelect, type PaperSelectOption } from "../paper-select.js";
import { usePaperToast } from "../paper-toast.js";
import { ResourceIdField } from "../resource-id-field.js";
import { LightDialog } from "../surfaces.js";
import {
  buildServiceSpecFromForm,
  formatCommandDisplay,
  formatEnvLines,
  hasMultilineEnvValue,
  isValidRelativeWorkspaceCwd,
  isValidServiceEnvKey,
  parseEnvLines,
  parsePortNumber,
  validateHealthPathInput,
  validateUrlTemplateInput,
} from "./types.js";

export interface ServiceFormModalProps {
  open: boolean;
  initialSpec: WorkspaceServiceSpec | null;
  existingIds: readonly string[];
  saving: boolean;
  submitError?: string | null;
  onDirtyChange?: (dirty: boolean) => void;
  onSubmit: (spec: WorkspaceServiceSpec) => Promise<void> | void;
  onClose: () => void;
}

interface FormDraft {
  name: string;
  id: string;
  idTouched: boolean;
  commandText: string;
  cwd: string;
  protocol: WorkspaceServiceProtocol;
  preferredText: string;
  envVar: string;
  healthPath: string;
  urlTemplate: string;
  envText: string;
  autoStart: boolean;
}

interface FormErrors {
  name?: string;
  id?: string;
  command?: string;
  cwd?: string;
  preferred?: string;
  envVar?: string;
  healthPath?: string;
  urlTemplate?: string;
  env?: string;
}

function makeInitialDraft(spec: WorkspaceServiceSpec | null): FormDraft {
  if (!spec) {
    return {
      name: "",
      id: "",
      idTouched: false,
      commandText: "",
      cwd: "",
      protocol: "http",
      preferredText: "",
      envVar: "PORT",
      healthPath: "",
      urlTemplate: "",
      envText: "",
      autoStart: false,
    };
  }
  return {
    name: spec.name,
    id: spec.id,
    idTouched: true,
    commandText: formatCommandDisplay(spec.command),
    cwd: spec.cwd ?? "",
    protocol: spec.port?.protocol ?? "http",
    preferredText: spec.port?.preferred !== undefined ? String(spec.port.preferred) : "",
    envVar: spec.port?.envVar ?? "PORT",
    healthPath: spec.healthPath ?? "",
    urlTemplate: spec.urlTemplate ?? "",
    envText: formatEnvLines(spec.env),
    autoStart: Boolean(spec.autoStart),
  };
}

function draftEqual(a: FormDraft, b: FormDraft): boolean {
  return (
    a.name === b.name &&
    a.id === b.id &&
    a.commandText === b.commandText &&
    a.cwd === b.cwd &&
    a.protocol === b.protocol &&
    a.preferredText === b.preferredText &&
    a.envVar === b.envVar &&
    a.healthPath === b.healthPath &&
    a.urlTemplate === b.urlTemplate &&
    a.envText === b.envText &&
    a.autoStart === b.autoStart
  );
}

const PROTOCOL_OPTIONS: readonly PaperSelectOption[] = [
  { value: "http", label: "HTTP" },
  { value: "https", label: "HTTPS" },
  { value: "tcp", label: "TCP" },
];

export function ServiceFormModal({
  open,
  initialSpec,
  existingIds,
  saving,
  submitError: _submitError,
  onDirtyChange,
  onSubmit,
  onClose,
}: ServiceFormModalProps) {
  useUiLocale();
  const toast = usePaperToast();
  const idPrefix = useId();
  const isEdit = Boolean(initialSpec);
  const [submitted, setSubmitted] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);
  const initialCommandDisplay = useMemo(
    () => (initialSpec ? formatCommandDisplay(initialSpec.command) : ""),
    [initialSpec],
  );
  const initialEnvText = useMemo(
    () => (initialSpec ? formatEnvLines(initialSpec.env) : ""),
    [initialSpec],
  );
  const hasMultilineEnv = useMemo(
    () => hasMultilineEnvValue(initialSpec?.env),
    [initialSpec],
  );
  const initialDraft = useMemo(() => makeInitialDraft(initialSpec), [initialSpec]);
  const [draft, setDraft] = useState<FormDraft>(() => initialDraft);
  const [errors, setErrors] = useState<FormErrors>({});

  useEffect(() => {
    if (!open) return;
    setDraft(makeInitialDraft(initialSpec));
    setErrors({});
    setSubmitted(false);
    setOpenSeq((n) => n + 1);
  }, [open, initialSpec]);

  const dirty = open && !draftEqual(draft, initialDraft);
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);

  const patch = (next: Partial<FormDraft>) => {
    setDraft((prev) => ({ ...prev, ...next }));
  };

  const handleNameChange = (value: string) => {
    setDraft((prev) => ({
      ...prev,
      name: value,
    }));
    if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }));
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSubmitted(true);

    const nextErrors: FormErrors = {};
    const nameTrimmed = draft.name.trim();
    if (!nameTrimmed || nameTrimmed.length > 80 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(draft.name)) {
      nextErrors.name = tr("shared.services.form.errName", "请填写 1–80 字符的单行服务名称。");
    }

    const idTrimmed = isEdit && initialSpec ? initialSpec.id : draft.id.trim();
    if (!isEdit) {
      const idCheck = validateHikooIdInput(draft.id, { required: true, existingIds });
      if (!idCheck.valid) {
        nextErrors.id = idCheck.message;
      }
    }

    const preserveArgv = Boolean(
      isEdit &&
        initialSpec &&
        Array.isArray(initialSpec.command) &&
        draft.commandText === initialCommandDisplay,
    );

    const cmdTrimmed = draft.commandText.trim();
    if (!preserveArgv && (!cmdTrimmed || cmdTrimmed.length > 2048 || cmdTrimmed.includes("\0"))) {
      nextErrors.command = tr(
        "shared.services.form.errCommand",
        "请填写非空启动命令（不超过 2048 字符）。",
      );
    }

    const cwdTrimmed = draft.cwd.trim();
    if (!isValidRelativeWorkspaceCwd(cwdTrimmed)) {
      nextErrors.cwd = tr(
        "shared.services.form.errCwd",
        "工作目录必须为工作区内的相对路径，禁止绝对路径或 .. 越界。",
      );
    }

    let preferredPort: number | null = null;
    if (draft.preferredText.trim()) {
      preferredPort = parsePortNumber(draft.preferredText);
      if (preferredPort === null) {
        nextErrors.preferred = tr(
          "shared.services.form.errPreferred",
          "偏好端口须为 1024–65535 之间的整数。",
        );
      }
    }

    const envVarTrimmed = draft.envVar.trim() || "PORT";
    if (!isValidServiceEnvKey(envVarTrimmed)) {
      nextErrors.envVar = tr(
        "shared.services.form.errEnvVar",
        "环境变量名须以字母或下划线开头，且不可使用受保护系统键。",
      );
    }

    const healthPathTrimmed = draft.healthPath.trim();
    if (draft.protocol !== "tcp" && !validateHealthPathInput(healthPathTrimmed)) {
      nextErrors.healthPath = tr(
        "shared.services.form.errHealthPath",
        "健康检查路径须以 / 开头且不含空白字符。",
      );
    }

    const urlTemplateTrimmed = draft.urlTemplate.trim();
    if (!validateUrlTemplateInput(urlTemplateTrimmed)) {
      nextErrors.urlTemplate = tr(
        "shared.services.form.errUrlTemplate",
        "URL 模板须以 http://、https:// 或 tcp:// 开头。",
      );
    }

    const preserveEnv = Boolean(
      isEdit && initialSpec?.env && draft.envText === initialEnvText,
    );
    const parsedEnv = preserveEnv ? { ok: true as const, env: initialSpec?.env } : parseEnvLines(draft.envText);
    if (!parsedEnv.ok) {
      nextErrors.env = tr(
        "shared.services.form.errEnvLine",
        "环境变量第 {line} 行格式无效或使用了受保护键，请按 KEY=VALUE 填写。",
        { line: parsedEnv.line },
      );
    }

    if (Object.values(nextErrors).some(Boolean)) {
      setErrors(nextErrors);
      const firstField: Array<[keyof FormErrors, string]> = [
        ["name", `${idPrefix}-name`],
        ["id", `${idPrefix}-id`],
        ["command", `${idPrefix}-command`],
        ["cwd", `${idPrefix}-cwd`],
        ["preferred", `${idPrefix}-preferred`],
        ["envVar", `${idPrefix}-envVar`],
        ["healthPath", `${idPrefix}-healthPath`],
        ["urlTemplate", `${idPrefix}-urlTemplate`],
        ["env", `${idPrefix}-env`],
      ];
      const hit = firstField.find(([key]) => Boolean(nextErrors[key]));
      if (hit) {
        const msg = nextErrors[hit[0]];
        if (msg) toast.push({ tone: "error", text: msg });
        focusFormField(hit[1]);
      }
      return;
    }

    const spec = buildServiceSpecFromForm(initialSpec, {
      id: idTrimmed,
      name: nameTrimmed,
      commandText: cmdTrimmed,
      preserveArgv,
      cwd: cwdTrimmed,
      protocol: draft.protocol,
      preferredPort,
      envVar: envVarTrimmed,
      healthPath: healthPathTrimmed,
      urlTemplate: urlTemplateTrimmed,
      env: parsedEnv.ok ? parsedEnv.env : undefined,
      preserveEnv,
      autoStart: draft.autoStart,
    });

    void onSubmit(spec);
  };

  const formId = `${idPrefix}-form`;
  const isArgvOriginal = Boolean(isEdit && initialSpec && Array.isArray(initialSpec.command));

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="md"
      form
      busy={saving}
      eyebrow={tr("shared.services.form.eyebrow", "工作区托管服务")}
      title={
        isEdit && initialSpec
          ? tr("shared.services.form.editTitle", "编辑服务「{name}」", { name: initialSpec.name })
          : tr("shared.services.form.createTitle", "添加服务声明")
      }
      footer={
        <div className="sp-ws-form-footer">
          <Button size="small" disabled={saving} onClick={onClose}>
            {tr("shared.action.cancel", "取消")}
          </Button>
          <Button size="small" variant="primary" type="submit" form={formId} busy={saving}>
            {isEdit
              ? tr("shared.services.form.saveEdit", "保存修改")
              : tr("shared.services.form.saveCreate", "添加并保存")}
          </Button>
        </div>
      }
    >
      <form id={formId} className="sp-form" onSubmit={handleSubmit} noValidate>
        <div className="sp-ws-form-grid">
          <Field
            label={tr("shared.services.form.nameLabel", "服务名称")}
            htmlFor={`${idPrefix}-name`}
            required
            reserveMessageSlot={2}
            error={errors.name}
          >
            <input
              id={`${idPrefix}-name`}
              name="name"
              type="text"
              className="sp-input"
              maxLength={80}
              data-drawer-autofocus=""
              value={draft.name}
              placeholder={tr("shared.services.form.namePlaceholder", "例如 前端预览、API 服务")}
              disabled={saving}
              aria-invalid={Boolean(errors.name) || undefined}
              onChange={(e) => handleNameChange(e.target.value)}
            />
          </Field>

          <ResourceIdField
            id={`${idPrefix}-id`}
            name="id"
            label={tr("shared.services.form.idLabel", "服务 ID")}
            value={draft.id}
            onChange={(nextId) => {
              patch({ id: nextId });
              if (errors.id) setErrors((prev) => ({ ...prev, id: undefined }));
            }}
            sourceName={isEdit ? undefined : draft.name}
            fallbackPrefix="service"
            existingIds={isEdit ? undefined : existingIds}
            required
            readOnly={isEdit}
            disabled={saving || isEdit}
            showEmptyError={submitted}
            manual={isEdit ? true : draft.idTouched}
            onManualChange={(nextManual) => patch({ idTouched: nextManual })}
            resetKey={`svc-${openSeq}-${initialSpec?.id ?? "new"}`}
            placeholder={tr("shared.services.form.idPlaceholder", "例如 web-preview")}
            hint={
              isEdit
                ? tr("shared.services.form.idLockedHint", "已有服务 ID 不可更改；修改配置后重启服务生效。")
                : tr("shared.services.form.idHint", "1–64 位小写字母、数字或连字符，工作区内唯一。")
            }
          />
        </div>

        <Field
          label={tr("shared.services.form.commandLabel", "启动命令")}
          htmlFor={`${idPrefix}-command`}
          required
          reserveMessageSlot={2}
          hint={
            isArgvOriginal
              ? tr(
                  "shared.services.form.commandArgvHint",
                  "原配置为参数数组形式，保留不变可原样保存，修改将按命令串保存。",
                )
              : undefined
          }
          error={errors.command}
        >
          <input
            id={`${idPrefix}-command`}
            name="command"
            type="text"
            className="sp-input sp-input--mono"
            maxLength={isArgvOriginal ? undefined : 2048}
            value={draft.commandText}
            placeholder={tr("shared.services.form.commandPlaceholder", "例如 pnpm dev --port $PORT")}
            disabled={saving}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={Boolean(errors.command) || undefined}
            onChange={(e) => {
              patch({ commandText: e.target.value });
              if (errors.command) setErrors((prev) => ({ ...prev, command: undefined }));
            }}
          />
        </Field>

        <Field
          label={tr("shared.services.form.cwdLabel", "相对目录（可选）")}
          htmlFor={`${idPrefix}-cwd`}
          reserveMessageSlot={2}
          error={errors.cwd}
        >
          <input
            id={`${idPrefix}-cwd`}
            name="cwd"
            type="text"
            className="sp-input sp-input--mono"
            value={draft.cwd}
            placeholder={tr("shared.services.form.cwdPlaceholder", "留空为工作区根目录，如 apps/web")}
            disabled={saving}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={Boolean(errors.cwd) || undefined}
            onChange={(e) => {
              patch({ cwd: e.target.value });
              if (errors.cwd) setErrors((prev) => ({ ...prev, cwd: undefined }));
            }}
          />
        </Field>

        <div className="sp-ws-form-grid sp-ws-form-grid--three">
          <Field
            label={tr("shared.services.form.protocolLabel", "协议")}
            htmlFor={`${idPrefix}-protocol`}
          >
            <PaperSelect
              id={`${idPrefix}-protocol`}
              label={tr("shared.services.form.protocolLabel", "协议")}
              hideLabel
              block
              options={PROTOCOL_OPTIONS}
              values={[draft.protocol]}
              disabled={saving}
              onChange={(next) => {
                const val = (next[0] as WorkspaceServiceProtocol | undefined) ?? "http";
                patch({ protocol: val });
                if (val === "tcp" && errors.healthPath) {
                  setErrors((prev) => ({ ...prev, healthPath: undefined }));
                }
              }}
            />
          </Field>

          <Field
            label={tr("shared.services.form.preferredLabel", "偏好端口（可选）")}
            htmlFor={`${idPrefix}-preferred`}
            reserveMessageSlot={2}
            error={errors.preferred}
          >
            <input
              id={`${idPrefix}-preferred`}
              name="preferred"
              type="text"
              inputMode="numeric"
              className="sp-input sp-input--mono"
              maxLength={5}
              value={draft.preferredText}
              placeholder={tr("shared.services.form.preferredPlaceholder", "如 4100，冲突自动顺延")}
              disabled={saving}
              aria-invalid={Boolean(errors.preferred) || undefined}
              onChange={(e) => {
                patch({ preferredText: e.target.value.replace(/[^\d]/g, "") });
                if (errors.preferred) setErrors((prev) => ({ ...prev, preferred: undefined }));
              }}
            />
          </Field>

          <Field
            label={tr("shared.services.form.envVarLabel", "端口环境变量名")}
            htmlFor={`${idPrefix}-envVar`}
            reserveMessageSlot={2}
            error={errors.envVar}
          >
            <input
              id={`${idPrefix}-envVar`}
              name="envVar"
              type="text"
              className="sp-input sp-input--mono"
              maxLength={64}
              value={draft.envVar}
              placeholder={tr("shared.services.form.envVarPlaceholder", "默认 PORT")}
              disabled={saving}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={Boolean(errors.envVar) || undefined}
              onChange={(e) => {
                patch({ envVar: e.target.value });
                if (errors.envVar) setErrors((prev) => ({ ...prev, envVar: undefined }));
              }}
            />
          </Field>
        </div>

        <div className="sp-ws-form-grid">
          <Field
            label={tr("shared.services.form.healthPathLabel", "健康检查路径（可选）")}
            htmlFor={`${idPrefix}-healthPath`}
            reserveMessageSlot={2}
            hint={
              draft.protocol === "tcp"
                ? tr(
                    "shared.services.form.healthPathTcpHint",
                    "TCP 协议通过端口建连自动探活，无需填写 HTTP 健康路径。",
                  )
                : undefined
            }
            error={errors.healthPath}
          >
            <input
              id={`${idPrefix}-healthPath`}
              name="healthPath"
              type="text"
              className="sp-input sp-input--mono"
              maxLength={256}
              value={draft.healthPath}
              placeholder={tr("shared.services.form.healthPathPlaceholder", "如 /health 或 /")}
              disabled={saving || draft.protocol === "tcp"}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={Boolean(errors.healthPath) || undefined}
              onChange={(e) => {
                patch({ healthPath: e.target.value });
                if (errors.healthPath) setErrors((prev) => ({ ...prev, healthPath: undefined }));
              }}
            />
          </Field>

          <Field
            label={tr("shared.services.form.urlTemplateLabel", "URL 模板（可选）")}
            htmlFor={`${idPrefix}-urlTemplate`}
            reserveMessageSlot={2}
            error={errors.urlTemplate}
          >
            <input
              id={`${idPrefix}-urlTemplate`}
              name="urlTemplate"
              type="text"
              className="sp-input sp-input--mono"
              maxLength={512}
              value={draft.urlTemplate}
              placeholder={tr("shared.services.form.urlTemplatePlaceholder", "默认 http://127.0.0.1:{port}")}
              disabled={saving}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={Boolean(errors.urlTemplate) || undefined}
              onChange={(e) => {
                patch({ urlTemplate: e.target.value });
                if (errors.urlTemplate) setErrors((prev) => ({ ...prev, urlTemplate: undefined }));
              }}
            />
          </Field>
        </div>

        <Field
          label={tr("shared.services.form.envLabel", "普通环境变量（可选，每行 KEY=VALUE）")}
          htmlFor={`${idPrefix}-env`}
          reserveMessageSlot={2}
          hint={
            hasMultilineEnv
              ? tr(
                  "shared.services.form.envMultilineHint",
                  "原配置包含多行环境变量值，保留不变将原样透传；编辑将按单行 KEY=VALUE 覆盖。",
                )
              : tr(
                  "shared.services.form.envHint",
                  "仅填非敏感普通变量；请勿写入密钥或保留系统变量。",
                )
          }
          error={errors.env}
        >
          <textarea
            id={`${idPrefix}-env`}
            name="env"
            className="sp-textarea sp-input--mono"
            rows={3}
            value={draft.envText}
            placeholder={tr("shared.services.form.envPlaceholder", "NODE_ENV=development\nHOST=127.0.0.1")}
            disabled={saving}
            spellCheck={false}
            aria-invalid={Boolean(errors.env) || undefined}
            onChange={(e) => {
              patch({ envText: e.target.value });
              if (errors.env) setErrors((prev) => ({ ...prev, env: undefined }));
            }}
          />
        </Field>

        <label className="sp-switch">
          <input
            type="checkbox"
            role="switch"
            name="autoStart"
            checked={draft.autoStart}
            disabled={saving}
            onChange={(e) => patch({ autoStart: e.target.checked })}
          />
          <span>{tr("shared.services.form.autoStartLabel", "项目组激活时自动拉起此服务")}</span>
        </label>
      </form>
    </LightDialog>
  );
}
