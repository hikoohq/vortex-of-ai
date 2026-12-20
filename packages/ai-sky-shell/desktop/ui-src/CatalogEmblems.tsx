import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";

interface EmblemProps {
  emblemId: string;
  sigil: string;
  tone: "seal" | "gold" | "ink";
  className?: string;
}

const EN_SIGIL_BY_EMBLEM: Readonly<Record<string, string>> = {
  "written-usage": "U",
  "written-historian": "K",
  feedback: "F",
  master: "H",
};

function resolveLocalizedSigil(emblemId: string, sigil: string, locale: string): string {
  if (!locale.toLowerCase().startsWith("en")) return sigil;
  const mapped = EN_SIGIL_BY_EMBLEM[emblemId];
  if (mapped) return mapped;
  return /[\u4e00-\u9fff]/.test(sigil) ? "·" : sigil;
}

const ACCENT_MAP: Record<"seal" | "gold" | "ink", { soft: string; fill: string }> = {
  gold: { soft: "var(--codex-accent-gold-soft)", fill: "var(--codex-accent-gold)" },
  seal: { soft: "var(--codex-accent-seal-soft)", fill: "var(--codex-accent-seal)" },
  ink: { soft: "var(--codex-accent-ink-soft)", fill: "var(--codex-accent-ink)" },
};

/** Left-margin classical fluted column & scholar lectern watermark (pure SVG line art). */
export function CatalogMarginPillar({ className = "" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 180 420"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {/* Classical lectern & twin archive scrolls crowning the pillar */}
      <g stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        <path d="M56 54h18l6 14H50Z" fill="currentColor" fillOpacity="0.16" />
        <path d="M54 70v32h22V70" fill="currentColor" fillOpacity="0.11" />
        <path d="M46 102h38" />
        <path d="M104 44c8-4 17-4 24 1v46c-7-4-16-4-24 0Z" fill="currentColor" fillOpacity="0.14" />
        <path d="M98 62h38l-4 40h-30Z" fill="currentColor" fillOpacity="0.09" />
        <circle cx="65" cy="42" r="7" fill="currentColor" fillOpacity="0.16" />
        <circle cx="116" cy="34" r="6" fill="currentColor" fillOpacity="0.14" />
        <path d="M77 62h18" strokeDasharray="2 3" />
      </g>
      {/* Pediment & entablature */}
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="26" y="106" width="128" height="10" rx="2" fill="currentColor" fillOpacity="0.12" />
        <path d="M34 116h112l-6 12H40Z" fill="currentColor" fillOpacity="0.07" />
        <rect x="38" y="128" width="104" height="36" fill="currentColor" fillOpacity="0.06" />
        <path d="M46 135h88M46 157h88" strokeWidth="1" strokeOpacity="0.65" />
        {/* Eight-point celestial star medallion */}
        <path
          d="M90 135l2.4 8.2 8.2 2.4-8.2 2.4-2.4 8.2-2.4-8.2-8.2-2.4 8.2-2.4Z"
          fill="currentColor"
          fillOpacity="0.28"
        />
        <circle cx="90" cy="145.6" r="12" strokeWidth="1" strokeOpacity="0.55" />
        <path d="M36 164h108v9H36Z" fill="currentColor" fillOpacity="0.12" />
        {/* Fluted column shaft */}
        <rect x="44" y="173" width="92" height="202" fill="currentColor" fillOpacity="0.04" />
        <path d="M58 182v184M74 182v184M90 182v184M106 182v184M122 182v184" strokeWidth="1.15" strokeOpacity="0.6" />
        <path d="M62 182c0 8 8 8 8 0M78 182c0 8 8 8 8 0M94 182c0 8 8 8 8 0M110 182c0 8 8 8 8 0" strokeWidth="1" strokeOpacity="0.55" />
        {/* Stepped plinth base */}
        <rect x="34" y="375" width="112" height="12" rx="1.5" fill="currentColor" fillOpacity="0.11" />
        <rect x="24" y="387" width="132" height="14" rx="1.5" fill="currentColor" fillOpacity="0.14" />
        <path d="M18 401h144" strokeWidth="1.6" />
      </g>
    </svg>
  );
}

/** Original paper-ink-gold collector's emblem plates for Hikoo volumes. */
export function CatalogEmblem({ emblemId, sigil, tone, className = "" }: EmblemProps) {
  const locale = useUiLocale();
  const palette = ACCENT_MAP[tone];
  const displaySigil = resolveLocalizedSigil(emblemId, sigil, locale);

  return (
    <svg
      className={className}
      viewBox="0 0 120 120"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {/* Subtle parchment/starry aura backdrop inside each plate */}
      <circle cx="60" cy="60" r="44" fill={palette.soft} />
      <circle cx="60" cy="60" r="49" stroke="var(--codex-gold)" strokeOpacity="0.28" strokeWidth="0.9" strokeDasharray="2 3" />
      {/* Corner botanical ticks */}
      <path
        d="M14 22v-8h8M106 22v-8h-8M14 98v8h8M106 98v8h-8"
        stroke="var(--codex-gold)"
        strokeOpacity="0.5"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
      {renderMotif(emblemId, displaySigil, palette)}
    </svg>
  );
}

function renderMotif(
  emblemId: string,
  sigil: string,
  p: { soft: string; fill: string },
) {
  switch (emblemId) {
    case "master":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Celestial rays */}
          <path
            d="M60 15v10M60 95v10M15 60h10M95 60h10M29 29l7 7M84 84l7 7M91 29l-7 7M36 84l-7 7"
            stroke="var(--codex-gold)"
            strokeOpacity="0.45"
            strokeWidth="1.2"
          />
          {/* Open illuminated codex */}
          <path
            d="M26 48c12-4 24-2 34 6 10-8 22-10 34-6v36c-12-4-24-2-34 6-10-8-22-10-34-6Z"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <path d="M60 54v36" stroke="var(--codex-gold)" strokeWidth="1.4" />
          <path d="M34 58c7-1.5 14-.5 20 3M34 66c7-1.5 14-.5 20 3M66 61c6-3.5 13-4.5 20-3M66 69c6-3.5 13-4.5 20-3" stroke="var(--codex-ink)" strokeOpacity="0.45" strokeWidth="1.2" />
          {/* Golden quill & four-point star */}
          <path
            d="M84 24c-11 4-20 14-24 27 8-2 17-7 23-16 2.5-3.7 3-7.4 1-11Z"
            fill={p.fill}
            fillOpacity="0.82"
            stroke="var(--codex-ink)"
            strokeWidth="1.35"
          />
          <path d="M81 28L55 58" stroke="var(--codex-gold)" strokeWidth="1.4" />
          <path d="M60 22l2.6 6.8 6.8 2.6-6.8 2.6L60 40.8l-2.6-6.8-6.8-2.6 6.8-2.6Z" fill="var(--codex-gold)" />
        </g>
      );

    case "written-chat":
    case "hikoo.as-ai-has-written":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Open chronicle scroll with conversation ink lines */}
          <path
            d="M24 52c13-4 25-1.5 36 6 11-7.5 23-10 36-6v34c-13-4-25-1.5-36 6-11-7.5-23-10-36-6Z"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.65"
          />
          <path d="M60 58v34" stroke="var(--codex-gold)" strokeWidth="1.4" />
          <path d="M33 62h18M33 70h16M69 62h18M69 70h14" stroke="var(--codex-ink)" strokeOpacity="0.45" strokeWidth="1.3" />
          {/* Golden quill writing across the page */}
          <path
            d="M84 23c-10 4-19 13-22 25 8-2 16-7 21-15 2.4-3.6 2.8-7 1-10Z"
            fill="var(--codex-accent-gold)"
            fillOpacity="0.82"
            stroke="var(--codex-ink)"
            strokeWidth="1.3"
          />
          <path d="M81 27 56 54" stroke="var(--codex-gold)" strokeWidth="1.4" />
          <circle cx="42" cy="38" r="3.5" fill="var(--codex-accent-seal)" fillOpacity="0.8" />
        </g>
      );

    case "written-secretary":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Laurel wreath halo & personal attendant portrait medallion */}
          <circle cx="60" cy="58" r="32" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.55" />
          <circle cx="60" cy="58" r="25" stroke="var(--codex-gold)" strokeWidth="1.15" strokeDasharray="2.5 3" />
          <circle cx="60" cy="49" r="9.5" fill="var(--codex-accent-gold)" fillOpacity="0.45" stroke="var(--codex-ink)" strokeWidth="1.45" />
          <path d="M41 79c4-11 12-16 19-16s15 5 19 16" fill="var(--codex-accent-ink)" fillOpacity="0.22" stroke="var(--codex-ink)" strokeWidth="1.5" />
          {/* Guiding star crest */}
          <path d="M85 24l2.8 7.2 7.2 2.8-7.2 2.8L85 44l-2.8-7.2-7.2-2.8 7.2-2.8Z" fill="var(--codex-gold)" stroke="var(--codex-ink)" strokeWidth="1.05" />
        </g>
      );

    case "written-groups":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Council constellation ring */}
          <circle cx="60" cy="62" r="30" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.55" />
          <path d="M40 70 60 39l20 31Z" fill={p.soft} stroke="var(--codex-gold)" strokeWidth="1.4" />
          <circle cx="60" cy="39" r="7" fill="var(--codex-accent-gold)" fillOpacity="0.86" stroke="var(--codex-ink)" strokeWidth="1.35" />
          <circle cx="40" cy="70" r="6.5" fill="var(--codex-accent-seal)" fillOpacity="0.82" stroke="var(--codex-ink)" strokeWidth="1.35" />
          <circle cx="80" cy="70" r="6.5" fill="var(--codex-accent-ink)" fillOpacity="0.82" stroke="var(--codex-ink)" strokeWidth="1.35" />
          <circle cx="60" cy="60" r="3.2" fill="var(--codex-gold)" />
        </g>
      );

    case "written-templates":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Architectural team blueprint sheet */}
          <rect x="27" y="26" width="66" height="68" rx="3" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.6" />
          <rect x="35" y="35" width="21" height="19" rx="1.5" fill="var(--codex-accent-gold)" fillOpacity="0.45" stroke="var(--codex-ink)" strokeWidth="1.3" />
          <rect x="64" y="35" width="21" height="19" rx="1.5" fill="var(--codex-accent-ink)" fillOpacity="0.38" stroke="var(--codex-ink)" strokeWidth="1.3" />
          <rect x="35" y="62" width="50" height="22" rx="1.5" fill="var(--codex-accent-seal)" fillOpacity="0.24" stroke="var(--codex-gold)" strokeWidth="1.35" />
          <path d="M43 73h34M56 44h8" stroke="var(--codex-ink)" strokeOpacity="0.6" strokeWidth="1.35" />
        </g>
      );

    case "hikoo.library-of-ai":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Classical library arch */}
          <path
            d="M30 92V54a30 30 0 0 1 60 0v38"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <path d="M24 92h72" stroke="var(--codex-gold)" strokeWidth="1.8" />
          {/* Three archive shelves / bound spines */}
          <rect x="41" y="58" width="10" height="34" rx="1.5" fill="var(--codex-accent-seal)" fillOpacity="0.72" stroke="var(--codex-ink)" strokeWidth="1.3" />
          <rect x="55" y="50" width="11" height="42" rx="1.5" fill="var(--codex-accent-gold)" fillOpacity="0.78" stroke="var(--codex-ink)" strokeWidth="1.3" />
          <rect x="70" y="61" width="10" height="31" rx="1.5" fill="var(--codex-accent-ink)" fillOpacity="0.72" stroke="var(--codex-ink)" strokeWidth="1.3" />
          {/* Worktree branching crest at top of arch */}
          <path d="M60 44V31M60 36l-9-5M60 36l9-5" stroke="var(--codex-gold)" strokeWidth="1.5" />
          <circle cx="60" cy="28" r="2.6" fill="var(--codex-gold)" />
          <circle cx="49" cy="30" r="2.3" fill="var(--codex-accent-seal)" />
          <circle cx="71" cy="30" r="2.3" fill="var(--codex-accent-ink)" />
        </g>
      );

    case "hikoo.path-of-ai":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Celestial astrolabe rings */}
          <circle cx="60" cy="60" r="34" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.6" />
          <circle cx="60" cy="60" r="26" stroke="var(--codex-gold)" strokeWidth="1.2" strokeDasharray="3 3" />
          <path d="M60 20v8M60 92v8M20 60h8M92 60h8" stroke="var(--codex-gold)" strokeWidth="1.5" />
          {/* Compass rose needle */}
          <polygon points="60,30 67,60 60,54 53,60" fill="var(--codex-accent-seal)" stroke="var(--codex-ink)" strokeWidth="1.3" />
          <polygon points="60,90 67,60 60,66 53,60" fill="var(--codex-accent-gold)" fillOpacity="0.75" stroke="var(--codex-ink)" strokeWidth="1.3" />
          <polygon points="90,60 60,54 66,60 60,66" fill="var(--codex-accent-ink)" fillOpacity="0.65" stroke="var(--codex-ink)" strokeWidth="1.15" />
          <polygon points="30,60 60,54 54,60 60,66" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.15" />
          <circle cx="60" cy="60" r="4.5" fill="var(--codex-gold)" stroke="var(--codex-ink)" strokeWidth="1.3" />
        </g>
      );

    case "hikoo.gate-of-ai":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Grand sanctuary gateway */}
          <path
            d="M28 92V56a32 32 0 0 1 64 0v36"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.65"
          />
          <path
            d="M41 92V60a19 19 0 0 1 38 0v32"
            fill={p.soft}
            stroke="var(--codex-gold)"
            strokeWidth="1.5"
          />
          <path d="M22 92h76" stroke="var(--codex-ink)" strokeWidth="1.7" />
          {/* Converging starlight routes through the gate */}
          <path d="M60 44v48M47 89c2-14 6-26 13-35M73 89c-2-14-6-26-13-35" stroke="var(--codex-accent-ink)" strokeWidth="1.45" />
          <path d="M60 28l3 7 7 3-7 3-3 7-3-7-7-3 7-3Z" fill="var(--codex-gold)" stroke="var(--codex-ink)" strokeWidth="1.1" />
          <circle cx="60" cy="62" r="4" fill="var(--codex-accent-gold)" stroke="var(--codex-ink)" strokeWidth="1.25" />
        </g>
      );

    case "hikoo.hand-of-ai":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Layered skill & MCP craft tablets */}
          <polygon
            points="60,26 94,43 60,60 26,43"
            fill="var(--codex-accent-gold)"
            fillOpacity="0.65"
            stroke="var(--codex-ink)"
            strokeWidth="1.55"
          />
          <path
            d="M26 57l34 17 34-17"
            fill="none"
            stroke="var(--codex-ink)"
            strokeWidth="1.65"
          />
          <path
            d="M26 71l34 17 34-17"
            fill="none"
            stroke="var(--codex-accent-ink)"
            strokeWidth="1.65"
          />
          {/* Precision astrolabe node */}
          <circle cx="60" cy="43" r="8" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.35" />
          <path d="M60 37v12M54 43h12" stroke="var(--codex-gold)" strokeWidth="1.5" />
          <circle cx="60" cy="94" r="3" fill="var(--codex-gold)" />
        </g>
      );

    case "hikoo.echoes-of-ai":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Concentric echo ripples */}
          <circle cx="60" cy="62" r="33" stroke="var(--codex-gold)" strokeOpacity="0.4" strokeWidth="1.15" />
          <circle cx="60" cy="62" r="24" stroke="var(--codex-accent-ink)" strokeOpacity="0.45" strokeWidth="1.25" />
          {/* Classical hourglass */}
          <path d="M42 30h36M42 92h36" stroke="var(--codex-ink)" strokeWidth="1.8" />
          <path
            d="M46 30c0 17 14 23 14 31s-14 14-14 31h28c0-17-14-23-14-31s14-14 14-31Z"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.55"
          />
          <path d="M51 40h18l-9 13Z" fill="var(--codex-accent-gold)" fillOpacity="0.82" />
          <path d="M60 72l10 16H50Z" fill="var(--codex-accent-ink)" fillOpacity="0.65" />
          <circle cx="60" cy="64" r="2" fill="var(--codex-gold)" />
        </g>
      );

    case "cli-workbench":
    case "harness":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Precision brass console frame & verified command glyph */}
          <rect x="24" y="30" width="72" height="58" rx="5" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.65" />
          <path d="M24 44h72" stroke="var(--codex-gold)" strokeWidth="1.35" />
          <circle cx="33" cy="37" r="2" fill="var(--codex-accent-seal)" />
          <circle cx="41" cy="37" r="2" fill="var(--codex-accent-gold)" />
          <circle cx="49" cy="37" r="2" fill="var(--codex-accent-ink)" />
          <path d="m38 57 12 9-12 9" stroke="var(--codex-accent-gold)" strokeWidth="2.2" />
          <path d="M56 75h24" stroke="var(--codex-ink)" strokeWidth="2" />
          <circle cx="83" cy="58" r="7.5" fill="var(--codex-accent-gold)" fillOpacity="0.32" stroke="var(--codex-gold)" strokeWidth="1.25" />
          <path d="m79.5 58 2.4 2.4 4.6-4.8" stroke="var(--codex-ink)" strokeWidth="1.5" />
        </g>
      );

    case "written-historian":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Illuminated chronicle scroll with three-tier knowledge lines and vermilion seal */}
          <rect
            x="28"
            y="24"
            width="64"
            height="72"
            rx="6"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <path d="M24 34h72M24 86h72" stroke="var(--codex-gold)" strokeWidth="1.35" />
          <path d="M40 46h40M40 56h32M40 66h22" stroke="var(--codex-ink)" strokeOpacity="0.58" strokeWidth="1.5" />
          {/* Vermilion historian seal stamp */}
          <rect
            x="64"
            y="60"
            width="20"
            height="20"
            rx="3"
            fill={p.fill}
            fillOpacity="0.88"
            stroke="var(--codex-ink)"
            strokeWidth="1.25"
          />
          <text
            x="74"
            y="74.5"
            textAnchor="middle"
            fill="var(--codex-seal-ink)"
            fontFamily="var(--sp-font-title)"
            fontSize="12"
            fontWeight="700"
          >
            {sigil}
          </text>
        </g>
      );

    case "written-usage":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Illuminated ledger tablet with token bars, pulse curve, and gold sigil */}
          <rect
            x="24"
            y="28"
            width="72"
            height="64"
            rx="6"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <path d="M24 41h72" stroke="var(--codex-gold)" strokeWidth="1.3" />
          {/* Ledger bar columns */}
          <rect x="34" y="66" width="9" height="16" rx="1.5" fill={p.fill} fillOpacity="0.45" stroke="var(--codex-ink)" strokeWidth="1.2" />
          <rect x="48" y="56" width="9" height="26" rx="1.5" fill={p.fill} fillOpacity="0.72" stroke="var(--codex-ink)" strokeWidth="1.2" />
          <rect x="62" y="48" width="9" height="34" rx="1.5" fill={p.fill} fillOpacity="0.9" stroke="var(--codex-ink)" strokeWidth="1.2" />
          {/* Pulse line across top */}
          <path d="M32 58l12-8 12 4 14-10" stroke="var(--codex-ink)" strokeWidth="1.45" />
          <circle cx="70" cy="44" r="2.4" fill={p.fill} stroke="var(--codex-ink)" strokeWidth="1.1" />
          {/* Collector gold seal stamp */}
          <rect
            x="71"
            y="64"
            width="19"
            height="19"
            rx="3"
            fill={p.fill}
            fillOpacity="0.92"
            stroke="var(--codex-ink)"
            strokeWidth="1.2"
          />
          <text
            x="80.5"
            y="77.8"
            textAnchor="middle"
            fill="var(--codex-seal-ink)"
            fontFamily="var(--sp-font-title)"
            fontSize="11.5"
            fontWeight="700"
          >
            {sigil}
          </text>
        </g>
      );

    case "market":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <path
            d="M24 44 L31 24 H89 L96 44 Z"
            fill={p.fill}
            fillOpacity="0.9"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <rect
            x="28"
            y="44"
            width="64"
            height="52"
            rx="5"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <path d="M24 44 C24 53 38 53 40 44 C42 53 58 53 60 44 C62 53 78 53 80 44 C82 53 96 53 96 44" fill="none" stroke="var(--codex-ink)" strokeWidth="1.5" />
          <rect x="48" y="64" width="24" height="32" rx="3" fill="var(--codex-accent-gold)" fillOpacity="0.35" stroke="var(--codex-ink)" strokeWidth="1.4" />
          <circle cx="67" cy="80" r="2.2" fill="var(--codex-ink)" />
        </g>
      );

    case "evaluation":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <rect
            x="28"
            y="22"
            width="64"
            height="76"
            rx="7"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <rect
            x="45"
            y="16"
            width="30"
            height="12"
            rx="4"
            fill="var(--codex-accent-gold)"
            fillOpacity="0.4"
            stroke="var(--codex-ink)"
            strokeWidth="1.4"
          />
          <path d="M40 44h40M40 56h28M40 68h20" stroke="var(--codex-ink)" strokeOpacity="0.6" strokeWidth="1.5" />
          <circle cx="76" cy="72" r="13" fill={p.fill} fillOpacity="0.9" stroke="var(--codex-ink)" strokeWidth="1.4" />
          <path d="m70 72 4 4 8-8.5" stroke="var(--codex-seal-ink)" strokeWidth="2.1" fill="none" />
        </g>
      );

    case "feedback":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Parchment dispatch envelope framed by capture viewfinder corners & wax seal */}
          <rect
            x="24"
            y="32"
            width="72"
            height="54"
            rx="5"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <path d="M26 36l34 26 34-26" stroke="var(--codex-gold)" strokeWidth="1.45" />
          <path d="M34 74h22M34 66h14" stroke="var(--codex-ink)" strokeOpacity="0.45" strokeWidth="1.3" />
          <path d="M18 34v-8h8M102 34v-8h-8M18 84v8h8M102 84v8h-8" stroke="var(--codex-gold)" strokeWidth="1.4" />
          <circle cx="76" cy="68" r="12" fill={p.fill} fillOpacity="0.9" stroke="var(--codex-ink)" strokeWidth="1.25" />
          <text
            x="76"
            y="72.5"
            textAnchor="middle"
            fill="var(--codex-seal-ink)"
            fontFamily="var(--sp-font-title)"
            fontSize="12"
            fontWeight="700"
          >
            {sigil}
          </text>
        </g>
      );

    case "settings":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Astronomical dial & twin calibrated sliders */}
          <circle cx="60" cy="60" r="32" fill="var(--codex-plate-paper)" stroke="var(--codex-ink)" strokeWidth="1.55" />
          <path d="M36 48h48M36 60h48M36 72h48" stroke="var(--codex-gold)" strokeWidth="1.5" />
          <circle cx="49" cy="48" r="5" fill="var(--codex-accent-gold)" stroke="var(--codex-ink)" strokeWidth="1.4" />
          <circle cx="71" cy="60" r="5" fill="var(--codex-accent-ink)" stroke="var(--codex-ink)" strokeWidth="1.4" />
          <circle cx="54" cy="72" r="5" fill="var(--codex-accent-seal)" stroke="var(--codex-ink)" strokeWidth="1.4" />
          <path d="M60 21v7M60 92v7M21 60h7M92 60h7" stroke="var(--codex-ink)" strokeOpacity="0.45" strokeWidth="1.3" />
        </g>
      );

    default:
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          {/* Ex-libris double-framed collector seal for third-party / market plugins */}
          <rect
            x="28"
            y="26"
            width="64"
            height="68"
            rx="4"
            fill="var(--codex-plate-paper)"
            stroke="var(--codex-ink)"
            strokeWidth="1.6"
          />
          <rect
            x="34"
            y="32"
            width="52"
            height="56"
            rx="2"
            fill={p.soft}
            stroke="var(--codex-gold)"
            strokeWidth="1.2"
          />
          <rect
            x="43"
            y="43"
            width="34"
            height="34"
            rx="3"
            fill={p.fill}
            fillOpacity="0.88"
            stroke="var(--codex-ink)"
            strokeWidth="1.2"
          />
          <text
            x="60"
            y="67"
            textAnchor="middle"
            fill="var(--codex-seal-ink)"
            fontFamily="var(--sp-font-title)"
            fontSize="22"
            fontWeight="700"
          >
            {sigil}
          </text>
        </g>
      );
  }
}
