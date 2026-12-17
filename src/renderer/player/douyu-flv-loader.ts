import type mpegts from 'mpegts.js';
import FetchStreamLoader from 'mpegts.js/src/io/fetch-stream-loader.js';
import { BaseLoader, LoaderErrors, LoaderStatus } from 'mpegts.js/src/io/loader.js';
import { DouyuFlvSanitizer } from './douyu-flv-sanitizer';

export const DOUYU_LIVE_RANGE_UNSUPPORTED = 'DOUYU_LIVE_RANGE_UNSUPPORTED';

interface FetchLoaderInternals {
  _abortController?: AbortController | null;
}

// Compose a fresh FetchStreamLoader per open() so every request has isolated
// fetch/abort/sanitizer state and stale async callbacks can never pollute or
// reject a new stream or destroyed loader.
export class DouyuFlvLoader extends BaseLoader {
  private seekHandler: unknown;
  private config: unknown;
  private child: FetchStreamLoader | null = null;
  private activeToken = 0;

  static isSupported(): boolean {
    return FetchStreamLoader.isSupported();
  }

  constructor(seekHandler: unknown, config: unknown) {
    super('douyu-flv-loader');
    this.seekHandler = seekHandler;
    this.config = config;
    this._needStash = true;
  }

  private tearDownChild(child: FetchStreamLoader): void {
    // Keep child._abortController intact so FetchStreamLoader's catch() sees
    // signal.aborted === true and exits silently instead of emitting Exception/20
    // or throwing an unhandled Promise rejection after destroy().
    child.onDataArrival = null as unknown as mpegts.BaseLoader['onDataArrival'];
    child.onComplete = null as unknown as mpegts.BaseLoader['onComplete'];
    child.onContentLengthKnown = null as unknown as mpegts.BaseLoader['onContentLengthKnown'];
    child.onURLRedirect = null as unknown as mpegts.BaseLoader['onURLRedirect'];
    child.onError = (() => {}) as unknown as mpegts.BaseLoader['onError'];

    try {
      child.abort();
    } catch {
      // Ignore abort errors
    }
    const ctrl = (child as unknown as FetchLoaderInternals)._abortController;
    if (ctrl && !ctrl.signal.aborted) {
      try {
        ctrl.abort();
      } catch {
        // Ignore browser abort edge cases
      }
    }
    try {
      child.destroy();
    } catch {
      // Ignore destroy errors
    }
  }

  get status(): number {
    return this.child ? this.child.status : this._status;
  }

  isWorking(): boolean {
    return this.child ? this.child.isWorking() : super.isWorking();
  }

  get onContentLengthKnown(): mpegts.BaseLoader['onContentLengthKnown'] {
    return null as unknown as mpegts.BaseLoader['onContentLengthKnown'];
  }
  set onContentLengthKnown(_callback: mpegts.BaseLoader['onContentLengthKnown']) {
    this._onContentLengthKnown = null;
  }

  open(source: mpegts.MediaSegment, range: mpegts.Range): void {
    if (this.child) {
      const prev = this.child;
      this.child = null;
      this.tearDownChild(prev);
    }
    const token = ++this.activeToken;

    if (range.from !== 0) {
      this._status = LoaderStatus.kError;
      const errInfo = {
        code: -1,
        msg: `${DOUYU_LIVE_RANGE_UNSUPPORTED}: Douyu FLV loader only supports live streams from byte 0`,
      };
      if (this._onError) {
        this._onError(LoaderErrors.EXCEPTION, errInfo);
        return;
      }
      throw new Error(errInfo.msg);
    }

    const sanitizer = new DouyuFlvSanitizer();
    let outputLength = 0;
    const child = new FetchStreamLoader(this.seekHandler, this.config);
    this.child = child;
    this._status = LoaderStatus.kConnecting;

    child.onContentLengthKnown = null as unknown as mpegts.BaseLoader['onContentLengthKnown'];
    child.onURLRedirect = (redirectedURL: string) => {
      if (token !== this.activeToken) return;
      if (this._onURLRedirect) {
        this._onURLRedirect(redirectedURL);
      }
    };
    child.onDataArrival = (chunk: ArrayBuffer) => {
      if (token !== this.activeToken) return;
      this._status = child.status;
      const output = sanitizer.push(new Uint8Array(chunk));
      if (!output.length) return;
      const start = outputLength;
      outputLength += output.length;
      if (this._onDataArrival) {
        this._onDataArrival(output.buffer, start, outputLength);
      }
    };
    child.onComplete = () => {
      if (token !== this.activeToken) return;
      this._status = LoaderStatus.kComplete;
      const tail = sanitizer.finish();
      if (tail.length > 0 && this._onDataArrival) {
        const start = outputLength;
        outputLength += tail.length;
        this._onDataArrival(tail.buffer, start, outputLength);
        if (token !== this.activeToken) return;
      }
      if (this._onComplete) {
        this._onComplete(0, outputLength - 1);
      }
    };
    child.onError = (type: string, info: { code: number; msg: string }) => {
      if (token !== this.activeToken) return;
      this._status = LoaderStatus.kError;
      if (this._onError) {
        this._onError(type, info);
      }
    };

    child.open(source, range);
    if (token === this.activeToken) {
      this._status = child.status;
    }
  }

  abort(): void {
    this.activeToken += 1;
    if (this.child) {
      const prev = this.child;
      this.child = null;
      this.tearDownChild(prev);
    }
    this._status = LoaderStatus.kComplete;
  }

  destroy(): void {
    this.abort();
    super.destroy();
  }
}
