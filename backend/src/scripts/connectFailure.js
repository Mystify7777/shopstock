// Shared by the command-line scripts that connect to a database by hand.

/** One readable line instead of a stack trace, with any credentials in the message removed. */
export function connectFailureMessage(err) {
  const reason = String(err?.message ?? err).split('\n')[0].replace(/\/\/[^/\s@]+:[^/\s@]*@/g, '//<credentials>@');
  return `Could not connect to MongoDB: ${reason}\nCheck MONGODB_URI, the database user and password, and (for Atlas) that Network Access allows this machine.`;
}
