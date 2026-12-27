export async function scanLogs<T>(from: bigint, to: bigint,
  read: (from: bigint, to: bigint) => Promise<readonly T[]>): Promise<T[]> {
  if (from < 0n || to < from) throw new Error('Invalid log scan range');
  try {
    return [...await read(from, to)];
  } catch (error: unknown) {
    if (!(error instanceof Error) || !/limit exceeded|block range|too many results/i.test(error.message) || from === to) throw error;
    const middle = (from + to) / 2n;
    const left = await scanLogs(from, middle, read);
    const right = await scanLogs(middle + 1n, to, read);
    return [...left, ...right];
  }
}
