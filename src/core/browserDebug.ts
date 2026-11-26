export function browserDebugEnabled(): boolean {
  const { BROWSER_AGENT_DEBUG } = process.env;
  return BROWSER_AGENT_DEBUG === "1";
}

export function browserDebug(
  event: string,
  fields: Record<string, unknown>,
): void {
  if (!browserDebugEnabled()) return;
  console.error(
    JSON.stringify({
      source: "browser-agent",
      time: new Date().toISOString(),
      event,
      ...fields,
    }),
  );
}
