export interface IpcFrameLike {
  url?: string;
}

export interface IpcWebContentsLike {
  mainFrame?: IpcFrameLike | null;
  isDestroyed?: () => boolean;
}

export interface IpcWindowLike {
  isDestroyed(): boolean;
  webContents: IpcWebContentsLike;
}

export interface IpcEventLike {
  sender?: IpcWebContentsLike | null;
  senderFrame?: IpcFrameLike | null;
}

export interface IpcAuthorizationDeps {
  getMainWindow: () => IpcWindowLike | null | undefined;
  getStageDockWindow: () => IpcWindowLike | null | undefined;
  isTrustedUrl?: (url: string, role: 'main' | 'stage-dock') => boolean;
}

export interface IpcAuthorization {
  isMainWindowFrame: (event: IpcEventLike | null | undefined) => boolean;
  isStageDockFrame: (event: IpcEventLike | null | undefined) => boolean;
  isTrustedDesktopFrame: (event: IpcEventLike | null | undefined) => boolean;
  assertMainWindowFrame: (event: IpcEventLike | null | undefined, action?: string) => void;
  assertStageDockFrame: (event: IpcEventLike | null | undefined, action?: string) => void;
}

function matchesWindowMainFrame(
  event: IpcEventLike | null | undefined,
  win: IpcWindowLike | null | undefined,
  role: 'main' | 'stage-dock',
  isTrustedUrl?: (url: string, role: 'main' | 'stage-dock') => boolean
): boolean {
  if (!event || !win || win.isDestroyed()) return false;
  if (!event.sender || event.sender !== win.webContents) return false;
  if (typeof event.sender.isDestroyed === 'function' && event.sender.isDestroyed()) return false;
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
  if (isTrustedUrl) {
    const url = typeof event.senderFrame.url === 'string' ? event.senderFrame.url : '';
    if (!url || !isTrustedUrl(url, role)) return false;
  }
  return true;
}

export interface ExpectedDesktopEntryUrls {
  main?: string;
  stageDock?: string;
}

function normalizeFileUrlForCompare(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'file:') return null;
    // Ignore query/hash when comparing exact packaged entry file path
    const decoded = decodeURIComponent(parsed.pathname).replace(/\\/g, '/');
    return process.platform === 'win32' ? decoded.toLowerCase() : decoded;
  } catch {
    return null;
  }
}

/**
 * Default URL trust predicate verifying the frame originates from the local dev server
 * or exact packaged `file://` HTML entry for its role (`index.html` vs `stage-dock.html`).
 */
export function defaultIsTrustedDesktopUrl(
  rawUrl: string,
  role: 'main' | 'stage-dock',
  devOrigin?: string,
  expectedEntryUrls?: ExpectedDesktopEntryUrls
): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const pathname = parsed.pathname.toLowerCase();
  if (parsed.protocol === 'file:') {
    const expected = role === 'main' ? expectedEntryUrls?.main : expectedEntryUrls?.stageDock;
    if (expected) {
      const actualPath = normalizeFileUrlForCompare(rawUrl);
      const expectedPath = normalizeFileUrlForCompare(expected);
      return Boolean(actualPath && expectedPath && actualPath === expectedPath);
    }
    return role === 'main'
      ? pathname.endsWith('/index.html')
      : pathname.endsWith('/stage-dock.html');
  }
  if (devOrigin && parsed.origin === devOrigin) {
    return role === 'main'
      ? pathname === '/' || pathname === '/index.html'
      : pathname === '/stage-dock.html';
  }
  return false;
}

/**
 * Centralized IPC sender/frame authorization separating Main Window privileges
 * from the minimal-privilege StageDock Window.
 */
export function createIpcAuthorization(deps: IpcAuthorizationDeps): IpcAuthorization {
  const isMainWindowFrame = (event: IpcEventLike | null | undefined): boolean =>
    matchesWindowMainFrame(event, deps.getMainWindow(), 'main', deps.isTrustedUrl);

  const isStageDockFrame = (event: IpcEventLike | null | undefined): boolean =>
    matchesWindowMainFrame(event, deps.getStageDockWindow(), 'stage-dock', deps.isTrustedUrl);

  const isTrustedDesktopFrame = (event: IpcEventLike | null | undefined): boolean =>
    isMainWindowFrame(event) || isStageDockFrame(event);

  const assertMainWindowFrame = (event: IpcEventLike | null | undefined, action = 'IPC'): void => {
    if (!isMainWindowFrame(event)) {
      throw new Error(`Unauthorized ${action} call: main window mainFrame required`);
    }
  };

  const assertStageDockFrame = (event: IpcEventLike | null | undefined, action = 'IPC'): void => {
    if (!isStageDockFrame(event)) {
      throw new Error(`Unauthorized ${action} call: stage dock mainFrame required`);
    }
  };

  return {
    isMainWindowFrame,
    isStageDockFrame,
    isTrustedDesktopFrame,
    assertMainWindowFrame,
    assertStageDockFrame,
  };
}
