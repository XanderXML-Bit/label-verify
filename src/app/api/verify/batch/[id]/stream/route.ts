import {
  claimBatchProcessing,
  deleteBatch,
  getBatch,
  releaseBatchProcessing,
  setItemError,
  setItemResult,
  type BatchItem,
} from "@/lib/batch-store";
import { verifyLabel } from "@/lib/verify";

export const runtime = "nodejs";
// LOCAL-DEV-ONLY in practice. The Vercel Hobby ceiling is 60 s, not 300;
// the `300` here is a development-time hint (works in `npm run dev`'s
// single-process Next server, where the in-memory batch-store IS shared
// across the POST→GET hop). On production (Vercel serverless), the POST
// handler in ../route.ts now processes the whole batch INLINE and returns
// terminal results in the response body, so the BatchView component
// skips the SSE entirely (see BatchView.tsx:45-49). This route is kept
// only for local-dev convenience on long batches; it returns 404 on
// production because the batch GET-instance can't see the batch-store
// populated by the POST instance. Production processes batches inline.
export const maxDuration = 300;

const CONCURRENCY = 2;

/**
 * The item's original upload position, when the job recorded one. Older
 * records omit the key rather than send a guessed value; the client then
 * keeps only a binding it already proved for this job and row.
 */
function uploadField(item: BatchItem): { upload?: number } {
  return item.upload === undefined ? {} : { upload: item.upload };
}

/**
 * The "item" event for a stored terminal row. Fresh rows and rows replayed
 * after a reconnect both use it, so a replayed row carries the same fields
 * in the same order as the row an unbroken stream sends.
 */
function itemEvent(index: number, item: BatchItem) {
  return {
    index,
    filename: item.filename,
    ...uploadField(item),
    status: item.status,
    ...(item.status === "done" ? { result: item.result } : { error: item.error }),
  };
}

/**
 * GET /api/verify/batch/[id]/stream
 *
 * Opens a Server-Sent Events stream. This is NOT Google's offline
 * Batch API — it is an interactive SSE worker in a single serverless
 * invocation. Internally fires up to CONCURRENCY verifyLabel calls in
 * parallel, emitting one SSE event per completed item.
 *
 * Event types:
 *   - "start"   { count }
 *   - "item"    { index, filename, upload?, status, result | error }
 *               `upload` is the image's position among the POST's file
 *               parts; `index` counts accepted rows only.
 *   - "done"    { passed, failed, review, errored }
 *
 * If the client disconnects, the work stops on the next item boundary
 * AND any in-flight vision call is aborted via AbortController so we
 * don't keep billing the upstream model after the user has navigated
 * away. The request's own `signal` is also honored.
 *
 * Realistic batch ceiling: the POST route caps item count at
 * `MAX_BATCH_ITEMS` derived from `GEMINI_RPM_LIMIT` × the 300 s
 * stream window in `lib/batch-capacity.ts` (default ~100). On Hobby
 * plans the function's 60 s ceiling at CONCURRENCY=2 caps the
 * effective drain at ~40 items per stream-open (60 s / ~3 s per call
 * × 2 parallel). CONCURRENCY=2 is deliberately conservative: the
 * Gemini free-tier RPM is 15 and a single batch shares that quota
 * with any concurrent /api/verify calls. A reconnect replays each
 * stored row with the same fields a fresh row carries, without verifying
 * it again, and verifies only the rows still pending.
 */
export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const job = getBatch(id);
  if (!job) {
    return new Response("Batch not found", { status: 404 });
  }
  if (!claimBatchProcessing(job)) {
    return new Response("Batch is already processing", { status: 409 });
  }

  const encoder = new TextEncoder();
  // Single controller wired through to every per-item verify. Aborted on
  // client disconnect, on request-side abort, or on stream cancel.
  const itemAbort = new AbortController();
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    try {
      itemAbort.abort();
    } catch {
      // already aborted
    }
  };
  // Propagate upstream abort signals (Next.js sets req.signal).
  if (req.signal) {
    if (req.signal.aborted) cancel();
    else req.signal.addEventListener("abort", cancel, { once: true });
  }

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (cancelled) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          cancel();
        }
      };

      try {
        send("start", { count: job.items.length });

        let i = 0;
        const pump = async (): Promise<void> => {
          while (!cancelled) {
            const idx = i++;
            if (idx >= job.items.length) return;
            const item = job.items[idx]!;
            // A disconnect can happen after storage but before delivery.
            // Replay the stored row without verifying it again.
            if (item.status === "done" || item.status === "error") {
              send("item", itemEvent(idx, item));
              continue;
            }
            item.status = "running";
            try {
              // Thread the shared AbortController into the per-item
              // verify so a client disconnect propagates through to
              // the vision SDK and stops billing immediately (code-
              // review B3). Sharing one signal across CONCURRENCY=8
              // pumps is correct: every pump observes the same abort.
              const result = await verifyLabel(item.imageBytes, item.declared, {
                abortSignal: itemAbort.signal,
              });
              if (cancelled) return;
              setItemResult(job, idx, result);
              send("item", itemEvent(idx, item));
            } catch (err) {
              if (cancelled) return;
              const msg = (err as Error).message;
              setItemError(job, idx, msg);
              send("item", itemEvent(idx, item));
            }
          }
        };

        await Promise.all(Array.from({ length: CONCURRENCY }, () => pump()));

        if (!cancelled) {
          const passed = job.items.filter((x) => x.result?.verdict === "pass").length;
          const failed = job.items.filter((x) => x.result?.verdict === "fail").length;
          const review = job.items.filter((x) => x.result?.verdict === "review").length;
          const errored = job.items.filter((x) => x.status === "error").length;
          send("done", { passed, failed, review, errored });
        }
      } finally {
        releaseBatchProcessing(job);
        if (!cancelled) deleteBatch(id);
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      // Two-phase: the `cancel()` helper aborts itemAbort (so any
      // in-flight vision call tears down its HTTP connection), then
      // we release the batch claim so a reconnect can pick up where
      // we left off.
      cancel();
      releaseBatchProcessing(job);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
