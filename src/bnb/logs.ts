const RANGE_LIMIT_PATTERN = /limit exceeded|block range|too many results|max.*range|query returned more|exceed/i;

export async function scanLogs<T>(from: bigint, to: bigint,
  read: (from: bigint, to: bigint) => Promise<readonly T[]>): Promise<T[]> {
  if (from < 0n || to < from) throw new Error('Invalid log scan range');
  try {
    return [...await read(from, to)];
  } catch (error: unknown) {
    if (!(error instanceof Error) || !RANGE_LIMIT_PATTERN.test(error.message) || from === to) throw error;
    const middle = (from + to) / 2n;
    const left = await scanLogs(from, middle, read);
    const right = await scanLogs(middle + 1n, to, read);
    return [...left, ...right];
  }
}

export interface ChunkedLogScanOptions {
  readonly maxChunkSpan?: bigint;
  readonly concurrency?: number;
  readonly onChunkComplete?: (completed: number, total: number) => void;
}

export async function scanLogsChunked<T>(
  from: bigint,
  to: bigint,
  read: (from: bigint, to: bigint) => Promise<readonly T[]>,
  options: ChunkedLogScanOptions = {},
): Promise<T[]> {
  if (from < 0n || to < from) throw new Error('Invalid log scan range');
  const maxChunkSpan = options.maxChunkSpan ?? 9_000n;
  if (maxChunkSpan <= 0n) throw new Error('Invalid chunk span');
  const concurrency = Math.max(1, Math.min(8, Math.trunc(options.concurrency ?? 3)));
  const ranges: { readonly start: bigint; readonly end: bigint }[] = [];
  for (let cursor = from; cursor <= to; cursor += maxChunkSpan) {
    const end = cursor + maxChunkSpan - 1n < to ? cursor + maxChunkSpan - 1n : to;
    ranges.push({ start: cursor, end });
  }
  if (ranges.length === 1) {
    const only = ranges[0];
    const items = await scanLogs(only.start, only.end, read);
    options.onChunkComplete?.(1, 1);
    return items;
  }
  const results: T[][] = Array.from({ length: ranges.length }, () => []);
  let nextIndex = 0;
  let completed = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= ranges.length) return;
      const range = ranges[idx];
      results[idx] = await scanLogs(range.start, range.end, read);
      completed++;
      options.onChunkComplete?.(completed, ranges.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, () => worker()));
  return results.flat();
}
