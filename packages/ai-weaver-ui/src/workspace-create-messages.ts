import { i18n } from "./i18n.js";

type MsgEntry = { readonly "zh-CN": string; readonly en: string };

const WORKSPACE_CREATE_MESSAGES: Record<string, MsgEntry> = {
  "targets.label": {
    "zh-CN": "目标项目 / 代码目录",
    en: "Target project / code folders",
  },
  "targets.countEmpty": {
    "zh-CN": "空白工作区",
    en: "Blank workspace",
  },
  "targets.countSome": {
    "zh-CN": "已选 {count} 个目录",
    en: "{count} selected",
  },
  "targets.chooseFolder": {
    "zh-CN": "选择文件夹…",
    en: "Choose folder…",
  },
  "targets.chooseTitle": {
    "zh-CN": "添加目标项目或代码目录",
    en: "Add target project or code folder",
  },
  "targets.inputPlaceholder": {
    "zh-CN": "输入或粘贴绝对路径（如 /path/to/repo），回车添加…",
    en: "Paste or type an absolute folder path, press Enter to add…",
  },
  "targets.addBtn": {
    "zh-CN": "添加",
    en: "Add",
  },
  "targets.emptyHint": {
    "zh-CN": "不选目录将直接创建空白托管工作区；也可添加 1 个或多个项目目录，稍后随时增删仓库。",
    en: "Leave empty to create a blank managed workspace, or add one or more project folders.",
  },
  "targets.inspecting": {
    "zh-CN": "正在检查目标目录结构与 Git 仓库…",
    en: "Inspecting target folders and Git repositories…",
  },
  "targets.inspectFailed": {
    "zh-CN": "目录检查失败：{error}",
    en: "Could not inspect target folders: {error}",
  },
  "targets.remove": {
    "zh-CN": "移除目录 {path}",
    en: "Remove folder {path}",
  },
  "targets.badge.git": {
    "zh-CN": "Git 仓库",
    en: "Git repo",
  },
  "targets.badge.monorepo": {
    "zh-CN": "Monorepo / 含子模块",
    en: "Monorepo / submodules",
  },
  "targets.badge.aggregate": {
    "zh-CN": "聚合目录 · {count} 个子仓",
    en: "Aggregate folder · {count} repos",
  },
  "targets.badge.folder": {
    "zh-CN": "普通目录",
    en: "Folder",
  },
  "targets.badge.overlap": {
    "zh-CN": "嵌套重叠",
    en: "Nested overlap",
  },
  "targets.badge.error": {
    "zh-CN": "不可用",
    en: "Invalid",
  },
  "targets.badge.crossVolume": {
    "zh-CN": "跨卷",
    en: "Cross-volume",
  },
  "targets.targetNamePreview": {
    "zh-CN": "工作区内目录名：{name}",
    en: "Workspace folder: {name}",
  },
  "targets.overlapGitNote": {
    "zh-CN": "该目录位于已选 Git 仓库内，请收敛为仅保留父仓库或仅保留子目录，避免重复复制或挂载。",
    en: "This folder is inside a selected Git repository. Keep either the parent repo or the subfolder only.",
  },
  "targets.overlapAggregateNote": {
    "zh-CN": "该目录位于已选聚合目录内，请收敛为仅保留已选子仓、展开勾选子仓或仅保留父目录。",
    en: "This folder is inside a selected aggregate folder. Converge to selected child repos or the parent folder.",
  },
  "targets.action.keepParentRecommended": {
    "zh-CN": "仅保留父仓库（推荐）",
    en: "Keep parent repo (Recommended)",
  },
  "targets.action.keepChildOnly": {
    "zh-CN": "仅保留子目录",
    en: "Keep subfolder only",
  },
  "targets.action.keepSelectedChildrenRecommended": {
    "zh-CN": "仅保留已选子仓（推荐）",
    en: "Keep selected child repos (Recommended)",
  },
  "targets.action.keepAggregateOnly": {
    "zh-CN": "仅保留聚合目录",
    en: "Keep aggregate folder only",
  },
  "targets.action.switchInPlace": {
    "zh-CN": "改为原地修改",
    en: "Switch to in-place",
  },
  "targets.aggregate.summary": {
    "zh-CN": "检测到 {count} 个独立子 Git 仓，可按需展开拆分勾选",
    en: "Detected {count} independent child Git repos — expand to pick individually",
  },
  "targets.aggregate.expand": {
    "zh-CN": "展开子仓",
    en: "Expand repos",
  },
  "targets.aggregate.collapse": {
    "zh-CN": "收起子仓",
    en: "Hide repos",
  },
  "targets.aggregate.apply": {
    "zh-CN": "展开为所选子仓（{count}）",
    en: "Replace with {count} selected",
  },
  "targets.mode.label": {
    "zh-CN": "处理方式",
    en: "Workspace mode",
  },
  "targets.mode.isolatedTitle": {
    "zh-CN": "在工作区内创建隔离副本（不改原目录）",
    en: "Create isolated copy in workspace (leaves original untouched)",
  },
  "targets.mode.isolatedTag": {
    "zh-CN": "推荐",
    en: "Recommended",
  },
  "targets.mode.isolatedDesc": {
    "zh-CN": "优先通过系统零拷贝（CoW）复制所选目录到 Hikoo 托管工作区，AI 可放心改动，原始项目目录保持原样。",
    en: "Copies selected folders into a Hikoo-managed workspace using Copy-on-Write when available, keeping your original directories untouched.",
  },
  "targets.mode.inPlaceTitle": {
    "zh-CN": "直接原地修改原目录",
    en: "Modify original directory in place",
  },
  "targets.mode.inPlaceSingleDesc": {
    "zh-CN": "直接以该目录作为工作区根目录，仅在其中写入 .hikoo/ 配置目录；清理时绝不会删除您的源码与依赖。",
    en: "Uses this folder directly as the workspace root and writes only .hikoo/ metadata. Cleanup will never delete your source code or dependencies.",
  },
  "targets.mode.inPlaceMultiDesc": {
    "zh-CN": "多目录原地模式会在下方托管位置存放 .hikoo/，并将各目标目录以外部原地方式挂载，不向原目录多处写入 .hikoo/。",
    en: "Multi-folder in-place mode keeps .hikoo/ in the managed location below and mounts each target folder externally in place.",
  },
  "targets.storage.directInPlace": {
    "zh-CN": "工作区位置：直接使用所选原目录（仅写入 .hikoo/，不复制原文件）",
    en: "Workspace location: directly in the selected folder (writes .hikoo/ only, no file copy)",
  },
  "targets.storage.directInPlaceMergedHint": {
    "zh-CN": "所选路径经去重后指向同一物理目录，将直接把 .hikoo/ 写入该原目录。",
    en: "Selected paths resolve to the same physical folder; .hikoo/ will be written directly into that folder.",
  },
  "targets.err.invalidInspect": {
    "zh-CN": "目录识别返回格式异常，请稍后重试。",
    en: "Folder inspection returned an unexpected format. Please try again.",
  },
  "targets.storage.willCreateAt": {
    "zh-CN": "将创建于：",
    en: "Will create at: ",
  },
  "targets.storage.changeBtn": {
    "zh-CN": "单独切换位置…",
    en: "Change location…",
  },
  "targets.storage.chooseTitle": {
    "zh-CN": "选择本次工作区存放父目录",
    en: "Choose parent folder for this workspace",
  },
  "targets.storage.resetBtn": {
    "zh-CN": "恢复默认",
    en: "Reset default",
  },
  "targets.crossVolume.title": {
    "zh-CN": "无法使用 APFS/reflink 零拷贝（跨卷存放）",
    en: "Copy-on-Write unavailable (different volume)",
  },
  "targets.crossVolume.singleDesc": {
    "zh-CN": "所选源目录与当前存放目录跨卷，将退回普通复制，耗时更长且占用双倍磁盘空间。",
    en: "Selected source folders are on a different volume from the current storage location. Hikoo will fall back to standard copy, which is slower and uses double disk space.",
  },
  "targets.crossVolume.multiDesc": {
    "zh-CN": "当前所选源目录分布于多个磁盘卷，单一工作区目录无法同时全部零拷贝。可按需切换至目标卷，或保持跨卷继续创建。",
    en: "Selected source folders span multiple volumes, so one workspace folder cannot use Copy-on-Write for all of them. Switch to a preferred volume below or continue with standard copy.",
  },
  "targets.crossVolume.readonlyHint": {
    "zh-CN": "源目录所在磁盘卷暂不可写或无可用推荐目录，可点击「单独切换位置…」手动选择，或保持跨卷继续创建。",
    en: "No writable same-volume parent folder is available for the source volume. Pick a folder via “Change location…” or continue with standard copy.",
  },
  "targets.crossVolume.switchTo": {
    "zh-CN": "一键切换至 {dir}",
    en: "Switch to {dir}",
  },
  "targets.crossVolume.switchToRecommended": {
    "zh-CN": "一键切换至 {dir}（推荐）",
    en: "Switch to {dir} (Recommended)",
  },
  "targets.crossVolume.volumeCountOne": {
    "zh-CN": "1 个目录",
    en: "1 folder",
  },
  "targets.crossVolume.volumeCountMany": {
    "zh-CN": "{count} 个目录",
    en: "{count} folders",
  },
  "targets.crossVolume.volumeCurrent": {
    "zh-CN": "当前存放卷",
    en: "Current volume",
  },
  "targets.crossVolume.volumeReadonly": {
    "zh-CN": "无可写推荐目录",
    en: "No writable folder",
  },
  "targets.storage.customInputPlaceholder": {
    "zh-CN": "输入本次存放父目录（留空恢复默认）",
    en: "Enter parent folder for this workspace (blank for default)",
  },
  "targets.storage.applyBtn": {
    "zh-CN": "应用",
    en: "Apply",
  },
  "targets.storage.cancelBtn": {
    "zh-CN": "取消",
    en: "Cancel",
  },
  "targets.storage.defaultHint": {
    "zh-CN": "默认父目录可在「设置 → 常规与对话」统一修改。",
    en: "Change the global default parent directory in Settings → General & Chat.",
  },
  "targets.storage.dynamicSlug": {
    "zh-CN": "ws-<自动生成>",
    en: "ws-<auto>",
  },
  "targets.err.duplicatePath": {
    "zh-CN": "该目录已在目标列表中。",
    en: "This folder is already in the target list.",
  },
  "targets.err.unresolvedOverlap": {
    "zh-CN": "存在嵌套重叠的目标目录，请先点击收敛选项处理后再创建。",
    en: "Nested target folders overlap. Resolve the overlap above before creating.",
  },
  "targets.err.targetErrors": {
    "zh-CN": "请先移除或修正不可用的目标目录后再创建。",
    en: "Remove or fix invalid target folders before creating.",
  },
  "targets.err.protected": {
    "zh-CN": "目标与受保护的位置重叠。",
    en: "Target overlaps a protected location.",
  },
  "targets.err.waitInspect": {
    "zh-CN": "正在检查目标目录，请稍候片刻再创建。",
    en: "Still inspecting target folders. Please wait a moment.",
  },
  "quickCreate.sub": {
    "zh-CN": "选择目标项目目录（可留空建空白工作区），默认创建隔离副本，不改动原目录",
    en: "Pick target project folders (or leave blank). Defaults to an isolated copy without modifying originals.",
  },
};

export function wct(key: string, params?: Record<string, string | number>): string {
  const entry = WORKSPACE_CREATE_MESSAGES[key];
  const locale = i18n.get();
  let text = entry ? (locale === "en" ? entry.en : entry["zh-CN"]) : key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}
