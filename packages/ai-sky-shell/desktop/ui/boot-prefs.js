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
  if (initial.mobileShell === true) {
    root.dataset.spMobileShell = "true";
  }
})();
