import type { Behind } from "./Failure";

// A failure's details for a bug report. A thrown one is every error in its
// cause chain with its stack; messages are the errors' own, and callers keep
// credentials out of them. A refused one is its reason, then each fact it
// was decided from on a line of its own.
export function failureDetails(behind: Behind): string {
  if (behind.kind === "refused")
    return [
      behind.reason,
      ...Object.entries(behind.facts).map(
        ([name, value]) => `${name}: ${value}`,
      ),
    ].join("\n");
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = behind.cause;
  while (!seen.has(current)) {
    seen.add(current);
    const prefix = parts.length ? "Caused by: " : "";
    if (!(current instanceof Error)) {
      parts.push(prefix + String(current));
      break;
    }
    const code = "code" in current ? current.code : undefined;
    const tag =
      typeof code === "string" || typeof code === "number" ? ` [${code}]` : "";
    const heading = `${current.name}${tag}: ${current.message}`;
    const frames = (current.stack ?? "")
      .split("\n")
      .filter((line) => /^\s+at\s/.test(line))
      .join("\n");
    parts.push(prefix + heading + (frames !== "" ? `\n${frames}` : ""));
    if (current.cause === undefined) break;
    current = current.cause;
  }
  return parts.join("\n");
}
