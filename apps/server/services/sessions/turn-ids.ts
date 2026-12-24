/** The stop reason of a turn that a stopping server or agent host cut off. */
export const TURN_INTERRUPTED = "server-stopped";
/** Ends the ID of a turn that sends the same message again. The agent host does nothing for an ID it has seen. */
export const RESEND = ":resend";
export const isResend = (turnId: string | null) => Boolean(turnId?.endsWith(RESEND));
