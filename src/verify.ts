// Independent goal verification: the planner saying {"do":"done"} is a
// claim, not proof. A caller-supplied spec is checked against fresh page
// state (snapshot + body text + extracted values) by code the model does
// not control. False done => replan with the failure in context; goal
// actually achieved but model forgot done => accepted on evidence.
import type { GoalVerification, Snapshot, VerificationResult } from "./types.ts";

export function verifyGoal(
  spec: GoalVerification,
  snapshot: Snapshot | null,
  extracted: Record<string, string>,
  pageText = "",
): VerificationResult {
  const checks: string[] = [];
  const failures: string[] = [];
  const haystack = [
    snapshot?.title ?? "", snapshot?.url ?? "", pageText,
    ...(snapshot?.nodes.flatMap((n) => [n.name, n.value ?? ""]) ?? []),
  ].join("\n").toLowerCase();

  const texts = spec.text === undefined ? [] :
    Array.isArray(spec.text) ? spec.text : [spec.text];
  for (const t of texts) {
    if (haystack.includes(t.toLowerCase())) checks.push(`text present: "${t}"`);
    else failures.push(`expected text not on page: "${t}"`);
  }
  if (spec.url_contains) {
    if ((snapshot?.url ?? "").includes(spec.url_contains)) {
      checks.push(`url contains: "${spec.url_contains}"`);
    } else {
      failures.push(`url "${snapshot?.url ?? ""}" does not contain "${spec.url_contains}"`);
    }
  }
  for (const [k, v] of Object.entries(spec.extracted ?? {})) {
    if ((extracted[k] ?? "").includes(v)) checks.push(`extracted ${k} contains "${v}"`);
    else failures.push(`extracted ${k}="${extracted[k] ?? ""}" does not contain "${v}"`);
  }
  if (!checks.length && !failures.length) {
    failures.push("empty verification spec proves nothing");
  }
  return { ok: failures.length === 0, checks, failures };
}
