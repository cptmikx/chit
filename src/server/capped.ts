/** Reads an answer from a host that isn't ours (rates, chain nodes), never more than `max` bytes of it: past that the
 * rest is dropped and this throws, as if the host had not answered. */
export async function cappedText(res: Response, max: number): Promise<string> {
  const tooLarge = () => new Error(`the answer is larger than ${max} bytes`);
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}
