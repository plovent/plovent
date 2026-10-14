/**
 * How far an event has got: recorded in the browser, sent to the edge, or landed
 * in the table. Shared by the live client and every component that shows a stage.
 */
export type Stage = "recorded" | "sent" | "landed";
