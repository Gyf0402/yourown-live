import type mpegts from 'mpegts.js';
import FetchStreamLoader from 'mpegts.js/src/io/fetch-stream-loader.js';
import { HuyaHevcFlv } from './huya-hevc-flv';

// Keep mpegts.js's fetch, abort, redirect and network error handling. Only the
// byte stream changes. Offsets and completion refer to the remuxed live stream;
// Content-Length and byte-range seeking from the original stream do not apply.
export class HuyaHevcLoader extends FetchStreamLoader {
  private converter = new HuyaHevcFlv();
  private outputLength = 0;

  open(source: mpegts.MediaSegment, range: mpegts.Range): void {
    if (range.from !== 0) throw new Error('Huya HEVC loader only supports live streams');
    this.converter = new HuyaHevcFlv();
    this.outputLength = 0;
    super.open(source, range);
  }

  get onDataArrival() { return super.onDataArrival; }
  set onDataArrival(callback: mpegts.BaseLoader['onDataArrival']) {
    super.onDataArrival = (chunk: ArrayBuffer) => {
      const output = this.converter.push(new Uint8Array(chunk));
      if (!output.length) return;
      const start = this.outputLength;
      this.outputLength += output.length;
      callback(output.buffer, start, this.outputLength);
    };
  }

  get onComplete() { return super.onComplete; }
  set onComplete(callback: mpegts.BaseLoader['onComplete']) {
    super.onComplete = () => {
      this.converter.finish();
      callback(0, this.outputLength - 1);
    };
  }

  get onContentLengthKnown() { return super.onContentLengthKnown; }
  set onContentLengthKnown(_callback: mpegts.BaseLoader['onContentLengthKnown']) {
    super.onContentLengthKnown = null;
  }

  abort(): void {
    super.abort();
    this.converter = new HuyaHevcFlv();
    this.outputLength = 0;
  }

  destroy(): void {
    // A conversion error can leave fetch's reader open in kError state.
    // Always abort it, even when the base loader no longer reports isWorking().
    this.abort();
    super.destroy();
  }
}
