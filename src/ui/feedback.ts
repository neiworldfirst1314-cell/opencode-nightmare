import { clip } from "./format.js"
import type { Runtime } from "./runtime.js"

export function toast(runtime: Runtime, message: string, variant: "info" | "success" | "warning" | "error"): void {
  try {
    runtime.context.ui.toast.show({ message: clip(message, 220), variant })
  } catch {
    /* toast unavailable */
  }
}

/** Fire a UI action from a mouse handler without surfacing an unhandled rejection. */
export function runAction(promise: Promise<unknown>): void {
  void promise.catch(() => {
    /* dialogs may be unavailable during teardown; the sidebar still shows state */
  })
}
