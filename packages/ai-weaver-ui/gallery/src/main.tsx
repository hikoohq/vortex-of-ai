import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { UiBridgeProvider } from "../../src/react/index.js";
import { GalleryFrame } from "./GalleryFrame.js";
import { GalleryShell } from "./GalleryShell.js";
import { applySettings, readFrameStart, readSettings } from "./settings.js";

const params = new URLSearchParams(window.location.search);
const frame = params.has("frame");
const settings = readSettings(params);
applySettings(settings, frame);
document.documentElement.dataset.gallery = frame ? "frame" : "shell";

const host = document.getElementById("app");
if (host) {
  createRoot(host).render(
    <StrictMode>
      <UiBridgeProvider bridge={null}>
        {frame ? <GalleryFrame initial={settings} start={readFrameStart(params)} /> : <GalleryShell initial={settings} />}
      </UiBridgeProvider>
    </StrictMode>,
  );
}
