import { tr } from "@hikoo-core/ai-weaver-ui";
import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";

function EvaluationClipboardEmblem() {
  return (
    <span className="hikoo-evaluation-cs-emblem" aria-hidden="true">
      <svg viewBox="0 0 64 64" fill="none">
        <rect
          x="14"
          y="12"
          width="36"
          height="42"
          rx="5"
          fill="var(--sp-paper-sunken)"
          stroke="var(--sp-ink)"
          strokeWidth="1.5"
        />
        <rect
          x="23"
          y="8.5"
          width="18"
          height="7.5"
          rx="2.5"
          fill="var(--sp-paper-raised)"
          stroke="var(--sp-gold)"
          strokeWidth="1.4"
        />
        <path
          d="M21 25h22M21 31.5h15M21 38h11"
          stroke="var(--sp-ink-2)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <circle
          cx="41.5"
          cy="39.5"
          r="8.5"
          fill="var(--sp-seal-soft)"
          stroke="var(--sp-seal)"
          strokeWidth="1.4"
        />
        <path
          d="m37.8 39.6 2.5 2.5 4.9-5.2"
          stroke="var(--sp-seal)"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

function PillarIcon({ kind }: { kind: "sandbox" | "scenarios" | "preserved" }) {
  if (kind === "sandbox") {
    return (
      <svg className="hikoo-evaluation-cs-pillar-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path
          d="M10 2.8 16.4 5.5v4.3c0 3.7-2.6 6.4-6.4 7.5-3.8-1.1-6.4-3.8-6.4-7.5V5.5L10 2.8Z"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinejoin="round"
        />
        <path
          d="m7.3 10.1 1.9 1.9 3.6-3.8"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === "scenarios") {
    return (
      <svg className="hikoo-evaluation-cs-pillar-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <rect
          x="3.6"
          y="3.4"
          width="12.8"
          height="13.2"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.45"
        />
        <path
          d="M6.6 7.4h6.8M6.6 10.4h5.2M6.6 13.4h3.6"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg className="hikoo-evaluation-cs-pillar-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M5.5 3.5h6.5l3.5 3.5v9.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
      <path
        d="M12 3.5V7h3.5M7.5 11.2l1.8 1.8 3.4-3.6"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function getEvaluationComingSoonContent() {
  return {
    title: tr("sky.evaluation.cs.title", "评测"),
    badge: tr("sky.evaluation.cs.badge", "即将上线 · Coming Soon"),
    subtitle: tr(
      "sky.evaluation.cs.subtitle",
      "本机隔离试考与情景评测体系正在精心打磨，即将随后续版本正式开放。",
    ),
    pillarsAria: tr("sky.evaluation.cs.pillarsAria", "即将开放的能力"),
    pillars: [
      {
        id: "sandbox" as const,
        title: tr("sky.evaluation.cs.pillar1Title", "身份 / 秘书 / 项目组本机试考"),
        desc: tr(
          "sky.evaluation.cs.pillar1Desc",
          "在隔离工作区独立运行本机试考与能力评估，不污染日常会话与业务代码库。",
        ),
      },
      {
        id: "scenarios" as const,
        title: tr("sky.evaluation.cs.pillar2Title", "本地评测题库与隐私扫描"),
        desc: tr(
          "sky.evaluation.cs.pillar2Desc",
          "支持自建情景考题与本地自动隐私脱敏扫描，评测报告可留在本地或审阅后提交。",
        ),
      },
      {
        id: "preserved" as const,
        title: tr("sky.evaluation.cs.pillar3Title", "既有评测数据完好保留"),
        desc: tr(
          "sky.evaluation.cs.pillar3Desc",
          "本地 ~/.hikoo/evaluation/ 目录下的既有考题与评测记录保持原样，开放后无缝衔接。",
        ),
      },
    ],
    footNote: tr(
      "sky.evaluation.cs.footNote",
      "本地 ~/.hikoo/evaluation/ 既有评测题与记录完好保留；当前阶段已静默拦截全部评测执行与模型调用，零额外额度消耗。",
    ),
  };
}

/**
 * Restrained Paper & Ink Coming Soon view shown directly by the desktop shell on the
 * primary `evaluation` bookmark when `EVALUATION_FEATURE_MODE` is `"coming-soon"`.
 * Performs zero WebContentsView mounts, zero `evaluation.*` RPCs, and zero model calls.
 */
export function EvaluationComingSoon() {
  useUiLocale();
  const copy = getEvaluationComingSoonContent();

  return (
    <div
      className="hikoo-evaluation-cs-stage"
      data-page="evaluation"
      data-evaluation-mode="coming-soon"
    >
      <section className="hikoo-evaluation-cs-sheet" aria-labelledby="hikoo-evaluation-cs-title">
        <header className="hikoo-evaluation-cs-hero">
          <EvaluationClipboardEmblem />
          <div className="hikoo-evaluation-cs-copy">
            <div className="hikoo-evaluation-cs-title-row">
              <h1 id="hikoo-evaluation-cs-title" className="hikoo-evaluation-cs-title">
                {copy.title}
              </h1>
              <span className="hikoo-evaluation-cs-badge">{copy.badge}</span>
            </div>
            <p className="hikoo-evaluation-cs-subtitle">{copy.subtitle}</p>
          </div>
        </header>

        <div className="hikoo-evaluation-cs-pillars" role="list" aria-label={copy.pillarsAria}>
          {copy.pillars.map((pillar) => (
            <article key={pillar.id} className="hikoo-evaluation-cs-pillar" role="listitem">
              <div className="hikoo-evaluation-cs-pillar-head">
                <PillarIcon kind={pillar.id} />
                <h2 className="hikoo-evaluation-cs-pillar-title">{pillar.title}</h2>
              </div>
              <p className="hikoo-evaluation-cs-pillar-desc">{pillar.desc}</p>
            </article>
          ))}
        </div>

        <footer className="hikoo-evaluation-cs-foot" role="note">
          <span className="hikoo-evaluation-cs-foot-dot" aria-hidden="true" />
          <span className="hikoo-evaluation-cs-foot-text">{copy.footNote}</span>
        </footer>
      </section>
    </div>
  );
}
