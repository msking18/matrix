/**
 * @fileoverview Zero-dependency RFC 6455 WebSocket handshake and frame codec helpers.
 */
import { createHash } from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_OP_TEXT = 0x1;
export const WS_OP_CLOSE = 0x8;
export const WS_OP_PING = 0x9;
export const WS_OP_PONG = 0xa;

export interface DecodedWsFrame {
  opcode: number;
  payload: Buffer;
}

/** Computes the RFC 6455 `Sec-WebSocket-Accept` header value. */
export function computeWsAcceptKey(secWebSocketKey: string): string {
  return createHash('sha1').update(`${secWebSocketKey.trim()}${WS_GUID}`, 'utf8').digest('base64');
}

/** Encodes an unmasked server-to-client WebSocket frame. */
export function encodeWsFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Encodes a UTF-8 JSON text frame. */
export function encodeWsText(text: string): Buffer {
  return encodeWsFrame(WS_OP_TEXT, Buffer.from(text, 'utf8'));
}

/** Decodes zero or more complete RFC 6455 frames from `buf`, returning unconsumed trailing bytes. */
export function decodeWsFrames(buf: Buffer): { frames: DecodedWsFrame[]; remaining: Buffer } {
  const frames: DecodedWsFrame[] = [];
  let offset = 0;

  while (offset + 2 <= buf.byteLength) {
    const b0 = buf[offset]!;
    const b1 = buf[offset + 1]!;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (pos + 2 > buf.byteLength) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buf.byteLength) break;
      const bigLen = buf.readBigUInt64BE(pos);
      if (bigLen > BigInt(8 * 1024 * 1024)) throw new Error('WebSocket frame exceeds 8 MiB limit');
      payloadLen = Number(bigLen);
      pos += 8;
    }

    const maskBytes = masked ? 4 : 0;
    if (pos + maskBytes + payloadLen > buf.byteLength) break;

    let payload: Buffer;
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      pos += 4;
      payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = buf[pos + i]! ^ mask[i & 3]!;
      }
    } else {
      payload = Buffer.from(buf.subarray(pos, pos + payloadLen));
    }

    frames.push({ opcode, payload });
    offset = pos + payloadLen;
  }

  return { frames, remaining: offset === 0 ? buf : buf.subarray(offset) };
}
