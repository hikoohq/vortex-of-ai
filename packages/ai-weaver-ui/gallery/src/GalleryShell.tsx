import { useEffect, useRef, useState } from "react";
import { useUiLocale } from "../../src/react/index.js";
import {
  SETTINGS_MESSAGE,
  applySettings,
  settingsQuery,
  type GallerySettings,
  type GalleryWidth,
} from "./settings.js";

interface Choice<V> {
  value: V;
  zh: string;
  en: string;
}

function Segmented<V extends string | number>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: V;
  choices: readonly Choice<V>[];
  onChange: (value: V) => void;
}) {
  const en = useUiLocale().startsWith("en");
  return (
    <div className="gallery-control" role="radiogroup" aria-label={label}>
      <span className="gallery-control-label" aria-hidden="true">{label}</span>
      <div className="paper-chips">
        {choices.map((choice) => (
          <button
            key={String(choice.value)}
            type="button"
            role="radio"
            className="paper-chip"
            aria-checked={choice.value === value}
            onClick={() => onChange(choice.value)}
          >
            {en ? choice.en : choice.zh}
          </button>
        ))}
      </div>
    </div>
  );
}

const WIDTHS: readonly Choice<GalleryWidth>[] = [
  { value: 1440, zh: "宽屏 1440", en: "Wide 1440" },
  { value: 900, zh: "平板 900", en: "Tablet 900" },
  { value: 390, zh: "手机 390", en: "Phone 390" },
];

/** Debug bar plus a real-width iframe, so media queries see the chosen device. */
export function GalleryShell({ initial }: { initial: GallerySettings }) {
  const [settings, setSettings] = useState(initial);
  const [initialTab] = useState(() => new URLSearchParams(window.location.search).get("tab"));
  const [frameSrc] = useState(() => {
    const extra = initialTab ? `&tab=${encodeURIComponent(initialTab)}` : "";
    return `?frame=1&${settingsQuery(initial)}${extra}${window.location.hash}`;
  });
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const en = useUiLocale().startsWith("en");

  useEffect(() => {
    applySettings(settings, false);
    frameRef.current?.contentWindow?.postMessage({ type: SETTINGS_MESSAGE, settings }, window.location.origin);
    const url = new URL(window.location.href);
    const extra = initialTab ? `&tab=${encodeURIComponent(initialTab)}` : "";
    url.search = `${settingsQuery(settings)}${extra}`;
    window.history.replaceState(null, "", url);
  }, [initialTab, settings]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      setStage({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const patch = (next: Partial<GallerySettings>) => setSettings((cur) => ({ ...cur, ...next }));
  const scale = stage.width ? Math.min(1, stage.width / settings.width) : 1;
  const frameHeight = settings.width === 390 ? Math.min(844, stage.height / scale) : stage.height / scale;

  return (
    <div className="gallery-shell">
      <header className="gallery-bar">
        <strong className="gallery-title">{en ? "Hikoo 2.0 · Component gallery" : "Hikoo 2.0 · 公共组件样张"}</strong>
        <Segmented
          label={en ? "Theme" : "主题"}
          value={settings.theme}
          choices={[{ value: "day", zh: "日间", en: "Day" }, { value: "night", zh: "夜间", en: "Night" }]}
          onChange={(theme) => patch({ theme })}
        />
        <Segmented
          label={en ? "Language" : "语言"}
          value={settings.locale}
          choices={[{ value: "zh-CN", zh: "中文", en: "中文" }, { value: "en", zh: "English", en: "English" }]}
          onChange={(locale) => patch({ locale })}
        />
        <Segmented
          label={en ? "Host" : "宿主"}
          value={settings.surface}
          choices={[{ value: "embedded", zh: "嵌入主应用", en: "Embedded" }, { value: "standalone", zh: "独立窗口", en: "Standalone" }]}
          onChange={(surface) => patch({ surface })}
        />
        <Segmented label={en ? "Width" : "宽度"} value={settings.width} choices={WIDTHS} onChange={(width) => patch({ width })} />
        <Segmented
          label={en ? "Motion" : "动效"}
          value={settings.motion}
          choices={[{ value: "system", zh: "标准", en: "Standard" }, { value: "reduced", zh: "极简", en: "Reduced" }]}
          onChange={(motion) => patch({ motion })}
        />
        <Segmented
          label={en ? "Sound" : "音效"}
          value={settings.sound ? "on" : "off"}
          choices={[{ value: "off", zh: "关", en: "Off" }, { value: "on", zh: "开", en: "On" }]}
          onChange={(val) => patch({ sound: val === "on" })}
        />
      </header>
      <div className="gallery-stage" ref={stageRef}>
        <div
          className="gallery-device"
          data-width={settings.width}
          style={{ width: settings.width * scale, height: frameHeight * scale }}
        >
          <iframe
            ref={frameRef}
            title={en ? "Sample app" : "示例应用"}
            src={frameSrc}
            style={{ width: settings.width, height: frameHeight, transform: `scale(${scale})` }}
            onLoad={() =>
              frameRef.current?.contentWindow?.postMessage({ type: SETTINGS_MESSAGE, settings }, window.location.origin)
            }
          />
        </div>
      </div>
    </div>
  );
}
