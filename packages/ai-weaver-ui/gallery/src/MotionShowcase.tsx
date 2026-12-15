import { useState } from "react";
import {
  AnimatedCollapse,
  Button,
  ConfirmDialog,
  CountUpMetric,
  DetailSwap,
  Drawer,
  Notice,
  PageSection,
  PaperSegmented,
  PaperSelect,
  StatusBadge,
  sound,
  usePaperToast,
  type StudySoundCue,
} from "../../src/react/index.js";
import { useT } from "./settings.js";

const DETAIL_CARDS = [
  {
    id: "seal",
    title: ["落印阻尼", "Damped Presence"],
    summary: [
      "Drawer 与 ConfirmDialog 统一接入 usePresence：入场 200~220ms expo，离场 150ms 快出；关闭态自动 inert 且移除 aria-modal。",
      "Drawer and ConfirmDialog share usePresence: 200-220ms expo enter, 150ms fast exit, inert + non-modal while closing.",
    ] as const,
  },
  {
    id: "ink",
    title: ["物理墨线", "Sliding Ink Bar"],
    summary: [
      "PaperTabs 底部金线与 PaperSegmented 胶囊滑块由 ResizeObserver 驱动 translate3d，首帧完成测量后激活，绝不从 x=0 飞入。",
      "PaperTabs ink bar and PaperSegmented capsule track active geometry via ResizeObserver + translate3d, avoiding x=0 fly-in.",
    ] as const,
  },
  {
    id: "collapse",
    title: ["网格折叠", "Grid 0fr Collapse"],
    summary: [
      "AnimatedCollapse 采用 CSS Grid 0fr → 1fr 展开，支持 PageSection 带右侧操作按钮（同级兄弟节点，严禁按钮嵌套）。",
      "AnimatedCollapse uses CSS Grid 0fr -> 1fr with sibling action support in PageSection (no nested buttons).",
    ] as const,
  },
] as const;

export function MotionShowcase() {
  const t = useT();
  const toast = usePaperToast();

  const [approvalTier, setApprovalTier] = useState<"safe" | "balanced" | "auto">("safe");
  const [detailId, setDetailId] = useState<string>("seal");
  const [selectVals, setSelectVals] = useState<string[]>(["expo"]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerExitedCount, setDrawerExitedCount] = useState(0);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [collapseOpen, setCollapseOpen] = useState(true);
  const [tokens, setTokens] = useState<number | null>(12840);
  const [costUsd, setCostUsd] = useState<number | null>(1.42);
  const [stamped, setStamped] = useState(false);
  const [shaken, setShaken] = useState(false);
  const [lastSound, setLastSound] = useState<string>("—");

  const activeDetail = DETAIL_CARDS.find((item) => item.id === detailId) ?? DETAIL_CARDS[0];

  const triggerStamp = () => {
    setStamped(false);
    requestAnimationFrame(() => setStamped(true));
    sound.play("stamp");
    toast.push({
      tone: "ok",
      title: t(["操作已完成", "Action complete"]),
      text: t(["本地副本已保存并触发落印微反馈。", "Saved locally with restrained stamp confirmation."]),
      action: {
        label: t(["撤销", "Undo"]),
        onClick: () => {
          sound.play("thud");
          toast.push({ tone: "info", text: t(["已撤销上次改动。", "Last change undone."]) });
        },
      },
    });
  };

  const triggerShake = () => {
    setShaken(false);
    requestAnimationFrame(() => setShaken(true));
    sound.play("thud");
  };

  const previewCue = (cue: StudySoundCue) => {
    sound.preview(cue);
    setLastSound(cue);
  };

  return (
    <div className="paper-scroll-body gallery-motion-page" data-testid="motion-showcase">
      <div className="sp-page">
        <PageSection
          title={t(["滑动胶囊与微反馈（PaperSegmented / Stamp / Toast）", "Sliding Capsule & Micro-Feedback"])}
          index={1}
          collapsible
          defaultOpen
          actions={
            <Button size="small" variant="quiet" data-testid="motion-stamp-btn" onClick={triggerStamp}>
              {t(["触发落印 + Toast", "Stamp + Toast"])}
            </Button>
          }
        >
          <div className="gallery-motion-grid">
            <div className="gallery-motion-card">
              <div className="gallery-motion-label">{t(["三档策略切换（含危险态提示）", "3-Tier Policy (incl. Danger Tone)"])}</div>
              <PaperSegmented
                ariaLabel={t(["审批挡位", "Approval tier"])}
                value={approvalTier}
                onChange={(next) => {
                  setApprovalTier(next);
                  sound.play("knock");
                }}
                options={[
                  { value: "safe", label: t(["安全确认", "Safe"]), count: 12 },
                  { value: "balanced", label: t(["智能托管", "Balanced"]), count: 5 },
                  { value: "auto", label: t(["自动放行", "Auto"]), tone: "danger" },
                ]}
              />
              <div className="gallery-motion-row">
                <span className={stamped ? "sp-stamp-pop" : undefined} data-testid="stamp-badge">
                  <StatusBadge tone="ok">{t(["已同步", "Synced"])}</StatusBadge>
                </span>
                <span className="sp-spinner" aria-label={t(["加载指示器", "Loading spinner"])} data-testid="motion-spinner" />
                <Button size="small" variant="quiet" className={shaken ? "sp-shake-x" : undefined} onClick={triggerShake}>
                  {t(["校验轻抖", "Shake check"])}
                </Button>
              </div>
            </div>

            <div className="gallery-motion-card">
              <div className="gallery-motion-label">{t(["数字过渡（CountUpMetric · tabular-nums）", "CountUpMetric (tabular-nums)"])}</div>
              <div className="gallery-motion-metrics">
                <div className="gallery-metric-box">
                  <span className="gallery-motion-label">Tokens</span>
                  <strong className="gallery-metric-value" data-testid="countup-tokens">
                    <CountUpMetric value={tokens} format={(n) => Math.round(n).toLocaleString()} />
                  </strong>
                </div>
                <div className="gallery-metric-box">
                  <span className="gallery-motion-label">{t(["估算费用", "Est. Cost"])}</span>
                  <strong className="gallery-metric-value" data-testid="countup-cost">
                    <CountUpMetric value={costUsd} format={(n) => `$${n.toFixed(2)}`} />
                  </strong>
                </div>
              </div>
              <div className="gallery-motion-row">
                <Button
                  size="small"
                  data-testid="countup-inc-btn"
                  onClick={() => {
                    setTokens((v) => (v ?? 0) + 4250);
                    setCostUsd((v) => Number(((v ?? 0) + 0.38).toFixed(2)));
                  }}
                >
                  +4,250
                </Button>
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    setTokens(null);
                    setCostUsd(null);
                  }}
                >
                  {t(["置空回退", "Null fallback"])}
                </Button>
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    setTokens(12840);
                    setCostUsd(1.42);
                  }}
                >
                  {t(["重置", "Reset"])}
                </Button>
              </div>
            </div>
          </div>
        </PageSection>

        <PageSection
          title={t(["浮层阻尼、弹层与通知堆栈", "Damped Surfaces, Popover & Toast Stack"])}
          index={2}
          collapsible
          defaultOpen
        >
          <div className="gallery-motion-row">
            <Button size="small" variant="primary" data-testid="open-drawer-btn" onClick={() => setDrawerOpen(true)}>
              {t(["打开阻尼抽屉", "Open Drawer"])}
            </Button>
            <Button size="small" data-testid="open-confirm-btn" onClick={() => setConfirmOpen(true)}>
              {t(["打开确认弹窗", "Open ConfirmDialog"])}
            </Button>
            <PaperSelect
              size="small"
              label={t(["动效曲线", "Easing"])}
              allowEmpty={false}
              options={[
                { value: "expo", label: "ease-out-expo (200ms)" },
                { value: "fast", label: "ease-out-fast (130ms)" },
                { value: "stamp", label: "ease-stamp (240ms)" },
              ]}
              values={selectVals}
              onChange={setSelectVals}
            />
            <Button
              size="small"
              variant="quiet"
              data-testid="push-toast-btn"
              onClick={() =>
                toast.push({
                  tone: "warn",
                  title: t(["上游版本提醒", "Upstream update"]),
                  text: t(["检测到 1 处新修订，最多同时堆叠 3 条通知。", "1 revision available; stack caps at 3 toasts."]),
                  action: {
                    label: t(["查看", "Review"]),
                    onClick: () => setDrawerOpen(true),
                  },
                })
              }
            >
              {t(["推送 Toast", "Push Toast"])}
            </Button>
            <span className="gallery-motion-label" data-testid="drawer-exited-count">
              {t(["Drawer onExited 次数：", "Drawer onExited: "])}{drawerExitedCount}
            </span>
          </div>
        </PageSection>

        <PageSection
          title={t(["详情柔和切换（DetailSwap）与平滑折叠（AnimatedCollapse）", "DetailSwap & AnimatedCollapse"])}
          index={3}
        >
          <div className="gallery-motion-grid">
            <div className="gallery-motion-card">
              <div className="gallery-motion-row">
                <PaperSegmented
                  size="small"
                  ariaLabel={t(["切换详情样本", "Select detail sample"])}
                  value={detailId}
                  onChange={setDetailId}
                  options={DETAIL_CARDS.map((card) => ({ value: card.id, label: t(card.title) }))}
                />
              </div>
              <DetailSwap swapKey={activeDetail.id}>
                <Notice tone="info" title={t(activeDetail.title)} text={t(activeDetail.summary)} />
              </DetailSwap>
            </div>

            <div className="gallery-motion-card">
              <div className="gallery-motion-row">
                <Button size="small" data-testid="toggle-collapse-btn" onClick={() => setCollapseOpen((v) => !v)}>
                  {collapseOpen ? t(["收起折叠区", "Collapse"]) : t(["展开折叠区", "Expand"])}
                </Button>
              </div>
              <AnimatedCollapse open={collapseOpen}>
                <div className="gallery-collapse-sample">
                  <p>
                    {t([
                      "此处通过 CSS Grid 0fr ↔ 1fr 过渡实现平滑展开与收起，收起时自动对子树施加 inert，键盘 Tab 不会误陷其中。",
                      "Uses CSS Grid 0fr <-> 1fr with automatic inert while collapsed so keyboard focus never traps inside.",
                    ])}
                  </p>
                </div>
              </AnimatedCollapse>
            </div>
          </div>
        </PageSection>

        <PageSection
          title={t(["书斋微音效（Web Audio 零外链合成）", "Study Micro-Sounds (Zero-Dep Web Audio)"])}
          index={4}
        >
          <div className="gallery-motion-row">
            {(["knock", "stamp", "thud", "chime"] as const).map((cue) => (
              <Button key={cue} size="small" data-testid={`sound-preview-${cue}`} onClick={() => previewCue(cue)}>
                {t(["试听 ", "Preview "])}{cue}
              </Button>
            ))}
            <span className="gallery-motion-label" data-testid="sound-last-cue">
              {t(["最近试听：", "Last cue: "])}{lastSound}
            </span>
          </div>
        </PageSection>
      </div>

      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onExited={() => setDrawerExitedCount((n) => n + 1)}
        eyebrow={t(["阻尼抽屉样本", "Damped Drawer Sample"])}
        title={t(["Wave 4A 统一存在性生命周期", "Wave 4A Presence Lifecycle"])}
        form
        fixed
      >
        <div className="sp-form">
          <Notice
            tone="ok"
            text={t([
              "按 Escape 或点击关闭按钮将以 150ms 柔和离场，同时立即标记 inert 与移除 aria-modal，防止残影误点。",
              "Press Escape or Close for a 150ms damped exit; immediately marks inert and removes aria-modal during exit.",
            ])}
          />
          <div className="sp-form-actions">
            <Button size="small" variant="primary" data-testid="close-drawer-btn" onClick={() => setDrawerOpen(false)}>
              {t(["完成关闭", "Close"])}
            </Button>
          </div>
        </div>
      </Drawer>

      <ConfirmDialog
        open={confirmOpen}
        title={t(["确认归档本地副本？", "Archive local fork?"])}
        text={t([
          "弹窗使用 usePresence 阻尼离场；关闭动画期间自动屏蔽重复点击与 Escape。",
          "Uses usePresence damped exit; duplicate clicks and Escape are blocked during closing.",
        ])}
        confirmLabel={t(["确认", "Confirm"])}
        onConfirm={() => {
          sound.play("thud");
          setConfirmOpen(false);
        }}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}
