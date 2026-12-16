import { memo, type ReactNode } from "react";
import { tr } from "../../i18n.js";
import type { IdentityCoreSpecItem, IdentityOverrideChip } from "./model.js";

export interface IdentityCoreSpecsBarProps {
  /** Always-visible 4 core specs (provider / model / effort / context). Never hides cells. */
  specs: readonly IdentityCoreSpecItem[];
  /** Optional lightweight parent base harness jump control (derived identities). */
  parentBase?: {
    label: string;
    disabled?: boolean;
    onJump: () => void;
  };
  /** Optional non-core override summary chips (e.g. permission / tools / prompt). */
  secondaryOverrides?: readonly IdentityOverrideChip[];
  /** Optional single-layer quota strip rendered directly underneath the 4 specs. */
  quotaSlot?: ReactNode;
}

export const IdentityCoreSpecsBar = memo(function IdentityCoreSpecsBar({
  specs,
  parentBase,
  secondaryOverrides = [],
  quotaSlot,
}: IdentityCoreSpecsBarProps) {
  const showMetaRow = Boolean(parentBase || secondaryOverrides.length > 0);

  return (
    <section
      className="sp-idw-overview"
      data-core-specs-overview=""
      aria-label={tr("shared.identity.specs.aria", "核心生效规格")}
    >
      {showMetaRow && (
        <div className="sp-idw-overview-meta" data-override-summary="">
          {parentBase && (
            <button
              type="button"
              className="sp-idw-parent-pill"
              disabled={parentBase.disabled}
              onClick={parentBase.onJump}
            >
              <span className="sp-idw-parent-label">{tr("shared.identity.extendsBase", "继承基类")}</span>
              <strong className="sp-idw-truncate" title={parentBase.label}>
                {parentBase.label}
              </strong>
            </button>
          )}
          {secondaryOverrides.length > 0 && (
            <div className="sp-idw-override-list">
              {secondaryOverrides.map((chip, idx) => (
                <span key={`${chip.key}-${idx}`} className={`sp-idw-chip is-${chip.tone}`} title={chip.title ?? chip.label}>
                  {chip.label}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <dl className="sp-idw-specs-grid" data-core-specs="">
        {specs.map((spec) => {
          const tip = spec.tooltip ?? (spec.subtext ? `${spec.value} · ${spec.subtext}` : spec.value);
          return (
            <div
              key={spec.key}
              className={`sp-idw-spec-cell${spec.muted ? " is-muted" : ""}`}
              data-spec-key={spec.key}
            >
              <dt className="sp-idw-spec-head">
                <span className="sp-idw-spec-label">{spec.label}</span>
                {spec.badge && <span className="sp-idw-spec-badge">{spec.badge}</span>}
              </dt>
              <dd className="sp-idw-spec-body" title={tip}>
                <span className={`sp-idw-spec-val${spec.mono ? " sp-mono" : ""}`}>{spec.value}</span>
                {spec.subtext && <span className="sp-idw-spec-sub">{spec.subtext}</span>}
              </dd>
            </div>
          );
        })}
      </dl>

      {quotaSlot && <div className="sp-idw-overview-quota">{quotaSlot}</div>}
    </section>
  );
});
