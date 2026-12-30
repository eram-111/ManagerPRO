// A missing acknowledgement must release the controls. Retrying a save reuses
// its operation ID because the server may already have committed the request.
export async function waitForResponse<T>(request: Promise<T> | T, timeoutMs = 20_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Response timed out')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
