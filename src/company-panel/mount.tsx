/**
 * Mount the company panel as a React root inside the framework-less shell
 * (K9: new complex screens are React islands; ui.ts stays the entry point).
 */
import { createRoot } from "react-dom/client";
import type { Translator } from "../i18n";
import { createPanelApi, type PanelTransport } from "./api";
import { CompanyPanel } from "./CompanyPanel";
import { createPanelStore, type PanelData, type PanelStoreOptions } from "./store";

export interface CompanyPanelHandle {
  /** Start (load + live events) or stop (close the event stream) with the surface. */
  setActive(active: boolean): void;
  /** Read-only snapshot for the title-bar "Now" panel. */
  state(): PanelData;
  /** Store changes (for the open "Now" panel); returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
  discardReview(): void;
  unmount(): void;
}

export function mountCompanyPanel(
  container: HTMLElement,
  deps: { t: Translator; locale: string; transport: PanelTransport; canReview: () => boolean; openConversation?: (conversationId: string) => void; made?: PanelStoreOptions["made"]; mine?: PanelStoreOptions["mine"] },
): CompanyPanelHandle {
  let guideTasks = false;
  try { guideTasks = localStorage.getItem("bv.flags.firstTask") === "1"; } catch { /* default off */ }
  let workerControls = false;
  try { workerControls = localStorage.getItem("bv.flags.workerControls") === "1"; } catch { /* default off */ }
  const store = createPanelStore(createPanelApi(deps.transport), { initial: { guideTasks, workerControls }, canReview: deps.canReview, openConversation: deps.openConversation, made: deps.made, mine: deps.mine });
  const root = createRoot(container);
  root.render(<CompanyPanel t={deps.t} locale={deps.locale} store={store} />);
  return {
    discardReview: () => store.getState().reviewTask(null),
    state: () => store.getState(),
    subscribe: (listener) => store.subscribe(() => listener()),
    setActive(active) { if (active) store.getState().start(); else store.getState().stop(); },
    unmount() { store.getState().stop(); root.unmount(); },
  };
}
