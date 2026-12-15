import { useMemo } from "react";
import {
  hasAsciiWorkspaceSlug,
  resolveDefaultWorkspacesDir,
  suggestWorkspaceRootPath,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiBridge, useUiLocale, useUiPreferences } from "./bridge.js";
import { Button } from "./controls.js";
import { DirectoryPickerField } from "./inputs.js";

export interface WorkspaceRootDirFieldProps {
  id: string;
  label: string;
  labelClassName?: string;
  autoMode: boolean;
  manualPath: string;
  nameOrIdSeed: string;
  existingPaths?: readonly string[];
  title: string;
  chooseLabel: string;
  autoHint?: string;
  manualHint?: string;
  disabled?: boolean;
  onManualChange: (nextPath: string) => void;
  onUseDefault: () => void;
}

/**
 * Shared workspace root directory field supporting live derivation under the
 * configured default workspaces directory, honest non-ASCII auto-allocation
 * preview, full wrappable path readout on narrow viewports, and 1-click reset.
 */
export function WorkspaceRootDirField({
  id,
  label,
  labelClassName = "sp-field-label",
  autoMode,
  manualPath,
  nameOrIdSeed,
  existingPaths = [],
  title,
  chooseLabel,
  autoHint,
  manualHint,
  disabled = false,
  onManualChange,
  onUseDefault,
}: WorkspaceRootDirFieldProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const homeDir = bridge?.homeDir;
  const platform = bridge?.platform;

  const effectiveDefaultDir = useMemo(
    () => resolveDefaultWorkspacesDir(preferences.defaultWorkspacesDir, homeDir, platform),
    [preferences.defaultWorkspacesDir, homeDir, platform],
  );

  const trimmedSeed = nameOrIdSeed.trim();
  const isDynamicAuto = autoMode && Boolean(trimmedSeed) && !hasAsciiWorkspaceSlug(trimmedSeed);

  const suggestedRootPath = useMemo(
    () =>
      suggestWorkspaceRootPath(effectiveDefaultDir, trimmedSeed, {
        existingPaths,
        platform,
      }),
    [effectiveDefaultDir, trimmedSeed, existingPaths, platform],
  );

  const dynamicSamplePath = useMemo(() => {
    const windows = platform === "win32" || (platform === undefined && /^(?:[a-z]:|\\\\)/i.test(effectiveDefaultDir));
    const sep = windows ? "\\" : "/";
    const base = effectiveDefaultDir.replace(/[\\/]+$/, "");
    return `${base}${sep}${tr("shared.workspace.dynamicSlugSample", "ws-<自动生成>")}`;
  }, [effectiveDefaultDir, platform]);

  const displayedValue = autoMode ? (isDynamicAuto ? "" : suggestedRootPath) : manualPath;
  const previewPath = autoMode
    ? (isDynamicAuto ? dynamicSamplePath : suggestedRootPath)
    : manualPath.trim();

  const handleBlur = () => {
    if (!autoMode && !manualPath.trim()) {
      onUseDefault();
    }
  };

  return (
    <div className="sp-wsroot">
      <div className="sp-wsroot-head">
        <label className={labelClassName} htmlFor={id}>
          {label}
        </label>
        {autoMode ? (
          <span
            className="sp-tag sp-wsroot-badge"
            data-root-mode={isDynamicAuto ? "auto-dynamic" : "auto"}
          >
            {isDynamicAuto
              ? tr("shared.workspace.rootAutoDynamicBadge", "创建时自动分配目录")
              : tr("shared.workspace.rootAutoBadge", "默认目录自动创建")}
          </span>
        ) : (
          <Button
            size="small"
            variant="quiet"
            disabled={disabled}
            data-action="use-default-workspaces-dir"
            onClick={onUseDefault}
          >
            {tr("shared.workspace.useDefaultDir", "使用默认目录")}
          </Button>
        )}
      </div>
      <DirectoryPickerField
        id={id}
        value={displayedValue}
        pickerDefaultPath={autoMode ? effectiveDefaultDir : undefined}
        title={title}
        placeholder={isDynamicAuto ? dynamicSamplePath : suggestedRootPath}
        createDirectory
        chooseLabel={chooseLabel}
        disabled={disabled}
        onChange={onManualChange}
        onBlur={handleBlur}
      />
      {previewPath && (
        <p className="sp-wsroot-preview" data-wsroot-preview="">
          <span className="sp-wsroot-preview-label">
            {isDynamicAuto
              ? tr("shared.workspace.previewDynamicLabel", "目录示例（创建时自动分配唯一子目录）：")
              : tr("shared.workspace.previewTargetLabel", "目标目录：")}
          </span>
          <code className="sp-wsroot-preview-path" title={previewPath}>
            {previewPath}
          </code>
        </p>
      )}
      {(autoMode ? autoHint : manualHint) && (
        <p className="sp-field-hint">{autoMode ? autoHint : manualHint}</p>
      )}
    </div>
  );
}
