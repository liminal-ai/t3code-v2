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
// The narrowest widths at which the search field still shows its whole placeholder beside the
// switch. Inbox also fits the project scope button, so it needs a little more than upstream's 13rem.
const INBOX_SIDEBAR_MIN_WIDTH_REM = 14;
const AGENTS_SIDEBAR_MIN_WIDTH_REM = 12.5;

/** The brand row's width with the "Code" suffix and with the mark alone. */
interface SidebarBrandWidths {
  readonly full: number;
  readonly compact: number;
}

// Rows and header controls are sized in rem.
const remFloor = (rem: number, interfaceFontSize: number): number =>
  Math.max(rem * 16, rem * interfaceFontSize);

/** Inbox keeps upstream's width key, default and brand row; Agents is a narrower roster with its own. */
const SIDEBAR_MODE_WIDTHS: Record<
  SidebarMode,
  {
    readonly storageKey: string;
    readonly initialWidth: (stored: number | null) => number;
    readonly minimumWidth: (brand: SidebarBrandWidths, interfaceFontSize: number) => number;
    readonly compactBrand: (brand: SidebarBrandWidths, interfaceFontSize: number) => boolean;
  }
> = {
  inbox: {
    storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
    initialWidth: resolveInitialThreadSidebarWidth,
    minimumWidth: (brand, interfaceFontSize) =>
      Math.max(
        resolveThreadSidebarMinimumWidth(brand.full, interfaceFontSize),
        remFloor(INBOX_SIDEBAR_MIN_WIDTH_REM, interfaceFontSize),
      ),
    compactBrand: () => false,
  },
  agents: {
    storageKey: AGENTS_SIDEBAR_WIDTH_STORAGE_KEY,
    initialWidth: (stored) =>
      stored === null
        ? AGENTS_SIDEBAR_DEFAULT_WIDTH
        : Math.max(AGENTS_SIDEBAR_MIN_WIDTH_REM * 16, stored),
    minimumWidth: (brand, interfaceFontSize) =>
      Math.max(remFloor(AGENTS_SIDEBAR_MIN_WIDTH_REM, interfaceFontSize), Math.ceil(brand.compact)),
    // Beside the macOS traffic lights the full brand row is wider than the roster's floor, so
    // Agents shows the mark alone rather than taking Inbox's width.
    compactBrand: (brand, interfaceFontSize) =>
      brand.full > remFloor(AGENTS_SIDEBAR_MIN_WIDTH_REM, interfaceFontSize),
  },
};

/** The narrowest a view may be at these brand widths and interface font size. */
export function resolveSidebarModeMinimumWidth(
  mode: SidebarMode,
  brand: SidebarBrandWidths,
  interfaceFontSize: number,
): number {
  return SIDEBAR_MODE_WIDTHS[mode].minimumWidth(brand, interfaceFontSize);
}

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
  readonly brand: SidebarBrandWidths;
  readonly interfaceFontSize: number;
}) {
  const [mode] = useSidebarMode();
  const [widthByMode, setWidthByMode] = useState<Record<SidebarMode, number>>(() => ({
    inbox: readStoredWidth("inbox"),
    agents: readStoredWidth("agents"),
  }));
  const { storageKey, initialWidth, minimumWidth, compactBrand } = SIDEBAR_MODE_WIDTHS[mode];
  return {
    width: widthByMode[mode],
    minimumWidth: minimumWidth(input.brand, input.interfaceFontSize),
    compactBrand: compactBrand(input.brand, input.interfaceFontSize),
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
