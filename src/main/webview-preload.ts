import { ipcRenderer, webFrame } from 'electron';
import type {
  PlatformId,
  StreamOptionItem,
  StreamOptionsInfo,
  WebviewPurifyConfig,
} from '../shared/types';

let currentConfig: WebviewPurifyConfig = {
  mode: 'pure',
  autoHighestQuality: true,
  hideGiftEffects: true,
  danmakuEnabled: true,
};

let lastQualityUrl = '';
let lastProbedUrl = '';
let lastEmittedJson = '';

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function detectPlatform(): PlatformId | null {
  const host = window.location.hostname.toLowerCase();
  if (matchesDomain(host, 'huya.com')) return 'huya';
  if (matchesDomain(host, 'douyu.com')) return 'douyu';
  if (matchesDomain(host, 'bilibili.com')) return 'bilibili';
  if (matchesDomain(host, 'douyin.com')) return 'douyin';
  if (matchesDomain(host, 'xiaohongshu.com')) return 'xiaohongshu';
  return null;
}

function isXiaohongshuLiveRoomDoc(doc: Document): boolean {
  const path = (doc.location?.pathname || window.location.pathname || '').toLowerCase();
  return path.startsWith('/livestream/') || path.startsWith('/hina/livestream/');
}

const PURIFY_CSS = `
/* Universal Pure Mode Player Root */
html[data-livehub-pure="1"],
html[data-livehub-pure="1"] body {
  overflow: hidden !important;
  background: #000 !important;
  margin: 0 !important;
  padding: 0 !important;
}

html[data-livehub-pure="1"] [data-livehub-player-root="1"] {
  position: fixed !important;
  inset: 0 !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  max-width: none !important;
  max-height: none !important;
  min-width: 0 !important;
  min-height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  z-index: 9999 !important;
  background: #000 !important;
  border: none !important;
}

html[data-livehub-pure="1"] [data-livehub-player-root="1"] video {
  width: 100% !important;
  height: 100% !important;
  object-fit: contain !important;
}

/* ---------------- HUYA (AdBlock + Pure) ---------------- */
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .room-player-plugin,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .MeowPlayer-Booth,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .player-face-recommend-wrap,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .room-sidebar-ad,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .hy-ad-banner,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] div[id^="plat_"],
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .ab-box,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .ab-wrap,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .player-ad-wrap,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] #player-ad-wrap,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .banner-ad,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] #hy-nav-download,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .room-mod-gg,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .player-download-guide,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .download-client-tip,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .diy-activity-icon,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .player-subscribe-guide,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] #player-pc-watch-tip,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] .watch-client-tip,
html[data-livehub-adblock="1"][data-livehub-platform="huya"] [class*="ad-banner"],
html[data-livehub-adblock="1"][data-livehub-platform="huya"] [class*="adBanner"],
html[data-livehub-pure="1"][data-livehub-platform="huya"] #duya-header,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .mod-sidebar,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .sidebar-min-wrap,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .room-sidebar,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .room-core-r,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .room-hd,
html[data-livehub-pure="1"][data-livehub-platform="huya"] #J_roomHd,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .room-footer,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .live-recommend,
html[data-livehub-pure="1"][data-livehub-platform="huya"] #player-login-tip-wrap,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .login-tip-wrap {
  display: none !important;
}

html[data-livehub-pure="1"][data-livehub-platform="huya"] #videoContainer #player-wrap {
  width: 100% !important;
  height: 100% !important;
}

/* Hide Huya bottom control/progress bar in pure mode without unmounting quality/line DOM nodes */
html[data-livehub-pure="1"][data-livehub-platform="huya"] #player-ctrl-wrap,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .player-ctrl-wrap,
html[data-livehub-pure="1"][data-livehub-platform="huya"] #J_playerCtrlWrap,
html[data-livehub-pure="1"][data-livehub-platform="huya"] #player-progress-wrap,
html[data-livehub-pure="1"][data-livehub-platform="huya"] .player-progress-wrap {
  opacity: 0 !important;
  pointer-events: none !important;
  height: 0 !important;
  min-height: 0 !important;
  overflow: hidden !important;
  margin: 0 !important;
  padding: 0 !important;
  transform: translateY(120px) !important;
}

html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="huya"] #player-gift-wrap,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="huya"] .player-gift-wrap,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="huya"] .gift-show-box,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="huya"] #player-marquee-wrap,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="huya"] .player-banner-gift,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="huya"] .week-star-rank,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="huya"] .pk-progress-wrap {
  display: none !important;
}

html[data-livehub-danmaku="0"][data-livehub-platform="huya"] #danmuwrap,
html[data-livehub-danmaku="0"][data-livehub-platform="huya"] .danmu-wrap,
html[data-livehub-danmaku="0"][data-livehub-platform="huya"] .player-danmu-wrap {
  opacity: 0 !important;
  pointer-events: none !important;
}

/* ---------------- DOUYU (AdBlock + Pure) ---------------- */
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .LotteryContainer,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .UPlayerLotteryEnter,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .UPlayerLotteryEnter-giftImg,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .PaladinWeek-toast,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .Activites-icon,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .ChargeGuide,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] ._sign-in-guide,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .Topic-ad,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .live-room-normal-flash-banner,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .MatchCard-bg,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .room-top-banner,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .head-ad,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .ad-box,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] div[class^="Ad-"],
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] div[class*="AdBanner"],
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] #__hyad,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .layout-Player-guessgame,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .GuessGameMiniPanel,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .SignInBox,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .DownloadGuide,
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] [class*="downloadGuide"],
html[data-livehub-adblock="1"][data-livehub-platform="douyu"] .ZoomTip,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .layout-Header,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .layout-Aside,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .layout-Player-aside,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .layout-Player-title,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .layout-Player-toolbar,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .layout-Bottom,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] #js-bottom-list,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .SysSignIn,
html[data-livehub-pure="1"][data-livehub-platform="douyu"] .PlayerToolbar {
  display: none !important;
}

html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyu"] .Barrage-topFloater,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyu"] .ScreenBanner,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyu"] .Treasure,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyu"] [class*="GiftEffect"],
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyu"] [class*="pk-"],
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyu"] .FansMedalPanel {
  display: none !important;
}

html[data-livehub-danmaku="0"][data-livehub-platform="douyu"] [class*="danmu-"],
html[data-livehub-danmaku="0"][data-livehub-platform="douyu"] [class*="comment-"] canvas {
  opacity: 0 !important;
  pointer-events: none !important;
}

/* ---------------- BILIBILI (AdBlock + Pure) ---------------- */
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .web-live-room-qa-pop,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .ads-panel,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .app-download-sidebar,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .link-navbar-recommend,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .web-game-icon,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .link-top-banner,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .pendant-item,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .pendant-ctnr,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .activity-banner,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .act-entry,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .anchor-task-ctnr,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .shop-popover,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .vip-guide-tip,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .download-client-entry,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .right-bottom-operator-row,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] .lottery-box,
html[data-livehub-adblock="1"][data-livehub-platform="bilibili"] [class*="ad-banner"],
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] #link-navbar-vm,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .link-navbar-ctnr,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .side-bar-cntr,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] #aside-area-vm,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] #rank-list-vm,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] #gift-control-vm,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .room-info-ctnr,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .lower-row,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .bottom-theme-ctnr,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .live-harass-vm,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .web-player-ending-panel,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .follow-guide-panel,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] .login-tip-banner,
html[data-livehub-pure="1"][data-livehub-platform="bilibili"] #sections-vm {
  display: none !important;
}

html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="bilibili"] .gift-animation-panel,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="bilibili"] .bili-live-player-video-gift,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="bilibili"] .combo-card-item,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="bilibili"] .super-chat-card-list,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="bilibili"] .special-gift-container,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="bilibili"] .pk-live-player-ctnr {
  display: none !important;
}

html[data-livehub-danmaku="0"][data-livehub-platform="bilibili"] .bilibili-live-player-video-danmaku,
html[data-livehub-danmaku="0"][data-livehub-platform="bilibili"] .web-player-danmaku {
  opacity: 0 !important;
  pointer-events: none !important;
}

/* ---------------- DOUYIN (AdBlock + Pure) ---------------- */
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [data-e2e="feed-item"] [data-e2e="ad-link"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [data-e2e="feed-item"] [aria-label*="广告"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [data-e2e="download-guide"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] div[class*="Download"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [class*="activity-banner"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [class*="RedPacket"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [class*="red-packet"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [class*="ec-card"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [class*="shopping-card"],
html[data-livehub-adblock="1"][data-livehub-platform="douyin"] [class*="yellow-cart"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] body,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] #root,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="living-container"] {
  min-width: 0 !important;
  min-height: 0 !important;
  max-width: 100vw !important;
  max-height: 100vh !important;
  overflow: hidden !important;
}

html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-livehub-player-root="1"] video {
  position: absolute !important;
  inset: 0 !important;
  width: 100% !important;
  height: 100% !important;
  max-width: 100% !important;
  max-height: 100% !important;
  margin: auto !important;
  transform: none !important;
  object-fit: contain !important;
}

html[data-livehub-pure="1"][data-livehub-platform="douyin"] #douyin-header,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] #douyin-sidebar,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="douyin-navigation"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="live-room-aside"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] #HeaderLayout,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] #room_info_bar,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="fullscreen-back"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="live-followbutton"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="live-room-audience"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="gifts-container"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] #giftPanelEntrance,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="gifts-switch"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [data-e2e="recharge-btn"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] .gift_item_gift_bar,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] .douyin_login_iframe,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] div[id^="login-full-panel-"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [id^="related-video-card-login-guide"],
html[data-livehub-pure="1"][data-livehub-platform="douyin"] [class*="recommend-container"] {
  display: none !important;
}

/* Visually hide Douyin bottom control bar in pure mode while preserving quality/line DOM controls */
html[data-livehub-pure="1"][data-livehub-platform="douyin"] .douyin-player-controls,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] xg-controls,
html[data-livehub-pure="1"][data-livehub-platform="douyin"] .xgplayer-controls {
  opacity: 0 !important;
  pointer-events: none !important;
  height: 0 !important;
  min-height: 0 !important;
  overflow: hidden !important;
  transform: translateY(120px) !important;
}

html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyin"] [data-e2e="gift-effect-container"],
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyin"] [data-e2e="gifts-container"],
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyin"] .xgplayer-gift-effect,
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyin"] [class*="gift-container"],
html[data-livehub-pure="1"][data-livehub-hide-gifts="1"][data-livehub-platform="douyin"] [class*="pk-container"] {
  display: none !important;
}

html[data-livehub-danmaku="0"][data-livehub-platform="douyin"] xg-danmu,
html[data-livehub-danmaku="0"][data-livehub-platform="douyin"] .xgplayer-danmu {
  opacity: 0 !important;
  pointer-events: none !important;
}

/* ---------------- XIAOHONGSHU (AdBlock + Pure) ---------------- */
html[data-livehub-adblock="1"][data-livehub-platform="xiaohongshu"] [class*="app-download"],
html[data-livehub-adblock="1"][data-livehub-platform="xiaohongshu"] [class*="download-guide"],
html[data-livehub-pure="1"][data-livehub-platform="xiaohongshu"] header,
html[data-livehub-pure="1"][data-livehub-platform="xiaohongshu"] .header-container,
html[data-livehub-pure="1"][data-livehub-platform="xiaohongshu"] [class*="side-bar"],
html[data-livehub-pure="1"][data-livehub-platform="xiaohongshu"] [class*="sidebar"],
html[data-livehub-pure="1"][data-livehub-platform="xiaohongshu"] [class*="chat-container"],
html[data-livehub-pure="1"][data-livehub-platform="xiaohongshu"] [class*="comment-container"] {
  display: none !important;
}
`;

const QUALITY_KW =
  /原画|蓝光|真彩|杜比|HDR|4K|2K|2160|1440|1080|720|540|480|360|超清|高清|标清|流畅|极速|自动|高帧率/i;
const LINE_KW = /线路|主线|备线|默认线路|CDN|节点|电信|联通|移动|腾讯|阿里|华为|网宿|火山|BVC|MCDN/i;
const ACTIVE_CLASS_TOKENS = new Set(['on', 'active', 'selected', 'current', 'checked', 'cur']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function cleanText(raw: string | null | undefined): string {
  return (raw || '').replace(/\s+/g, ' ').trim();
}

const HEADER_OR_NAV_SELECTOR =
  'header, nav, .layout-Header, .Header-menu-wrap, [class*="Header-menu"]';

function isRealNavigationAnchor(el: Element): boolean {
  if (el.tagName !== 'A') return false;
  const href = (el.getAttribute('href') || '').trim();
  if (!href || href === '#' || /^javascript:/i.test(href)) {
    return false;
  }
  return true;
}

function isNavigationOrHeaderElement(el: Element): boolean {
  if (typeof el.closest === 'function') {
    if (el.closest(HEADER_OR_NAV_SELECTOR)) return true;
    const ancestorLink = el.closest('a[href]');
    if (ancestorLink && isRealNavigationAnchor(ancestorLink)) return true;
  }
  if (isRealNavigationAnchor(el)) return true;
  if (typeof el.querySelectorAll === 'function') {
    const links = el.querySelectorAll('a[href]');
    for (const link of Array.from(links)) {
      if (isRealNavigationAnchor(link)) return true;
    }
  }
  return false;
}

function simulateHover(el: Element, enter: boolean): void {
  const events = enter ? ['mouseenter', 'mouseover'] : ['mouseleave', 'mouseout'];
  for (const type of events) {
    el.dispatchEvent(
      new MouseEvent(type, {
        view: el.ownerDocument?.defaultView || window,
        bubbles: true,
        cancelable: true,
      })
    );
  }
}

function simulateClick(el: HTMLElement): void {
  if (isNavigationOrHeaderElement(el)) return;

  const parentUl = el.closest('ul');
  const prevDisplay = parentUl ? parentUl.style.display : '';
  const wasHidden = parentUl && window.getComputedStyle(parentUl).display === 'none';
  if (parentUl && wasHidden) {
    parentUl.style.display = 'block';
  }

  try {
    el.click();
    const view = el.ownerDocument?.defaultView || window;
    for (const type of ['mousedown', 'mouseup', 'click']) {
      el.dispatchEvent(
        new MouseEvent(type, {
          view,
          bubbles: true,
          cancelable: true,
          buttons: 1,
        })
      );
    }
    const innerSpan = el.querySelector<HTMLElement>('span, a, button');
    if (innerSpan && !isNavigationOrHeaderElement(innerSpan)) {
      innerSpan.click();
    }
  } finally {
    if (parentUl && wasHidden) {
      window.setTimeout(() => {
        parentUl.style.display = prevDisplay;
      }, 60);
    }
  }
}

function isElementActive(el: HTMLElement, currentTriggerText?: string): boolean {
  const tokens = String(el.className || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  if (
    tokens.some(
      (tok) =>
        ACTIVE_CLASS_TOKENS.has(tok) ||
        /(^|[-_])(active|selected|current|checked)($|[-_])/.test(tok)
    ) ||
    el.getAttribute('aria-checked') === 'true' ||
    el.getAttribute('aria-selected') === 'true' ||
    el.getAttribute('data-selected') === 'true'
  ) {
    return true;
  }

  const label = cleanText(el.textContent);
  if (currentTriggerText && label && currentTriggerText === label) {
    return true;
  }
  return false;
}

function isOptionLocked(el: HTMLElement): boolean {
  const tokens = String(el.className || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const txt = cleanText(el.textContent);
  return (
    tokens.some((t) => t.includes('disabled') || t.includes('lock')) ||
    /请先登录|登录|扫码|vip|付费|专享/i.test(txt)
  );
}

/**
 * Find the document containing the actual live player (handles Bilibili blanc iframe).
 */
function getPlayerDocuments(): Document[] {
  const docs: Document[] = [document];
  const iframes = Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe'));
  for (const frame of iframes) {
    try {
      const fDoc = frame.contentDocument;
      if (fDoc && fDoc.documentElement) {
        docs.push(fDoc);
      }
    } catch {
      // Cross-origin iframe; ignore safely
    }
  }
  return docs;
}

function getSearchScopes(): ParentNode[] {
  const roots: ParentNode[] = [];
  const bodies: ParentNode[] = [];
  for (const doc of getPlayerDocuments()) {
    const root = doc.querySelector('[data-livehub-player-root="1"]');
    if (root) {
      roots.push(root);
    } else if (doc.body) {
      bodies.push(doc.body);
    }
  }
  return roots.length > 0 ? roots : bodies;
}

function getSelectorFallbackScopes(primaryScopes: ParentNode[]): ParentNode[] {
  const seen = new Set<ParentNode>(primaryScopes);
  const fallbacks: ParentNode[] = [];
  for (const doc of getPlayerDocuments()) {
    if (doc.body && !seen.has(doc.body)) {
      seen.add(doc.body);
      fallbacks.push(doc.body);
    }
  }
  return fallbacks;
}

function findQualityTrigger(scopes: ParentNode[], fallbackScopes: ParentNode[] = []): HTMLElement | null {
  const selectors = [
    '.player-videotype-cur',
    '.player-videotype',
    '.quality-wrap',
    '.xgplayer-definition',
    '.xgplayer-clarity',
    '.gear',
    '[data-e2e="quality-btn"]',
    '[class*="clarity"]',
    '[class*="rate-"]',
    '[class*="quality"]',
  ];
  for (const scope of scopes) {
    for (const sel of selectors) {
      const hit = Array.from(scope.querySelectorAll<HTMLElement>(sel)).find(
        (el) => !isNavigationOrHeaderElement(el) && cleanText(el.textContent).length <= 28
      );
      if (hit) return hit;
    }
  }
  for (const scope of scopes) {
    const candidates = Array.from(
      scope.querySelectorAll<HTMLElement>('button, [role="button"], span, div')
    );
    const hit = candidates.find((el) => {
      if (isNavigationOrHeaderElement(el) || el.children.length > 3) return false;
      const t = cleanText(el.textContent);
      return (
        t.length > 0 &&
        t.length <= 16 &&
        /^(4K|2K|2160|1440|1080|720|杜比|真彩|HDR|原画|蓝光|超清|高清|标清|流畅|清晰度|画质|自动|智能)/i.test(t)
      );
    });
    if (hit) return hit;
  }
  for (const scope of fallbackScopes) {
    for (const sel of selectors) {
      const hit = Array.from(scope.querySelectorAll<HTMLElement>(sel)).find(
        (el) => !isNavigationOrHeaderElement(el) && cleanText(el.textContent).length <= 28
      );
      if (hit) return hit;
    }
  }
  return null;
}

function findLineTrigger(scopes: ParentNode[], fallbackScopes: ParentNode[] = []): HTMLElement | null {
  const selectors = [
    '.player-videoline-cur',
    '.player-videoline',
    '.player-line-btn',
    '.player-cdn-btn',
    '#player-line-btn',
    '.xgplayer-line',
    '[class*="line-btn"]',
    '[class*="cdn"]',
    '[class*="lineSwitch"]',
  ];
  for (const scope of scopes) {
    for (const sel of selectors) {
      const hit = Array.from(scope.querySelectorAll<HTMLElement>(sel)).find(
        (el) => !isNavigationOrHeaderElement(el) && cleanText(el.textContent).length <= 28
      );
      if (hit) return hit;
    }
  }
  for (const scope of scopes) {
    const candidates = Array.from(
      scope.querySelectorAll<HTMLElement>('button, [role="button"], span, div')
    );
    const hit = candidates.find((el) => {
      if (isNavigationOrHeaderElement(el) || el.children.length > 3) return false;
      const t = cleanText(el.textContent);
      return t.length > 0 && t.length <= 16 && /^(线路|主线|备线|CDN|默认线路)/i.test(t);
    });
    if (hit) return hit;
  }
  for (const scope of fallbackScopes) {
    for (const sel of selectors) {
      const hit = Array.from(scope.querySelectorAll<HTMLElement>(sel)).find(
        (el) => !isNavigationOrHeaderElement(el) && cleanText(el.textContent).length <= 28
      );
      if (hit) return hit;
    }
  }
  return null;
}

interface DiscoveredGroup {
  items: { el: HTMLElement | null; option: StreamOptionItem }[];
  source: 'dom' | 'bili-api';
}

function extractGroupBySelectors(
  scopes: ParentNode[],
  selectors: string[],
  keywordPattern: RegExp,
  oppositePattern: RegExp,
  triggerText?: string
): DiscoveredGroup | null {
  for (const scope of scopes) {
    for (const sel of selectors) {
      const matchedNodes = Array.from(scope.querySelectorAll<HTMLElement>(sel)).filter((el) => {
        if (isNavigationOrHeaderElement(el)) return false;
        const t = cleanText(el.textContent);
        return t.length > 0 && t.length <= 28;
      });
      if (matchedNodes.length < 2) continue;

      // Validate each immediate menu container independently so sibling menus
      // (e.g. two tipItem lists for lines and qualities) never merge together.
      const byParent = new Map<ParentNode, HTMLElement[]>();
      for (const node of matchedNodes) {
        const parent = node.parentElement || scope;
        const bucket = byParent.get(parent);
        if (bucket) bucket.push(node);
        else byParent.set(parent, [node]);
      }

      for (const nodes of byParent.values()) {
        if (nodes.length < 2) continue;
        const seen = new Set<string>();
        const items: { el: HTMLElement; option: StreamOptionItem }[] = [];
        nodes.forEach((el, idx) => {
          const label = cleanText(el.textContent);
          if (!label || seen.has(label)) return;
          seen.add(label);
          items.push({
            el,
            option: {
              id: `${idx}:${label}`,
              label,
              active: isElementActive(el, triggerText),
              locked: isOptionLocked(el),
            },
          });
        });
        if (items.length >= 2) {
          const matches = items.filter((item) => keywordPattern.test(item.option.label));
          const oppositeMatches = items.filter(
            (item) =>
              oppositePattern.test(item.option.label) && !keywordPattern.test(item.option.label)
          );
          if (
            matches.length >= Math.max(2, Math.ceil(items.length * 0.6)) &&
            oppositeMatches.length < matches.length
          ) {
            return { items, source: 'dom' };
          }
        }
      }
    }
  }
  return null;
}

function extractGroupHeuristically(
  scopes: ParentNode[],
  keywordPattern: RegExp,
  oppositePattern: RegExp,
  triggerText?: string
): DiscoveredGroup | null {
  // Only scan player root if available (avoid scanning thousands of page-wide divs)
  const effectiveScopes = scopes.length > 1 ? [scopes[0]] : scopes;
  const orderedSelectors = ['ul', '[role="menu"]', '[class*="menu"]', '[class*="list"]', '[class*="panel"]'];
  for (const scope of effectiveScopes) {
    for (const sel of orderedSelectors) {
      const containers = Array.from(scope.querySelectorAll<HTMLElement>(sel));
      for (const container of containers) {
        if (isNavigationOrHeaderElement(container)) continue;
        const children = Array.from(container.children).filter(
          (c): c is HTMLElement => c instanceof HTMLElement && !isNavigationOrHeaderElement(c)
        );
        if (children.length < 2 || children.length > 14) continue;
        // Never treat a parent wrapper containing nested lists or complex widgets as an option list
        if (
          children.some(
            (c) => Boolean(c.querySelector('ul, li')) || c.querySelectorAll('*').length > 4
          )
        ) {
          continue;
        }
        const firstTag = children[0].tagName;
        if (!children.every((c) => c.tagName === firstTag)) continue;

        const labels = children.map((c) => cleanText(c.textContent));
        const validLabels = labels.filter((t) => t.length > 0 && t.length <= 24);
        if (validLabels.length !== children.length) continue;
        if (validLabels.some((t) => oppositePattern.test(t) && !keywordPattern.test(t))) {
          continue;
        }
        const matches = validLabels.filter((t) => keywordPattern.test(t));
        if (matches.length >= Math.max(2, Math.ceil(children.length * 0.6))) {
          const seen = new Set<string>();
          const items: { el: HTMLElement; option: StreamOptionItem }[] = [];
          children.forEach((el, idx) => {
            const label = cleanText(el.textContent);
            if (!label || seen.has(label)) return;
            seen.add(label);
            items.push({
              el,
              option: {
                id: `${idx}:${label}`,
                label,
                active: isElementActive(el, triggerText),
                locked: isOptionLocked(el),
              },
            });
          });
          if (items.length >= 2) return { items, source: 'dom' };
        }
      }
    }
  }
  return null;
}

/**
 * Query Bilibili's native main-world EmbedPlayer.instance (works top-frame & blanc iframe).
 */
async function readBilibiliMainWorldQualities(): Promise<DiscoveredGroup | null> {
  try {
    const data = (await webFrame.executeJavaScript(`(() => {
      const findInst = () => {
        if (window.EmbedPlayer?.instance?.getPlayerInfo) return window.EmbedPlayer.instance;
        const iframes = document.querySelectorAll('iframe');
        for (const f of iframes) {
          try {
            if (f.contentWindow?.EmbedPlayer?.instance?.getPlayerInfo) {
              return f.contentWindow.EmbedPlayer.instance;
            }
          } catch {}
        }
        return null;
      };
      const inst = findInst();
      if (!inst) return null;
      const info = inst.getPlayerInfo();
      if (!info || !Array.isArray(info.qualityCandidates)) return null;
      return {
        current: String(info.quality ?? ''),
        candidates: info.qualityCandidates.map(c => ({ qn: String(c.qn), desc: String(c.desc) }))
      };
    })()`)) as {
      current: string;
      candidates: { qn: string; desc: string }[];
    } | null;

    if (!data || data.candidates.length === 0) return null;
    return {
      source: 'bili-api',
      items: data.candidates.map((c) => ({
        el: null,
        option: {
          id: `bili:${c.qn}`,
          label: c.desc,
          active: c.qn === data.current,
          locked: false,
        },
      })),
    };
  } catch {
    return null;
  }
}

async function discoverGroups(): Promise<{
  qualityGroup: DiscoveredGroup | null;
  lineGroup: DiscoveredGroup | null;
}> {
  const platform = detectPlatform();
  const scopes = getSearchScopes();
  const fallbackScopes = getSelectorFallbackScopes(scopes);
  const qualityTriggerText = cleanText(findQualityTrigger(scopes, fallbackScopes)?.textContent);
  const lineTriggerText = cleanText(findLineTrigger(scopes, fallbackScopes)?.textContent);

  const qualitySelectorsByPlatform: Record<PlatformId, string[]> = {
    huya: ['.player-videotype-list li', '#player-videotype-list li'],
    douyu: ['[class*="rate"] ul li', '[class*="tipItem"] ul li'],
    bilibili: ['.quality-wrap .list-it', '.quality-panel .item', '.quality-list li'],
    douyin: ['.xgplayer-definition ul li', '[data-e2e="quality-list"] li', '.gear .item', '[class*="clarity"] [class*="item"]'],
    xiaohongshu: ['[class*="quality"] li', '[class*="clarity"] [class*="item"]', '.xgplayer-definition ul li'],
  };

  const lineSelectorsByPlatform: Record<PlatformId, string[]> = {
    huya: ['.player-videoline-list li', '.player-line-list li', '#player-line-list li'],
    douyu: ['[class*="line"] ul li', '[class*="cdn"] li', '[class*="tipItem"] ul li'],
    bilibili: ['.line-wrap .list-it', '[class*="line-list"] li'],
    douyin: ['.xgplayer-line ul li', '[class*="line-list"] li'],
    xiaohongshu: ['[class*="line"] li', '.xgplayer-line ul li'],
  };

  let qualityGroup: DiscoveredGroup | null = null;
  if (platform === 'bilibili') {
    qualityGroup = await readBilibiliMainWorldQualities();
  }
  // Always exhaust both explicit and heuristic discovery inside the player root
  // BEFORE falling back to document.body for sibling/portaled menus.
  if (!qualityGroup && platform) {
    qualityGroup = extractGroupBySelectors(
      scopes,
      qualitySelectorsByPlatform[platform],
      QUALITY_KW,
      LINE_KW,
      qualityTriggerText
    );
  }
  if (!qualityGroup) {
    qualityGroup = extractGroupHeuristically(scopes, QUALITY_KW, LINE_KW, qualityTriggerText);
  }
  if (!qualityGroup && platform && fallbackScopes.length > 0) {
    qualityGroup = extractGroupBySelectors(
      fallbackScopes,
      qualitySelectorsByPlatform[platform],
      QUALITY_KW,
      LINE_KW,
      qualityTriggerText
    );
  }

  let lineGroup = platform
    ? extractGroupBySelectors(
        scopes,
        lineSelectorsByPlatform[platform],
        LINE_KW,
        QUALITY_KW,
        lineTriggerText
      )
    : null;
  if (!lineGroup) {
    lineGroup = extractGroupHeuristically(scopes, LINE_KW, QUALITY_KW, lineTriggerText);
  }
  if (!lineGroup && platform && fallbackScopes.length > 0) {
    lineGroup = extractGroupBySelectors(
      fallbackScopes,
      lineSelectorsByPlatform[platform],
      LINE_KW,
      QUALITY_KW,
      lineTriggerText
    );
  }

  return { qualityGroup, lineGroup };
}

async function emitStreamOptions(force = false): Promise<void> {
  try {
    const { qualityGroup, lineGroup } = await discoverGroups();
    const payload: StreamOptionsInfo = {
      qualities: qualityGroup ? qualityGroup.items.map((i) => i.option) : [],
      lines: lineGroup ? lineGroup.items.map((i) => i.option) : [],
    };
    const serialized = JSON.stringify(payload);
    if (!force && serialized === lastEmittedJson) return;
    lastEmittedJson = serialized;
    ipcRenderer.sendToHost('livehub:stream-options', payload);
  } catch {
    // Ignore transient DOM states
  }
}

async function probeStreamOptions(allowClickFallback: boolean): Promise<void> {
  const scopes = getSearchScopes();
  const fallbackScopes = getSelectorFallbackScopes(scopes);
  const qTrigger = findQualityTrigger(scopes, fallbackScopes);
  const lTrigger = findLineTrigger(scopes, fallbackScopes);

  if (qTrigger) {
    simulateHover(qTrigger, true);
    await sleep(180);
    await emitStreamOptions(true);
    simulateHover(qTrigger, false);
  }

  if (lTrigger) {
    simulateHover(lTrigger, true);
    await sleep(180);
    await emitStreamOptions(true);
    simulateHover(lTrigger, false);
  }

  if (allowClickFallback) {
    const { qualityGroup, lineGroup } = await discoverGroups();
    if (!qualityGroup && qTrigger) {
      simulateClick(qTrigger);
      await sleep(220);
      await emitStreamOptions(true);
      simulateClick(qTrigger);
    }
    if (!lineGroup && lTrigger) {
      simulateClick(lTrigger);
      await sleep(220);
      await emitStreamOptions(true);
      simulateClick(lTrigger);
    }
  }

  await emitStreamOptions(true);
}

async function selectStreamOption(kind: 'quality' | 'line', targetId: string): Promise<void> {
  const platform = detectPlatform();

  // Bilibili native main-world API switch
  if (kind === 'quality' && platform === 'bilibili' && targetId.startsWith('bili:')) {
    const qn = targetId.slice('bili:'.length);
    try {
      await webFrame.executeJavaScript(`(async () => {
        const findInst = () => {
          if (window.EmbedPlayer?.instance) return window.EmbedPlayer.instance;
          const iframes = document.querySelectorAll('iframe');
          for (const f of iframes) {
            try {
              if (f.contentWindow?.EmbedPlayer?.instance) return f.contentWindow.EmbedPlayer.instance;
            } catch {}
          }
          return null;
        };
        const inst = findInst();
        if (!inst) return;
        if (typeof inst.switchQualityAsync === 'function') {
          await inst.switchQualityAsync(${JSON.stringify(qn)});
        } else if (typeof inst.switchQuality === 'function') {
          inst.switchQuality(${JSON.stringify(qn)});
        }
      })()`);
    } catch {
      // Fallback to DOM below if API threw
    }
    await sleep(600);
    await emitStreamOptions(true);
    return;
  }

  const scopes = getSearchScopes();
  const fallbackScopes = getSelectorFallbackScopes(scopes);
  const trigger =
    kind === 'quality'
      ? findQualityTrigger(scopes, fallbackScopes)
      : findLineTrigger(scopes, fallbackScopes);
  let group =
    kind === 'quality'
      ? (await discoverGroups()).qualityGroup
      : (await discoverGroups()).lineGroup;

  if (!group && trigger) {
    simulateHover(trigger, true);
    await sleep(180);
    group =
      kind === 'quality'
        ? (await discoverGroups()).qualityGroup
        : (await discoverGroups()).lineGroup;
    if (!group) {
      simulateClick(trigger);
      await sleep(200);
      group =
        kind === 'quality'
          ? (await discoverGroups()).qualityGroup
          : (await discoverGroups()).lineGroup;
    }
  }

  if (group) {
    const targetLabel = targetId.includes(':') ? targetId.split(':').slice(1).join(':') : targetId;
    const match =
      group.items.find((i) => i.option.id === targetId) ||
      group.items.find((i) => i.option.label === targetLabel);

    if (match?.el) {
      if (trigger) {
        simulateHover(trigger, true);
        await sleep(60);
      }
      simulateClick(match.el);
      if (trigger) {
        window.setTimeout(() => simulateHover(trigger, false), 150);
      }
    }
  }

  await sleep(600);
  await emitStreamOptions(true);
}

function ensureStyleTagInDoc(doc: Document): void {
  if (doc.getElementById('livehub-purify-style')) return;
  const target = doc.head || doc.documentElement;
  if (!target) return;

  const styleEl = doc.createElement('style');
  styleEl.id = 'livehub-purify-style';
  styleEl.textContent = PURIFY_CSS;
  target.appendChild(styleEl);
}

function isElementHiddenForPlayback(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    const inlineStyle = (cur as HTMLElement).style;
    if (inlineStyle?.display === 'none' || inlineStyle?.visibility === 'hidden') {
      return true;
    }
    const view = cur.ownerDocument?.defaultView || window;
    if (view && typeof view.getComputedStyle === 'function') {
      try {
        const cs = view.getComputedStyle(cur);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) {
          return true;
        }
      } catch {
        // Ignore mock or detached element style errors
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

function isVideoPlayable(video: HTMLVideoElement): boolean {
  if (isElementHiddenForPlayback(video)) return false;
  if (video.paused === false) return true;
  if (typeof video.readyState === 'number' && video.readyState >= 2) return true;
  if (typeof video.currentTime === 'number' && video.currentTime > 0) return true;
  if (typeof video.videoWidth === 'number' && video.videoWidth > 0) return true;
  return false;
}

function hasPlayableVisibleVideo(container: Element): boolean {
  if (isElementHiddenForPlayback(container)) return false;
  const videos = Array.from(container.querySelectorAll<HTMLVideoElement>('video'));
  return videos.some((v) => isVideoPlayable(v));
}

function hasAnyVisibleVideo(container: Element): boolean {
  if (isElementHiddenForPlayback(container)) return false;
  const videos = Array.from(container.querySelectorAll<HTMLVideoElement>('video'));
  return videos.some((v) => !isElementHiddenForPlayback(v));
}

function findBestDouyuPlayerRoot(doc: Document): Element | null {
  const standardCandidates = [
    doc.querySelector('#js-player-video-case'),
    doc.querySelector('#bc3 .layout-Player-video'),
    doc.querySelector('#bc3 #room-html5-player'),
    doc.querySelector('.layout-Player-video'),
    doc.querySelector('#room-html5-player'),
  ].filter((el): el is Element => Boolean(el));

  const topicVideos = Array.from(doc.querySelectorAll<HTMLVideoElement>('[data-topic-name] video'));
  const resolveTopicContainer = (v: HTMLVideoElement | undefined): Element | null => {
    const topicParent = v?.parentElement || null;
    return (
      topicParent?.closest(
        '#js-player-video-case, .layout-Player-video, #room-html5-player, [class*="player"], [class*="Player"], [id*="player"]'
      ) || topicParent
    );
  };

  // 1. Prefer a visible standard container holding an actively playing / loaded <video>
  const playableStandard = standardCandidates.find((el) => hasPlayableVisibleVideo(el));
  if (playableStandard) return playableStandard;

  // 2. Next prefer a visible topic container holding an actively playing / loaded <video>
  const playableTopicVideo = topicVideos.find((v) => isVideoPlayable(v));
  if (playableTopicVideo) {
    const container = resolveTopicContainer(playableTopicVideo);
    if (container && !isElementHiddenForPlayback(container)) return container;
  }

  // 3. Next prefer a visible standard container holding any visible <video>
  const visibleVideoStandard = standardCandidates.find((el) => hasAnyVisibleVideo(el));
  if (visibleVideoStandard) return visibleVideoStandard;

  // 4. Next prefer a visible topic container holding any visible <video>
  const visibleTopicVideo = topicVideos.find((v) => !isElementHiddenForPlayback(v));
  if (visibleTopicVideo) {
    const container = resolveTopicContainer(visibleTopicVideo);
    if (container && !isElementHiddenForPlayback(container)) return container;
  }

  // 5. Fallback before any visible video mounts
  return standardCandidates.find((el) => !isElementHiddenForPlayback(el)) || standardCandidates[0] || resolveTopicContainer(topicVideos[0]);
}

function tagPlayerRootInDoc(doc: Document, platform: PlatformId): void {
  let candidate: Element | null = null;

  if (platform === 'huya') {
    // Must wrap #videoContainer so #player-ctrl-wrap (controls/quality/line) stays visible!
    candidate = doc.querySelector('#videoContainer') || doc.querySelector('#player-wrap');
  } else if (platform === 'douyu') {
    candidate = findBestDouyuPlayerRoot(doc);
  } else if (platform === 'bilibili') {
    candidate =
      doc.querySelector('#live-player-ctnr') ||
      doc.querySelector('#player-ctnr') ||
      doc.querySelector('.live-player-mounter');
    if (!candidate && doc === document) {
      // Official/event rooms like live.bilibili.com/6 mount the room inside an iframe
      candidate = doc.querySelector(
        'iframe[src*="live.bilibili.com/blanc"], iframe[src*="live.bilibili.com/"]'
      );
    }
  } else if (platform === 'douyin') {
    const players = Array.from(
      doc.querySelectorAll<HTMLElement>(
        '[data-e2e="living-container"] .douyin-player, [data-e2e="living-container"] .xgplayer, .douyin-player, .xgplayer'
      )
    ).filter((el) => !el.closest('.__pre_create_player__') && !el.className.includes('PreCreatePlayer'));

    // Pick the active player containing a real video with largest area
    let bestArea = -1;
    for (const p of players) {
      const hasVid = Boolean(p.querySelector('video'));
      if (!hasVid) continue;
      const r = p.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        candidate = p;
      }
    }
    if (!candidate) {
      candidate = players[0] || doc.querySelector('[data-e2e="living-container"]') || null;
    }
  } else if (platform === 'xiaohongshu') {
    if (!isXiaohongshuLiveRoomDoc(doc)) {
      doc
        .querySelectorAll('[data-livehub-player-root="1"]')
        .forEach((el) => el.removeAttribute('data-livehub-player-root'));
      return;
    }
    const videos = Array.from(doc.querySelectorAll<HTMLVideoElement>('video'));
    let activeVid: HTMLVideoElement | null = null;
    let bestArea = -1;
    for (const v of videos) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        activeVid = v;
      }
    }
    // Prefer `.main-player` first so voice/multi-mic rooms (where `.xgplayer` sits inside `.hide-video-player`)
    // preserve the full mic-avatar stage instead of promoting the hidden blank video box.
    candidate =
      doc.querySelector('.main-player') ||
      activeVid?.closest(
        '.main-player, .xgplayer, [class*="player-container"], [class*="live-player"], [class*="video-container"]'
      ) ||
      activeVid?.parentElement ||
      null;
  }

  if (candidate && candidate.getAttribute('data-livehub-player-root') !== '1') {
    doc
      .querySelectorAll('[data-livehub-player-root="1"]')
      .forEach((el) => el.removeAttribute('data-livehub-player-root'));
    candidate.setAttribute('data-livehub-player-root', '1');
    (doc.defaultView || window).dispatchEvent(new Event('resize'));
  }
}

function pauseStrayBackgroundVideos(doc: Document): void {
  if (currentConfig.mode !== 'pure') return;
  const root = doc.querySelector('[data-livehub-player-root="1"]');
  if (!root) return;
  const videos = Array.from(doc.querySelectorAll<HTMLVideoElement>('video'));
  for (const v of videos) {
    if (!root.contains(v) && !v.paused) {
      try {
        v.muted = true;
        v.pause();
      } catch {
        // Ignore
      }
    }
  }
}

function runAdSkipper(): void {
  const platform = detectPlatform();
  if (!platform) return;

  for (const doc of getPlayerDocuments()) {
    try {
      if (platform === 'huya') {
        // Based on weihubeats/Huya-Ad-Skipper
        const skipOrClose = Array.from(
          doc.querySelectorAll<HTMLElement>(
            '.ab-skip, .player-ad-skip, .ab-close, .ab-close-2, .player-ad-close, .room-ad-close, .ext-room-ad-close, .gg-close, [id*="ad_close"]'
          )
        );
        for (const el of skipOrClose) {
          if (el.offsetParent !== null) {
            el.click();
          }
        }
        const abTags = Array.from(doc.querySelectorAll<HTMLElement>('.new-ad-close-style i'));
        for (const tag of abTags) {
          if (tag.offsetParent !== null && (tag.textContent || '').includes('关闭')) {
            tag.click();
          }
        }
      } else if (platform === 'douyu') {
        const adCloses = Array.from(
          doc.querySelectorAll<HTMLElement>(
            '.LotteryContainer [class*="close"], .PaladinWeek-toast [class*="close"], .ChargeGuide [class*="close"], .SignInBox [class*="close"]'
          )
        );
        for (const el of adCloses) {
          if (el.offsetParent !== null) {
            el.click();
          }
        }
      } else if (platform === 'bilibili') {
        const popCloses = Array.from(
          doc.querySelectorAll<HTMLElement>(
            '.web-live-room-qa-pop .close, .ads-panel .close, .vip-guide-tip .close-btn'
          )
        );
        for (const el of popCloses) {
          if (el.offsetParent !== null) {
            el.click();
          }
        }
      } else if (platform === 'douyin') {
        // Based on YU-1021/better-douyin: dismiss/remove forced login & feature-guide overlays in pure mode
        if (currentConfig.mode === 'pure') {
          doc
            .querySelectorAll(
              '.douyin_login_iframe, div[id^="login-full-panel-"], [id^="related-video-card-login-guide"]'
            )
            .forEach((el) => el.remove());

          // Dismiss Douyin floating feature-promo dialogs (e.g. "新功能：三屏模式")
          const tripleCanvases = Array.from(
            doc.querySelectorAll<HTMLElement>('canvas.douyin-player-triple-video-canvas')
          );
          for (const cv of tripleCanvases) {
            let box: HTMLElement | null = cv.parentElement;
            for (let depth = 0; depth < 6 && box; depth++) {
              const txt = box.innerText || '';
              if (txt.includes('三屏模式') || txt.includes('点击体验')) {
                const closeBtn = box.querySelector<HTMLElement>('svg, button, [class*="close"]');
                if (closeBtn) {
                  try {
                    closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                  } catch {
                    // Ignore
                  }
                }
                box.style.setProperty('display', 'none', 'important');
                break;
              }
              box = box.parentElement;
            }
          }
        }
      }
    } catch {
      // Ignore transient DOM exceptions
    }
  }
}

function applyConfigAttributes(forceResize = false): void {
  const platform = detectPlatform();
  for (const doc of getPlayerDocuments()) {
    const root = doc.documentElement;
    if (!root) continue;

    // Never apply overflow-hidden / pure player lock on Xiaohongshu Live Plaza (/livelist) or non-room SPA pages
    const isNonRoomXhsPage = platform === 'xiaohongshu' && !isXiaohongshuLiveRoomDoc(doc);
    if (isNonRoomXhsPage) {
      root.removeAttribute('data-livehub-pure');
      doc
        .querySelectorAll('[data-livehub-player-root="1"]')
        .forEach((el) => el.removeAttribute('data-livehub-player-root'));
      if (platform && root.getAttribute('data-livehub-platform') !== platform) {
        root.setAttribute('data-livehub-platform', platform);
      }
      continue;
    }

    if (platform && root.getAttribute('data-livehub-platform') !== platform) {
      root.setAttribute('data-livehub-platform', platform);
    }
    if (root.getAttribute('data-livehub-adblock') !== '1') {
      root.setAttribute('data-livehub-adblock', '1');
    }
    const pureVal = currentConfig.mode === 'pure' ? '1' : '0';
    const modeChanged = root.getAttribute('data-livehub-pure') !== pureVal;
    if (modeChanged) root.setAttribute('data-livehub-pure', pureVal);

    const giftsVal = currentConfig.hideGiftEffects ? '1' : '0';
    if (root.getAttribute('data-livehub-hide-gifts') !== giftsVal) {
      root.setAttribute('data-livehub-hide-gifts', giftsVal);
    }

    const danmakuVal = currentConfig.danmakuEnabled ? '1' : '0';
    if (root.getAttribute('data-livehub-danmaku') !== danmakuVal) {
      root.setAttribute('data-livehub-danmaku', danmakuVal);
    }

    ensureStyleTagInDoc(doc);
    if (platform) {
      tagPlayerRootInDoc(doc, platform);
    }
    pauseStrayBackgroundVideos(doc);

    if (forceResize || modeChanged) {
      (doc.defaultView || window).dispatchEvent(new Event('resize'));
    }
  }
}

function scoreWebviewQualityLabel(label: string): number {
  if (/4k|2160/i.test(label)) return 600;
  if (/2k|1440/i.test(label)) return 550;
  if (/杜比|真彩|hdr/i.test(label)) return 520;
  if (/原画/i.test(label)) return 500;
  if (/蓝光.*(20|16|10|8)m|蓝光.*60/i.test(label)) return 460;
  if (/蓝光|1080/i.test(label)) return 400;
  if (/超清|720.*60/i.test(label)) return 300;
  if (/高帧率/i.test(label)) return 250;
  if (/高清|720/i.test(label)) return 200;
  if (/标清|540|480/i.test(label)) return 100;
  if (/流畅|极速|360/i.test(label)) return 50;
  if (/自动/i.test(label)) return 10;
  return -1;
}

async function tryAutoHighestQuality(): Promise<void> {
  if (!currentConfig.autoHighestQuality) return;
  const href = window.location.href;
  if (href === lastQualityUrl) return;

  const { qualityGroup } = await discoverGroups();
  if (!qualityGroup || qualityGroup.items.length === 0) return;

  const unlocked = qualityGroup.items.filter(
    (i) => !i.option.locked && scoreWebviewQualityLabel(i.option.label) > 0
  );
  if (unlocked.length === 0) return;

  // Score every unlocked tier explicitly so ascending menus (e.g. Douyin/Bilibili) NEVER pick 标清/流畅!
  const preferred = [...unlocked].sort(
    (a, b) => scoreWebviewQualityLabel(b.option.label) - scoreWebviewQualityLabel(a.option.label)
  )[0];

  if (preferred && !preferred.option.active) {
    await selectStreamOption('quality', preferred.option.id);
  }
  lastQualityUrl = href;
}

const INITIAL_DOUYIN_ROOM_PATH =
  typeof window !== 'undefined' &&
  window.location?.hostname?.toLowerCase().includes('live.douyin.com') &&
  /^\/\d+\/?$/.test(window.location.pathname)
    ? window.location.pathname.replace(/\/+$/, '')
    : null;

function installDouyinOfflinePlazaGuard(): void {
  if (!INITIAL_DOUYIN_ROOM_PATH) return;
  try {
    void webFrame.executeJavaScript(`(() => {
      if (window.__livehubDouyinGuard) return;
      window.__livehubDouyinGuard = true;
      const lockedPath = ${JSON.stringify(INITIAL_DOUYIN_ROOM_PATH)};
      const isPlazaTarget = (u) => {
        if (!u) return false;
        try {
          const parsed = new URL(String(u), window.location.origin);
          if (!parsed.hostname.includes('live.douyin.com')) return false;
          const p = parsed.pathname.replace(/\\/+$/, '') || '/';
          return p === '/' || p.startsWith('/category');
        } catch {
          return false;
        }
      };
      const origPush = history.pushState.bind(history);
      const origReplace = history.replaceState.bind(history);
      history.pushState = function(state, title, url) {
        if (isPlazaTarget(url)) return;
        return origPush(state, title, url);
      };
      history.replaceState = function(state, title, url) {
        if (isPlazaTarget(url)) return;
        return origReplace(state, title, url);
      };
      // If Douyin already swapped URL to plaza before script ran, stop auto-playing plaza feed
      if (window.location.pathname.replace(/\\/+$/, '') !== lockedPath && isPlazaTarget(window.location.href)) {
        document.querySelectorAll('video').forEach((v) => { try { v.pause(); v.muted = true; } catch {} });
      }
    })()`);
  } catch {
    // Ignore
  }
}

function sendMetaToHost(): void {
  try {
    const rawTitle = (document.title || '')
      .replace(/[-_｜|]\s*(虎牙直播|斗鱼直播|哔哩哔哩直播|抖音直播).*$/i, '')
      .trim();
    const isGenericDouyinPlazaTitle =
      Boolean(INITIAL_DOUYIN_ROOM_PATH) &&
      (!rawTitle || /^(抖音直播广场|抖音直播|抖音-记录美好生活|直播广场)$/i.test(rawTitle));
    const hasVideo = getPlayerDocuments().some((doc) => Boolean(doc.querySelector('video')));
    ipcRenderer.sendToHost('livehub:meta', {
      title: isGenericDouyinPlazaTitle ? '' : rawTitle || document.title,
      url: window.location.href,
      hasVideo,
    });
  } catch {
    // Ignore if host listener is unavailable
  }
}

ipcRenderer.on('livehub:config', (_event, config: Partial<WebviewPurifyConfig>) => {
  currentConfig = { ...currentConfig, ...config };
  applyConfigAttributes();
});

ipcRenderer.on('livehub:probe-options', () => {
  void probeStreamOptions(true);
});

ipcRenderer.on('livehub:select-quality', (_event, targetId: string) => {
  void selectStreamOption('quality', targetId);
});

ipcRenderer.on('livehub:select-line', (_event, targetId: string) => {
  void selectStreamOption('line', targetId);
});

function needsPlayerRootRefresh(): boolean {
  const platform = detectPlatform();
  return getPlayerDocuments().some((doc) => {
    if (platform === 'xiaohongshu' && !isXiaohongshuLiveRoomDoc(doc)) {
      return false;
    }
    const curRoot = doc.querySelector('[data-livehub-player-root="1"]');
    if (!curRoot || !doc.getElementById('livehub-purify-style')) return true;
    if (platform === 'douyu') {
      if (curRoot.tagName === 'VIDEO') return true;
      const best = findBestDouyuPlayerRoot(doc);
      if (best && best !== curRoot) {
        const curPlayable = hasPlayableVisibleVideo(curRoot);
        const bestPlayable = hasPlayableVisibleVideo(best);
        if (curPlayable && !bestPlayable) return false;
        const curVisibleVideo = hasAnyVisibleVideo(curRoot);
        const bestVisibleVideo = hasAnyVisibleVideo(best);
        if (bestPlayable || (bestVisibleVideo && !curVisibleVideo) || !curVisibleVideo) {
          return true;
        }
      }
    }
    if (platform === 'xiaohongshu') {
      const mainPlayer = doc.querySelector('.main-player');
      return Boolean(mainPlayer && curRoot !== mainPlayer);
    }
    return (
      curRoot.getAttribute('data-e2e') === 'living-container' &&
      Boolean(doc.querySelector('.douyin-player video, .xgplayer video'))
    );
  });
}

let xiaohongshuShareFallbackInstalled = false;

/**
 * Xiaohongshu's live player share button (`xg-icon.xg-share`) fetches `/api/sns/red/live/web/share`,
 * which rejects anonymous/guest sessions (`code: -104`) without falling back to `location.href`, and
 * also fails if the `<webview>` loses focus before the async XHR finishes (`navigator.clipboard.writeText`).
 *
 * When the user performs a trusted click on the share control inside a Xiaohongshu live room, arm a
 * short-lived (4.5s) isolated-world observer: if Xiaohongshu's native copy succeeds we do nothing; if it
 * mounts its `复制失败` toast, we copy the validated room URL via main-process clipboard IPC and update
 * the toast in-place before first paint.
 */
function installXiaohongshuShareFallback(): void {
  if (xiaohongshuShareFallbackInstalled || detectPlatform() !== 'xiaohongshu') return;
  xiaohongshuShareFallbackInstalled = true;

  const TOAST_SELECTOR =
    '.reds-toast, [class*="toast"]:not([class*="container"]), [class*="Toast"]:not([class*="Container"])';
  let shareObserver: MutationObserver | null = null;
  let disarmTimer: number | null = null;
  let armedHref = '';
  let handledToastCount = 0;

  const disarm = () => {
    if (disarmTimer !== null) {
      window.clearTimeout(disarmTimer);
      disarmTimer = null;
    }
    if (shareObserver) {
      shareObserver.disconnect();
      shareObserver = null;
    }
    armedHref = '';
    handledToastCount = 0;
  };

  const scheduleDisarm = (delayMs: number) => {
    if (disarmTimer !== null) {
      window.clearTimeout(disarmTimer);
    }
    disarmTimer = window.setTimeout(disarm, delayMs);
  };

  const replaceFailureText = (toastEl: HTMLElement, nextMessage: string) => {
    let replaced = false;
    const walker = document.createTreeWalker(toastEl, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const val = node.nodeValue || '';
      if (/复制.*失败/.test(val)) {
        node.nodeValue = nextMessage;
        replaced = true;
      }
      node = walker.nextNode();
    }
    if (!replaced) {
      const leaf = Array.from(toastEl.querySelectorAll<HTMLElement>('*')).find(
        (child) => child.children.length === 0 && /复制.*失败/.test(child.textContent || '')
      );
      if (leaf) {
        leaf.textContent = nextMessage;
      } else {
        toastEl.textContent = nextMessage;
      }
    }
  };

  const inspectToastCandidate = (toastEl: HTMLElement) => {
    if (
      !armedHref ||
      toastEl.hasAttribute('data-livehub-share-fixed') ||
      toastEl.closest('[data-livehub-share-fixed="1"]')
    ) {
      return;
    }
    const txt = (toastEl.textContent || '').trim();
    if (!txt) return;

    if (txt.includes('复制成功')) {
      disarm();
      return;
    }
    if (!/复制.*失败/.test(txt)) return;

    toastEl.setAttribute('data-livehub-share-fixed', '1');
    // `xg-share` binds two duplicate handlers in Xiaohongshu's bundle and emits two parallel XHRs;
    // suppress the duplicate second toast once the first one has already copied & notified.
    if (handledToastCount >= 1) {
      toastEl.style.display = 'none';
      return;
    }
    handledToastCount += 1;

    const prevVisibility = toastEl.style.visibility;
    toastEl.style.visibility = 'hidden';
    const targetHref = armedHref;

    void ipcRenderer
      .invoke('livehub:webview-copy-share-url', targetHref)
      .then((res: { ok?: boolean } | null | undefined) => {
        if (res?.ok) {
          replaceFailureText(toastEl, '复制成功，快去分享给好友吧');
          scheduleDisarm(900);
        }
        toastEl.style.visibility = prevVisibility;
      })
      .catch(() => {
        toastEl.style.visibility = prevVisibility;
      });
  };

  const scanNodeForShareToasts = (node: Node) => {
    if (!armedHref) return;
    const el =
      node instanceof HTMLElement
        ? node
        : node.parentElement instanceof HTMLElement
          ? node.parentElement
          : null;
    if (!el) return;

    const directToast = el.closest<HTMLElement>(TOAST_SELECTOR);
    if (directToast) {
      inspectToastCandidate(directToast);
    }
    const nestedToasts = el.querySelectorAll<HTMLElement>(TOAST_SELECTOR);
    nestedToasts.forEach(inspectToastCandidate);
  };

  document.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted || !isXiaohongshuLiveRoomDoc(document)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const shareTrigger = target.closest(
        'xg-icon.xg-share, .xg-share, button.share-icon, .share-icon-container'
      );
      if (!shareTrigger || !document.documentElement) return;

      disarm();
      armedHref = window.location.href;
      shareObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'characterData') {
            scanNodeForShareToasts(m.target);
          } else {
            m.addedNodes.forEach(scanNodeForShareToasts);
          }
        }
      });
      shareObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      scheduleDisarm(4500);
    },
    true
  );
}

function startEarlyPurify(): void {
  // Apply purify CSS at document_start so hidden sidebars/gifts/ads never lay out or paint during page load
  const attach = () => {
    if (!document.documentElement) {
      window.setTimeout(attach, 16);
      return;
    }
    installDouyinOfflinePlazaGuard();
    installXiaohongshuShareFallback();
    applyConfigAttributes(false);
    sendMetaToHost();

    let mutationTimer: number | null = null;
    const observer = new MutationObserver(() => {
      if (mutationTimer !== null) return;
      mutationTimer = window.setTimeout(() => {
        mutationTimer = null;
        if (needsPlayerRootRefresh()) {
          applyConfigAttributes(false);
        }
      }, 600);
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  };

  attach();
}

function bootstrap(): void {
  applyConfigAttributes(true);
  sendMetaToHost();

  window.setTimeout(() => {
    applyConfigAttributes(false);
    runAdSkipper();
    void probeStreamOptions(false).then(() => {
      void tryAutoHighestQuality();
    });
    sendMetaToHost();
  }, 1400);

  window.setTimeout(() => {
    runAdSkipper();
    void emitStreamOptions(false);
  }, 3000);

  let adTickCount = 0;
  const runAdSkipperLoop = () => {
    if (!document.hidden) {
      runAdSkipper();
    }
    adTickCount += 1;
    // Run briskly during the first ~20s after load for startup ad popups, then back off to 5s to save CPU
    window.setTimeout(runAdSkipperLoop, adTickCount < 12 ? 1500 : 5000);
  };
  window.setTimeout(runAdSkipperLoop, 1500);

  let steadyOptionTicks = 0;
  window.setInterval(() => {
    if (document.hidden) return;
    if (needsPlayerRootRefresh()) {
      applyConfigAttributes(false);
    }
    sendMetaToHost();
    if (window.location.href !== lastProbedUrl) {
      lastProbedUrl = window.location.href;
      steadyOptionTicks = 0;
      window.setTimeout(() => {
        applyConfigAttributes(true);
        void probeStreamOptions(false).then(() => {
          void tryAutoHighestQuality();
        });
      }, 1500);
    } else {
      // Once stream options are already discovered on this URL, only re-scan every ~30s instead of every 6s
      steadyOptionTicks += 1;
      const hasOptions = lastEmittedJson.length > 30;
      if (!hasOptions || steadyOptionTicks % 5 === 0) {
        void emitStreamOptions(false);
      }
    }
  }, 6000);
}

if (!(globalThis as Record<string, unknown>).__LIVEHUB_PRELOAD_TEST__) {
  // Only forward an activity hint from a child of this live page. Never pass
  // page-provided coordinates, IPC channels or other data to the main process.
  let lastWheelAt = -Infinity;
  window.addEventListener('message', (event) => {
    if (!event.isTrusted || event.data !== 'livehub:frame-wheel' || !event.source || event.source === window) return;
    if ((event.source as WindowProxy).top !== window) return;
    const now = performance.now();
    if (now - lastWheelAt < 100) return;
    lastWheelAt = now;
    ipcRenderer.send('livehub:frame-wheel');
  });

  startEarlyPurify();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
}

export {
  QUALITY_KW,
  LINE_KW,
  isNavigationOrHeaderElement,
  getSearchScopes,
  findQualityTrigger,
  findLineTrigger,
  extractGroupBySelectors,
  extractGroupHeuristically,
  discoverGroups,
  simulateClick,
  tagPlayerRootInDoc,
  needsPlayerRootRefresh,
  scoreWebviewQualityLabel,
  tryAutoHighestQuality,
};
