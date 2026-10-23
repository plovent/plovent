export const DEFAULT_MAX_ASYNC_STEPS = 100
export const DEFAULT_MAX_MEMORY = 64 * 1024 * 1024 // 64 MB
export const DEFAULT_TIMEOUT_MS = 5000 // ms
export const MAX_FUNCTION_ARGS_LENGTH = 300
export const CALLSTACK_LENGTH = 1000
/**
 * Plovent: the operations a millisecond of a timeout allows. A Worker's clock
 * stands still while code runs, so the wall-clock limit alone never fires
 * there; the count bounds the work instead, at a rate below the VM's measured
 * ~37,000 simple operations a millisecond, so it binds no sooner than the
 * clock would in Node.
 */
export const OPS_PER_TIMEOUT_MS = 10_000
