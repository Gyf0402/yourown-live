import {
  H265AnnexBParser,
  H265NaluHVC1,
  H265NaluType,
  HEVCDecoderConfigurationRecord,
} from 'mpegts.js/src/demux/h265';
import H265Parser from 'mpegts.js/src/demux/h265-parser.js';

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function isAnnexB(data: Uint8Array): boolean {
  return data.length >= 4 && data[0] === 0 && data[1] === 0 &&
    (data[2] === 1 || (data[2] === 0 && data[3] === 1));
}

// Huya's codec-12 FLV carries Annex-B parameter sets and frames. mpegts.js expects
// hvcC and length-prefixed NAL units. Reuse its HEVC parser to remux, without
// decoding, filtering or changing the video/audio timestamps and payloads.
export class HuyaHevcFlv {
  private pending: Uint8Array<ArrayBuffer> = new Uint8Array();
  private headerRead = false;
  private annexB = false;

  push(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
    const data = join([this.pending, chunk]);
    const output: Uint8Array[] = [];
    let offset = 0;
    if (!this.headerRead) {
      if (data.length < 9) {
        this.pending = data;
        return new Uint8Array();
      }
      const headerSize = new DataView(data.buffer).getUint32(5);
      if (data[0] !== 0x46 || data[1] !== 0x4c || data[2] !== 0x56 ||
          headerSize < 9 || headerSize > 1024 * 1024) {
        throw new Error('Invalid Huya FLV header');
      }
      if (data.length < headerSize + 4) {
        this.pending = data;
        return new Uint8Array();
      }
      offset = headerSize + 4;
      output.push(data.subarray(0, offset));
      this.headerRead = true;
    }
    while (offset + 11 <= data.length) {
      const size = (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3];
      const end = offset + 11 + size + 4;
      if (end > data.length) break;
      output.push(this.convertTag(data.subarray(offset, end)));
      offset = end;
    }
    this.pending = data.slice(offset);
    return join(output);
  }

  finish(): void {
    if (!this.headerRead || this.pending.length) {
      throw new Error('Truncated Huya FLV stream');
    }
  }

  private convertTag(tag: Uint8Array): Uint8Array {
    if (tag[0] !== 9 || tag.length < 20 || (tag[11] & 0x0f) !== 12) return tag;
    const packetType = tag[12];
    const payload = tag.subarray(16, tag.length - 4);
    if (packetType === 0) this.annexB = isAnnexB(payload);
    if (!this.annexB || (packetType !== 0 && packetType !== 1)) return tag;
    if (!isAnnexB(payload)) throw new Error('Invalid Huya HEVC Annex-B packet');

    const parser = new H265AnnexBParser(payload);
    const nalus = [];
    for (let nalu = parser.readNextNaluPayload(); nalu; nalu = parser.readNextNaluPayload()) {
      nalus.push(nalu);
    }
    let converted: Uint8Array;
    if (packetType === 0) {
      const vps = nalus.find(nalu => nalu.type === H265NaluType.kSliceVPS)?.data;
      const sps = nalus.find(nalu => nalu.type === H265NaluType.kSliceSPS)?.data;
      const pps = nalus.find(nalu => nalu.type === H265NaluType.kSlicePPS)?.data;
      if (!vps || !sps || !pps) throw new Error('Missing Huya HEVC parameter sets');
      const spsInfo = H265Parser.parseSPS(sps);
      converted = new HEVCDecoderConfigurationRecord(vps, sps, pps, {
        configurationVersion: 1,
        ...H265Parser.parseVPS(vps),
        ...spsInfo,
        general_tier_flag: Number(spsInfo.general_tier_flag),
        ...H265Parser.parsePPS(pps),
      }).getData();
    } else {
      converted = join(nalus.map(nalu => new H265NaluHVC1(nalu).data));
    }
    const result = join([tag.subarray(0, 16), converted, new Uint8Array(4)]);
    const dataSize = converted.length + 5;
    result[1] = (dataSize >>> 16) & 0xff;
    result[2] = (dataSize >>> 8) & 0xff;
    result[3] = dataSize & 0xff;
    new DataView(result.buffer).setUint32(result.length - 4, dataSize + 11);
    return result;
  }
}
