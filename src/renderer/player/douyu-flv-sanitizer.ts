function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  if (parts.length === 0) return new Uint8Array();
  if (parts.length === 1) {
    return toExactOwned(parts[0]);
  }
  const result = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function toExactOwned(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data as Uint8Array<ArrayBuffer>;
  }
  return data.slice();
}

/**
 * Check whether an AAC raw_data_block() payload contains ONLY non-audio syntax
 * elements (ID_FIL=6 / ID_DSE=4) followed immediately by ID_END=7 at the exact
 * byte-aligned end of the payload, with zero audio channel elements (SCE/CPE/CCE/LFE/PCE).
 *
 * Fail-open: returns false on any audio element, trailing whole bytes after ID_END,
 * unknown structure, or truncated bits.
 */
export function isNonAudioAacMetadataBlock(payload: Uint8Array): boolean {
  if (payload.length === 0) return false;
  const firstEle = payload[0] >>> 5;
  // O(1) fast path: real AAC audio starts with SCE(0), CPE(1), CCE(2), LFE(3), or PCE(5)
  if (firstEle !== 6 && firstEle !== 4) {
    return false;
  }

  const totalBits = payload.length * 8;
  let bitPos = 0;

  const readBits = (count: number): number => {
    if (bitPos + count > totalBits) return -1;
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byteIdx = bitPos >>> 3;
      const bitShift = 7 - (bitPos & 7);
      value = (value << 1) | ((payload[byteIdx] >>> bitShift) & 1);
      bitPos++;
    }
    return value;
  };

  while (true) {
    const idSynEle = readBits(3);
    if (idSynEle < 0) return false;

    if (idSynEle === 7) {
      // Only treat the tag as non-audio metadata if ID_END reaches the final byte
      // after byte_alignment(); extra trailing bytes may carry decodable audio blocks.
      return ((bitPos + 7) >>> 3) === payload.length;
    }

    if (idSynEle === 6) {
      // ID_FIL: 4-bit count (+ 8-bit esc_count when count === 15 -> cnt = 14 + esc_count)
      let cnt = readBits(4);
      if (cnt < 0) return false;
      if (cnt === 15) {
        const esc = readBits(8);
        if (esc < 0) return false;
        cnt = 14 + esc;
      }
      bitPos += cnt * 8;
      if (bitPos > totalBits) return false;
      continue;
    }

    if (idSynEle === 4) {
      // ID_DSE: 4-bit instance tag, 1-bit byte-align flag, 8-bit count (+ 8-bit esc when 255)
      if (readBits(4) < 0) return false;
      const byteAlignFlag = readBits(1);
      if (byteAlignFlag < 0) return false;
      let count = readBits(8);
      if (count < 0) return false;
      if (count === 255) {
        const esc = readBits(8);
        if (esc < 0) return false;
        count += esc;
      }
      if (byteAlignFlag === 1) {
        bitPos = (bitPos + 7) & ~7;
      }
      bitPos += count * 8;
      if (bitPos > totalBits) return false;
      continue;
    }

    return false;
  }
}

/**
 * Streaming FLV sanitizer for Douyu live streams.
 *
 * Uses an O(N) amortized head-indexed chunk queue (no Array.shift or quadratic
 * buffer re-copying even on 1-byte chunks), fails open into permanent passthrough
 * on any malformed FLV tag framing, and strips zero-PCM-sample raw AAC metadata
 * tags (pure ID_FIL / ID_DSE + ID_END) injected by mobile/companion encoders.
 */
export class DouyuFlvSanitizer {
  private queue: Uint8Array[] = [];
  private queueHead = 0;
  private headOffset = 0;
  private buffered = 0;
  private headerRead = false;
  private passthrough = false;

  private append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.queue.push(chunk);
    this.buffered += chunk.byteLength;
  }

  private advanceHeadChunk(): void {
    this.queueHead += 1;
    this.headOffset = 0;
    if (this.queueHead === this.queue.length) {
      this.queue.length = 0;
      this.queueHead = 0;
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  private peekByte(offset: number): number {
    let remaining = offset;
    let pos = this.headOffset;
    for (let i = this.queueHead; i < this.queue.length; i++) {
      const buf = this.queue[i];
      const avail = buf.byteLength - pos;
      if (remaining < avail) {
        return buf[pos + remaining];
      }
      remaining -= avail;
      pos = 0;
    }
    return 0;
  }

  private readUint32BE(offset: number): number {
    return (
      ((this.peekByte(offset) << 24) |
        (this.peekByte(offset + 1) << 16) |
        (this.peekByte(offset + 2) << 8) |
        this.peekByte(offset + 3)) >>>
      0
    );
  }

  private consume(length: number): Uint8Array {
    if (length === 0) return new Uint8Array(0);
    const first = this.queue[this.queueHead];
    const firstAvail = first.byteLength - this.headOffset;
    if (firstAvail >= length) {
      const view = first.subarray(this.headOffset, this.headOffset + length);
      this.headOffset += length;
      this.buffered -= length;
      if (this.headOffset === first.byteLength) {
        this.advanceHeadChunk();
      }
      return view;
    }
    const out = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      const cur = this.queue[this.queueHead];
      const avail = cur.byteLength - this.headOffset;
      const take = Math.min(avail, length - written);
      out.set(cur.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.headOffset += take;
      this.buffered -= take;
      if (this.headOffset === cur.byteLength) {
        this.advanceHeadChunk();
      }
    }
    return out;
  }

  private drainAll(): Uint8Array<ArrayBuffer> {
    if (this.buffered === 0) return new Uint8Array();
    return toExactOwned(this.consume(this.buffered));
  }

  push(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
    if (this.passthrough) {
      return toExactOwned(chunk);
    }

    this.append(chunk);
    const output: Uint8Array[] = [];

    if (!this.headerRead) {
      if (this.buffered < 4) {
        return new Uint8Array();
      }
      if (
        this.peekByte(0) !== 0x46 ||
        this.peekByte(1) !== 0x4c ||
        this.peekByte(2) !== 0x56 ||
        this.peekByte(3) !== 0x01
      ) {
        this.passthrough = true;
        return this.drainAll();
      }
      if (this.buffered < 9) {
        return new Uint8Array();
      }
      const headerSize = this.readUint32BE(5);
      if (headerSize < 9 || headerSize > 1024 * 1024) {
        this.passthrough = true;
        return this.drainAll();
      }
      if (this.buffered < headerSize + 4) {
        return new Uint8Array();
      }
      if (this.readUint32BE(headerSize) !== 0) {
        // Non-zero PreviousTagSize0 means corrupted FLV framing -> permanent passthrough
        this.passthrough = true;
        return this.drainAll();
      }
      output.push(this.consume(headerSize + 4));
      this.headerRead = true;
    }

    while (this.buffered >= 11) {
      // Validate FLV tag header BEFORE buffering DataSize bytes: non-zero StreamID
      // or reserved header bits indicate corrupted/desynchronized framing -> permanent passthrough.
      const rawTagType = this.peekByte(0);
      const tagType = rawTagType & 0x1f;
      const streamIdInvalid =
        this.peekByte(8) !== 0 || this.peekByte(9) !== 0 || this.peekByte(10) !== 0;
      const headerInvalid =
        streamIdInvalid ||
        (rawTagType & 0xc0) !== 0 ||
        (tagType !== 8 && tagType !== 9 && tagType !== 18);
      if (headerInvalid) {
        this.passthrough = true;
        output.push(this.drainAll());
        break;
      }

      const dataSize =
        (this.peekByte(1) << 16) | (this.peekByte(2) << 8) | this.peekByte(3);
      const tagTotal = 11 + dataSize + 4;
      if (tagTotal > this.buffered) break;
      const tag = this.consume(tagTotal);

      const prevTagSize =
        ((tag[11 + dataSize] << 24) |
          (tag[11 + dataSize + 1] << 16) |
          (tag[11 + dataSize + 2] << 8) |
          tag[11 + dataSize + 3]) >>>
        0;
      if (prevTagSize !== 11 + dataSize) {
        // Framing desynchronized: emit this tag + all remaining buffered bytes and never drop again.
        this.passthrough = true;
        output.push(tag);
        if (this.buffered > 0) {
          output.push(this.drainAll());
        }
        break;
      }

      const isFakeAudioTag =
        rawTagType === 8 &&
        dataSize >= 3 &&
        (tag[11] >>> 4) === 10 &&
        tag[12] === 1 &&
        isNonAudioAacMetadataBlock(tag.subarray(13, 11 + dataSize));

      if (!isFakeAudioTag) {
        output.push(tag);
      }
    }

    return join(output);
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.drainAll();
  }
}
