import { isIOS } from "./pwa";

// Short haptic taps. Android browsers vibrate; Safari on iPhone has no vibration API, but since
// iOS 18 toggling a switch-style checkbox gives the system's own light tick, so a hidden one is
// clicked instead (nothing happens on older iOS). Calls outside a user gesture may stay silent.

export type Haptic = "tick" | "tap" | "success" | "warn";

const PATTERNS: Record<Haptic, number | number[]> = {
  tick: 6,
  tap: 10,
  success: [12, 40, 14],
  warn: [30, 40, 30],
};

let iosSwitch: HTMLLabelElement | null = null;

function iosTick() {
  if (!iosSwitch) {
    const label = document.createElement("label");
    label.setAttribute("aria-hidden", "true");
    label.style.cssText =
      "position:fixed;left:-200px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.setAttribute("switch", "");
    input.tabIndex = -1;
    label.appendChild(input);
    document.body.appendChild(label);
    iosSwitch = label;
  }
  iosSwitch.click();
}

export function haptic(kind: Haptic = "tap") {
  try {
    if (typeof navigator.vibrate === "function") navigator.vibrate(PATTERNS[kind]);
    else if (isIOS) iosTick();
  } catch {
    /* no haptics here */
  }
}
