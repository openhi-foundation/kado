import { StreamChunk } from "./stream-chunk";

const MAX_FETCH_BYTES = 256 * 1024;

/** Cap OpenID metadata and JWKS documents as bytes arrive. */
export const readKeyDocument = async (res: Response): Promise<unknown> => {
  if (!res.body) return JSON.parse(await res.text());
  const reader = res.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let seen = 0;
  for (;;) {
    const chunk = StreamChunk.parse(await reader.read());
    if (chunk.done) break;
    const { value } = chunk;
    seen += value.byteLength;
    if (seen > MAX_FETCH_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};
