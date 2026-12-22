import { FrameType, decodeFrame, decodeResponseHead, type Frame } from "@tunnel/codec";

export type ProbeVerdict =
  { ok: true; status: number; body: string; contentFrames: number } | { ok: false; reason: string };

/**
 * True once an END has arrived and every content frame before it is there too. The broker does not
 * order publishes, so END alone does not mean the response is over.
 */
export function responseIsComplete(messages: readonly Uint8Array[]): boolean {
  const seqs = new Set<number>();
  let endSeq: number | undefined;
  for (const message of messages) {
    let frame: Frame;
    try {
      frame = decodeFrame(message);
    } catch {
      return false;
    }
    if (frame.type === FrameType.END) endSeq = frame.seq;
    if (isContent(frame)) seqs.add(frame.seq);
  }
  if (endSeq === undefined) return false;
  return Array.from({ length: endSeq }, (_, seq) => seq).every((seq) => seqs.has(seq));
}

/**
 * What the Node codec makes of the Rust CLI's reply on the real IoT topics: every content frame present
 * exactly once from seq 0 to END, whatever order the broker delivered them in.
 */
export function checkProbeResponse(messages: readonly Uint8Array[]): ProbeVerdict {
  if (messages.length === 0) return { ok: false, reason: "no frames arrived" };

  const content = new Map<number, Frame>();
  for (const message of messages) {
    const frame = decodeFrame(message);
    if (frame.type === FrameType.ERROR)
      return { ok: false, reason: "the CLI answered with an ERROR frame" };
    if (!isContent(frame)) continue;
    const earlier = content.get(frame.seq);
    // QoS 1 may redeliver a frame; only a different frame under the same seq is a protocol fault.
    if (earlier && !sameFrame(earlier, frame)) {
      return { ok: false, reason: `seq ${frame.seq} arrived twice with different content` };
    }
    content.set(frame.seq, frame);
  }

  const end = [...content.values()].find((frame) => frame.type === FrameType.END);
  if (!end) return { ok: false, reason: "no END frame arrived" };
  for (let seq = 0; seq < end.seq; seq++) {
    if (!content.has(seq)) return { ok: false, reason: `seq ${seq} never arrived` };
  }
  const late = [...content.keys()].find((seq) => seq > end.seq);
  if (late !== undefined)
    return { ok: false, reason: `content frame seq ${late} arrived after END` };
  const head = content.get(0);
  if (head?.type !== FrameType.RES_HEAD) return { ok: false, reason: "seq 0 is not RES_HEAD" };

  const body = Buffer.concat(
    [...content.values()]
      .filter((frame) => frame.type === FrameType.DATA)
      .sort((a, b) => a.seq - b.seq)
      .map((frame) => frame.payload),
  );
  return {
    ok: true,
    status: decodeResponseHead(head.payload).status,
    body: body.toString("utf8"),
    contentFrames: content.size,
  };
}

function isContent(frame: Frame): boolean {
  return [FrameType.RES_HEAD, FrameType.DATA, FrameType.END].some((type) => type === frame.type);
}

function sameFrame(a: Frame, b: Frame): boolean {
  return a.type === b.type && Buffer.from(a.payload).equals(Buffer.from(b.payload));
}
