export async function fetchHealth(signal: AbortSignal): Promise<boolean> {
  const response = await fetch("api/health", { signal });
  if (!response.ok) {
    return false;
  }
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && "ok" in body && body.ok === true;
}
