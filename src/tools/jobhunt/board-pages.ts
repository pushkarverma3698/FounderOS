/**
 * The pages of one board, in the order they are worth asking for (T-149).
 *
 * Workday refuses ~92% of the VPS's requests, each one independently, so a five-page board almost
 * never answers in full. Two rules follow: ask for the target market first, and keep what already
 * arrived when a later page is refused. Throwing the first page away cost every large employer.
 */
import type { AtsAdapter, BoardRequest, NormalizedJob } from "./adapters/types.js";
import type { FreeBoard } from "./free-boards.js";
import { HttpStatusError } from "./free-ats-transport.js";
import { PacingBudgetError, WorkdayPausedError } from "./workday-pacing.js";

/** The platform declined to serve more right now. Anything else is a real fault and still fails the board. */
function isRefusal(err: unknown): boolean {
  if (err instanceof PacingBudgetError || err instanceof WorkdayPausedError) return true;
  return err instanceof HttpStatusError && err.status === 429;
}

/** Ask for the board's pages. Throws only when nothing arrived, or on a fault that is not a refusal. */
export async function fetchBoardPages(
  adapter: AtsAdapter,
  board: FreeBoard,
  ask: (url: string, request?: BoardRequest) => Promise<unknown>,
): Promise<unknown[]> {
  const paging = adapter.paging;
  const maxPages = paging?.maxPages ?? 1;
  const payloads: unknown[] = [];

  /** Page until the reported total or `limit`; one request when the platform does not page. */
  const readPages = async (limit: number, requestAt: (offset: number) => BoardRequest | undefined): Promise<void> => {
    for (let page = 0; page < limit; page++) {
      const offset = page * (paging?.pageSize ?? 0);
      const request = requestAt(offset);
      const payload = await ask(request?.url ?? adapter.getBoardUrl(board), request);
      payloads.push(payload);

      // Stop at the real end of the board rather than always spending maxPages.
      // An unknown total stops after this page: guessing there is more would poll
      // a third party for nothing on every board that does not report one.
      if (!paging) break;
      const total = adapter.totalFrom?.(payload) ?? null;
      if (total === null || offset + paging.pageSize >= total) break;
    }
  };

  try {
    const market = adapter.getMarketRequest?.(board, 0) ?? null;
    if (market) await readPages(maxPages - 1, (offset) => adapter.getMarketRequest?.(board, offset) ?? undefined);
    // After a market read one newest-first page is enough: it catches a posting that names only a city.
    await readPages(market ? 1 : maxPages, (offset) => adapter.getBoardRequest?.(board, offset));
  } catch (err) {
    if (payloads.length === 0 || !isRefusal(err)) throw err;
  }
  return payloads;
}

/** The market page and the newest-first pages overlap; one posting is one candidate. */
export function uniquePostings(jobs: readonly NormalizedJob[]): NormalizedJob[] {
  return [...new Map(jobs.map((j) => [j.externalId, j])).values()];
}
