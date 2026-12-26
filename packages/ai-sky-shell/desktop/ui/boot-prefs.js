(() => {
  const initial = window.__hikooInitialPrefs;
  if (!initial || typeof initial !== "object") return;
  const root = document.documentElement;
  if (initial.frame === "book" || initial.frame === "borderless") {
    root.dataset.spFrame = initial.frame;
  }
  if (initial.theme === "day" || initial.theme === "night") {
    root.dataset.spTheme = initial.theme;
  }
  if (initial.density === "compact" || initial.density === "comfortable") {
    root.dataset.spDensity = initial.density;
  }
  const isMobileShell = initial.mobileShell === true;
  if (isMobileShell) {
    root.dataset.spMobileShell = "true";
  }
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w > 0) {
    const isMobileCompact =
      w <= 768 || (h > 0 && h <= 540 && (isMobileShell || w <= 1024));
    root.dataset.spViewport = isMobileCompact ? "mobile" : w < 1024 ? "tablet" : "desktop";
  }
})();
