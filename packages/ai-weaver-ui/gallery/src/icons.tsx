import type { ReactNode } from "react";

function icon(path: ReactNode) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      {path}
    </svg>
  );
}

export const TAB_ICONS: Record<string, ReactNode> = {
  gateway: icon(<><circle cx="12" cy="12" r="7.5" /><path d="M4.5 12h15M12 4.5c2.2 2.3 3 4.8 3 7.5s-.8 5.2-3 7.5c-2.2-2.3-3-4.8-3-7.5s.8-5.2 3-7.5Z" /></>),
  identity: icon(<><circle cx="12" cy="9" r="3.5" /><path d="M5.5 19c1.2-3.2 3.6-4.8 6.5-4.8s5.3 1.6 6.5 4.8" /></>),
  tools: icon(<><path d="M14.5 5.5a4 4 0 0 0-5 5L4.5 15.5l4 4 5-5a4 4 0 0 0 5-5l-2.5 2.5-2.5-.5-.5-2.5Z" /></>),
  workspace: icon(<><path d="M4.5 7.5h5l1.5 1.5h8.5v9.5h-15Z" /></>),
  market: icon(<><path d="M5 9.5h14l-1 9.5H6Z" /><path d="M9 9.5V8a3 3 0 0 1 6 0v1.5" /></>),
  harness: icon(<><rect x="4.5" y="5.5" width="15" height="13" rx="2" /><path d="m8 10 2.5 2L8 14M12.5 14.5h3.5" /></>),
  settings: icon(<><circle cx="12" cy="12" r="2.8" /><path d="M12 4.5v2M12 17.5v2M4.5 12h2M17.5 12h2M6.7 6.7l1.4 1.4M15.9 15.9l1.4 1.4M6.7 17.3l1.4-1.4M15.9 8.1l1.4-1.4" /></>),
};
