import type { SidebarMode } from "@t3tools/client-runtime/fork/sidebar-mode";
import * as Schema from "effect/Schema";
import { useState } from "react";

import {
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMinimumWidth,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "../components/threadSidebarWidth";
import { getLocalStorageItem, removeLocalStorageItem } from "../hooks/useLocalStorage";
import { useSidebarMode } from "./sidebarMode";

export const AGENTS_SIDEBAR_WIDTH_STORAGE_KEY = "t3code:sidebar:agents-width";
const AGENTS_SIDEBAR_DEFAULT_WIDTH = 14 * 16;
// The narrowest width at which the search field still shows its whole placeholder beside the switch.
const AGENTS_SIDEBAR_MIN_WIDTH_REM = 12.5;

/** Inbox keeps upstream's width rules; Agents is a narrower roster with its own. */
const SIDEBAR_MODE_WIDTHS: Record<
  SidebarMode,
  {
    readonly storageKey: string;
    readonly initialWidth: (stored: number | null) => number;
    readonly minimumWidth: (brandWidth: number, interfaceFontSize: number) => number;
  }
> = {
  inbox: {
    storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
    initialWidth: resolveInitialThreadSidebarWidth,
    minimumWidth: resolveThreadSidebarMinimumWidth,
  },
  agents: {
    storageKey: AGENTS_SIDEBAR_WIDTH_STORAGE_KEY,
    initialWidth: (stored) =>
      stored === null
        ? AGENTS_SIDEBAR_DEFAULT_WIDTH
        : Math.max(AGENTS_SIDEBAR_MIN_WIDTH_REM * 16, stored),
    // Rows and header controls are sized in rem, and the brand row must still fit.
    minimumWidth: (brandWidth, interfaceFontSize) =>
      Math.max(
        AGENTS_SIDEBAR_MIN_WIDTH_REM * 16,
        AGENTS_SIDEBAR_MIN_WIDTH_REM * interfaceFontSize,
        Math.ceil(brandWidth),
      ),
  },
};

function readStoredWidth(mode: SidebarMode): number {
  const { storageKey, initialWidth } = SIDEBAR_MODE_WIDTHS[mode];
  try {
    return initialWidth(getLocalStorageItem(storageKey, Schema.Finite));
  } catch (error) {
    console.error("Could not read persisted sidebar width.", error);
    return initialWidth(null);
  }
}

/** Each mode's width, remembered on its own; the rail resizes and resets only the shown mode's. */
export function useSidebarModeWidth(input: {
  readonly brandWidth: number;
  readonly interfaceFontSize: number;
}) {
  const [mode] = useSidebarMode();
  const [widthByMode, setWidthByMode] = useState<Record<SidebarMode, number>>(() => ({
    inbox: readStoredWidth("inbox"),
    agents: readStoredWidth("agents"),
  }));
  const { storageKey, initialWidth, minimumWidth } = SIDEBAR_MODE_WIDTHS[mode];
  return {
    width: widthByMode[mode],
    minimumWidth: minimumWidth(input.brandWidth, input.interfaceFontSize),
    storageKey,
    setWidth: (width: number) => setWidthByMode((current) => ({ ...current, [mode]: width })),
    resetWidth: () => {
      try {
        removeLocalStorageItem(storageKey);
      } catch (error) {
        console.error("Could not clear persisted sidebar width.", error);
      }
      setWidthByMode((current) => ({ ...current, [mode]: initialWidth(null) }));
    },
  };
}
