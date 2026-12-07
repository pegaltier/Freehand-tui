/**
 * Platform fixes a native entry point installs before the UI starts. Node and the default
 * native builds leave these unset.
 */
export const terminalHooks: {
  /** Runs each time the UI has taken the terminal (raw mode is on). */
  afterEnter?: () => void
} = {}
