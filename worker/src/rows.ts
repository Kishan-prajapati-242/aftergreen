// Investigations as D1 stores them, and as the API shows them.
import { runUrl, type Investigation, type InvestigationDetail, type LogExtent, type LogReceipt } from "../../contracts/ts/account-api-v0.ts";
import { storedSnapshot } from "./snapshot.ts";

export type InvestigationRow = {
  id: string;
  title: string;
  run_owner: string;
  run_repo: string;
  run_id: number;
  run_attempt: number | null;
  run_job_id: number | null;
  created_at: number;
  selected_job_id: number | null;
};

export const INVESTIGATION_COLUMNS = "id, title, run_owner, run_repo, run_id, run_attempt, run_job_id, created_at, selected_job_id";

export function investigation(row: InvestigationRow): Investigation {
  const run = { owner: row.run_owner, repo: row.run_repo, runId: row.run_id, attempt: row.run_attempt, jobId: row.run_job_id };
  return {
    id: row.id,
    title: row.title,
    run: { ...run, url: runUrl(run) },
    createdAt: new Date(row.created_at).toISOString(),
    selectedJobId: row.selected_job_id,
  };
}

// An investigation with its latest run read, if any.
export type DetailRow = InvestigationRow & { read_attempt: number | null; snapshot: string | null };

type ReceiptRow = {
  job_id: number;
  received_at: number;
  received_bytes: number;
  received_sha256: string;
  extent: LogExtent;
  declared_bytes: number | null;
};

// The receipts shown with an investigation: at most one per job.
const RECEIPTS_MAX = 300;

export async function loadDetailRow(db: D1Database, id: string, userId: number): Promise<DetailRow | null> {
  return db
    .prepare(
      `SELECT i.id, i.title, i.run_owner, i.run_repo, i.run_id, i.run_attempt, i.run_job_id, i.created_at, i.selected_job_id,
              r.attempt AS read_attempt, r.snapshot
       FROM investigations i LEFT JOIN run_reads r ON r.investigation_id = i.id
       WHERE i.id = ?1 AND i.user_id = ?2`,
    )
    .bind(id, userId)
    .first<DetailRow>();
}

export async function loadDetail(db: D1Database, id: string, userId: number): Promise<InvestigationDetail | null> {
  const row = await loadDetailRow(db, id, userId);
  if (!row) return null;
  const { results } = await db
    .prepare(
      `SELECT job_id, received_at, received_bytes, received_sha256, extent, declared_bytes FROM log_receipts
       WHERE investigation_id = ?1 ORDER BY received_at DESC, job_id LIMIT ?2`,
    )
    .bind(id, RECEIPTS_MAX)
    .all<ReceiptRow>();
  return detail(row, results);
}

function detail(row: DetailRow, receipts: ReceiptRow[]): InvestigationDetail {
  const logs: LogReceipt[] = receipts.map((r) => ({
    jobId: r.job_id,
    receivedAt: new Date(r.received_at).toISOString(),
    bytes: r.received_bytes,
    sha256: r.received_sha256,
    extent: r.extent,
    declaredBytes: r.declared_bytes,
  }));
  return { ...investigation(row), github: storedSnapshot(row.snapshot), logs };
}
