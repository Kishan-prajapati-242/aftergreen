// Duplicate pairs: pairs of one repository that share the passing run's
// commit, the workflow file and the failed job's name, as when a job failed
// on several commits in a row and one commit fixed it. Each group keeps the
// pair with the lowest failed run ID; the others are its duplicates.

import type { MinedPair } from "../mining.ts";

export type DuplicateGroup = { kept: MinedPair; duplicates: MinedPair[] };

export function duplicateKey(p: MinedPair): string {
  return JSON.stringify([p.repo, p.passing_run.head_sha, p.workflow.path, p.failed_job.name]);
}

// Every pair in exactly one group, groups ordered by repository and then by
// the kept pair's failed run ID. Throws when two pairs share a failed run.
export function groupDuplicates(pairs: MinedPair[]): DuplicateGroup[] {
  const ids = new Set(pairs.map((p) => p.failed_run.id));
  if (ids.size !== pairs.length) throw new Error("two pairs share a failed run");
  const groups = new Map<string, MinedPair[]>();
  for (const p of pairs) groups.set(duplicateKey(p), [...(groups.get(duplicateKey(p)) ?? []), p]);
  return [...groups.values()]
    .map((g) => {
      const sorted = [...g].sort((a, b) => a.failed_run.id - b.failed_run.id);
      return { kept: sorted[0], duplicates: sorted.slice(1) };
    })
    .sort((a, b) => (a.kept.repo < b.kept.repo ? -1 : a.kept.repo > b.kept.repo ? 1 : a.kept.failed_run.id - b.kept.failed_run.id));
}
