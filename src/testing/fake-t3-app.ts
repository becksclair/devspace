import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

type Json = Record<string, unknown>;

/** How a call ends: `value` on success, or the error T3 answers with. `interrupted` is a T3 that shuts down, and `drop` closes the socket. */
export type AppAnswer = { value: unknown } | { error: Json } | { drop: true } | { interrupted: true };

/**
 * T3's app API at `/ws`: Effect RPC as JSON over a WebSocket. Only what DevSpace uses, which is
 * whole text messages below 64 KiB.
 */
export function serveApp(
  req: IncomingMessage,
  socket: Duplex,
  authorized: boolean,
  answer: (method: string, payload: Json) => Promise<AppAnswer>,
): void {
  const url = new URL(req.url ?? "/", "http://fake.invalid");
  const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
  socket.on("error", () => socket.destroy()).on("end", () => socket.destroy());
  if (url.pathname !== "/ws") return void refuse("404 Not Found");
  if (url.searchParams.get("orchestrationProtocol") !== "2") return void refuse("426 Upgrade Required");
  if (!authorized) return void refuse("401 Unauthorized");

  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`,
  );

  let received = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    for (let frame = readFrame(received); frame; frame = readFrame(received)) {
      received = received.subarray(frame.size);
      if (frame.opcode === 8) return void socket.end();
      if (frame.opcode !== 1) continue;

      const { id, tag, payload } = JSON.parse(frame.text) as { id: string; tag: string; payload: Json };
      void answer(tag, payload).then((result) => {
        if ("drop" in result) return void socket.destroy();

        const exit =
          "value" in result
            ? { _tag: "Success", value: result.value }
            : {
                _tag: "Failure",
                cause: ["error" in result ? { _tag: "Fail", error: result.error } : { _tag: "Interrupt" }],
              };
        if (!socket.destroyed) socket.write(textFrame(JSON.stringify({ _tag: "Exit", requestId: id, exit })));
      });
    }
  });
}

function readFrame(data: Buffer): { opcode: number; text: string; size: number } | undefined {
  if (data.length < 6) return undefined;

  const short = data[1] & 0x7f;
  const start = short === 126 ? 4 : 2;
  const length = short === 126 ? data.readUInt16BE(2) : short;
  const size = start + 4 + length;
  if (data.length < size) return undefined;

  const mask = data.subarray(start, start + 4);
  const body = data.subarray(start + 4, size).map((byte, index) => byte ^ mask[index % 4]);

  return { opcode: data[0] & 0x0f, text: Buffer.from(body).toString("utf8"), size };
}

function textFrame(text: string): Buffer {
  const body = Buffer.from(text);
  const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, 0, 0]);
  if (body.length >= 126) header.writeUInt16BE(body.length, 2);

  return Buffer.concat([header, body]);
}
