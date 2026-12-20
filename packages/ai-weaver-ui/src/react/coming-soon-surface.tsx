import type { ReactNode } from "react";

export interface ComingSoonPillar {
  readonly id: string;
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly desc: ReactNode;
}

export interface ComingSoonSurfaceProps {
  emblem?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  subtitle?: ReactNode;
  pillars?: readonly ComingSoonPillar[];
  pillarsAriaLabel?: string;
  footNote?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function ComingSoonSurface({
  emblem,
  title,
  badge,
  subtitle,
  pillars,
  pillarsAriaLabel,
  footNote,
  actions,
  className = "",
}: ComingSoonSurfaceProps) {
  return (
    <div
      className={`sp-coming-soon-stage${className ? ` ${className}` : ""}`}
      data-coming-soon-surface="true"
    >
      <article className="sp-coming-soon-sheet">
        <header className="sp-coming-soon-hero">
          {emblem && <span className="sp-coming-soon-emblem" aria-hidden="true">{emblem}</span>}
          <div className="sp-coming-soon-copy">
            <div className="sp-coming-soon-title-row">
              <h1 className="sp-coming-soon-title">{title}</h1>
              {badge && <span className="sp-coming-soon-badge">{badge}</span>}
            </div>
            {subtitle && <p className="sp-coming-soon-subtitle">{subtitle}</p>}
          </div>
        </header>

        {pillars && pillars.length > 0 && (
          <section className="sp-coming-soon-pillars" aria-label={pillarsAriaLabel}>
            {pillars.map((pillar) => (
              <div key={pillar.id} className="sp-coming-soon-pillar">
                <div className="sp-coming-soon-pillar-head">
                  {pillar.icon && <span className="sp-coming-soon-pillar-icon" aria-hidden="true">{pillar.icon}</span>}
                  <h2 className="sp-coming-soon-pillar-title">{pillar.title}</h2>
                </div>
                <p className="sp-coming-soon-pillar-desc">{pillar.desc}</p>
              </div>
            ))}
          </section>
        )}

        {actions && <div className="sp-coming-soon-actions">{actions}</div>}

        {footNote && (
          <footer className="sp-coming-soon-foot">
            <span className="sp-coming-soon-foot-dot" aria-hidden="true" />
            <span className="sp-coming-soon-foot-text">{footNote}</span>
          </footer>
        )}
      </article>
    </div>
  );
}
