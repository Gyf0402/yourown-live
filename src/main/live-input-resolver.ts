import {
  buildCanonicalUrl,
  buildWebRoomId,
  cookieDomainMatches,
  isLivePlatform,
  isValidXiaohongshuRoomId,
  parseLiveInput,
  suggestWebSiteName,
} from '../shared/platforms';
import type { ChannelPlatform, ResolvedLiveInput } from '../shared/types';
import {
  normalizeLiveTarget,
  projectRestrictedLiveInputFailure,
  requestRestrictedHttp,
  validateRestrictedLiveUrl,
  type RestrictedFetcher,
  type RestrictedHttpOptions,
} from './restricted-http';
import {
  enrichXiaohongshuRoomMeta,
  resolveDouyuRealRid,
  type StreamTransportOptions,
} from './stream-extractor';

export const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

export async function resolveShortLiveInput(
  rawInput: string,
  fallbackPlatform?: ChannelPlatform,
  restricted?: RestrictedHttpOptions
): Promise<ResolvedLiveInput> {
  const controller = new AbortController();
  const deadlineAt = Math.min(restricted?.deadlineAt ?? Infinity, Date.now() + (restricted?.timeoutMs ?? 7500));
  const restrictedOptions = { ...restricted, deadlineAt };
  const fetchRestricted: RestrictedFetcher = async (url, init, readOptions) =>
    (await requestRestrictedHttp(url, init, { ...restrictedOptions, ...readOptions })).response;
  const transport: StreamTransportOptions = restricted
    ? {
        transportPolicy: 'restricted',
        signal: AbortSignal.timeout(Math.max(0, deadlineAt - Date.now())),
        restrictedFetcher:
          restricted.lookupAllFn || restricted.allowLoopbackForTest || restricted.maxBodyBytes
            ? fetchRestricted
            : undefined,
      }
    : {};
  const initial = parseLiveInput(rawInput, fallbackPlatform);
  if (initial.ok && restricted) {
    if (!normalizeLiveTarget(initial.platform, initial.roomId)) {
      return { ok: false, needsPlatform: false, reason: '请选择有效的直播间' };
    }
    try {
      validateRestrictedLiveUrl(new URL(initial.url));
    } catch {
      return { ok: false, needsPlatform: false, reason: '直播链接域名不在允许范围内' };
    }
  }
  if (initial.ok) {
    if (initial.platform === 'douyu') {
      try {
        const resolved = await resolveDouyuRealRid(initial.roomId, transport);
        return {
          ...initial,
          roomId: resolved.rid || initial.roomId,
          url: buildCanonicalUrl('douyu', resolved.rid || initial.roomId),
          suggestedName: initial.suggestedName || resolved.room?.nickname,
          suggestedCategory:
            (resolved.room?.second_lvl_name || resolved.room?.cate_name || '').trim() || undefined,
        };
      } catch {
        return initial;
      }
    }
    if (initial.platform === 'xiaohongshu' && initial.roomId !== 'home') {
      try {
        const enriched = await enrichXiaohongshuRoomMeta(initial.roomId, initial.url, transport);
        return {
          ...initial,
          ...(enriched?.hostId ? { hostId: enriched.hostId } : {}),
          suggestedName: initial.suggestedName || enriched?.anchorName,
        };
      } catch {
        return initial;
      }
    }
    return initial;
  }
  if (!initial.needsShortResolve || !initial.shortUrl) {
    return {
      ok: false,
      needsPlatform: initial.needsPlatform,
      roomId: initial.roomId,
      suggestedName: initial.suggestedName,
      reason: initial.reason,
    };
  }

  const timeout = setTimeout(() => controller.abort(), Math.max(0, deadlineAt - Date.now()));
  try {
    const maxHops = 8;
    const visitedUrls: string[] = [initial.shortUrl];
    const seenUrls = new Set<string>([initial.shortUrl]);
    let currentUrl = initial.shortUrl;
    let lastResp: Response | null = null;
    let redirectLoopDetected = false;
    let redirectExhausted = false;
    let invalidRedirect = false;
    let appSchemeTarget: URL | null = null;

    const headers = {
      'User-Agent': MOBILE_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };
    if (restricted) {
      const result = await requestRestrictedHttp(
        initial.shortUrl,
        { signal: controller.signal, headers },
        restrictedOptions
      );
      lastResp = result.response;
      visitedUrls.splice(0, visitedUrls.length, ...result.visitedUrls);
      currentUrl = visitedUrls.at(-1) ?? initial.shortUrl;
      appSchemeTarget = result.appSchemeTarget;
      invalidRedirect = !appSchemeTarget && lastResp.status >= 300 && lastResp.status < 400;
    } else {
      for (let hop = 0; hop < maxHops; hop++) {
        const resp = await fetch(currentUrl, {
          redirect: 'manual',
          signal: controller.signal,
          headers,
        });
        lastResp = resp;
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location');
          if (!loc) {
            invalidRedirect = true;
            break;
          }
          try {
            const nextParsed = new URL(loc, currentUrl);
            if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
              appSchemeTarget = nextParsed;
              break;
            }
            const nextUrl = nextParsed.toString();
            if (seenUrls.has(nextUrl)) {
              redirectLoopDetected = true;
              break;
            }
            if (hop === maxHops - 1) {
              redirectExhausted = true;
              break;
            }
            await resp.body?.cancel().catch(() => {});
            seenUrls.add(nextUrl);
            visitedUrls.push(nextUrl);
            currentUrl = nextUrl;
            continue;
          } catch {
            invalidRedirect = true;
            break;
          }
        }
        break;
      }
    }

    const finalUrl = currentUrl;

    let finalHost = '';
    try {
      finalHost = new URL(finalUrl).hostname.toLowerCase();
    } catch {
      finalHost = '';
    }
    const isXhsFlow =
      initial.platformHint === 'xiaohongshu' ||
      cookieDomainMatches(finalHost, 'xiaohongshu.com') ||
      cookieDomainMatches(finalHost, 'xhslink.com') ||
      appSchemeTarget?.protocol === 'xhsdiscover:';

    if (isXhsFlow) {
      await lastResp?.body?.cancel().catch(() => {});
      if (redirectLoopDetected || redirectExhausted) {
        return {
          ok: false,
          needsPlatform: false,
          reason: '小红书分享短链跳转异常（重定向过多或循环），请粘贴直播间网页链接',
        };
      }
      if (appSchemeTarget) {
        const dlRoomId = (
          appSchemeTarget.searchParams.get('room_id') ||
          appSchemeTarget.searchParams.get('roomId') ||
          ''
        ).trim();
        if (appSchemeTarget.protocol === 'xhsdiscover:' && isValidXiaohongshuRoomId(dlRoomId)) {
          const canonicalRoomUrl = buildCanonicalUrl('xiaohongshu', dlRoomId);
          const enriched = await enrichXiaohongshuRoomMeta(dlRoomId, canonicalRoomUrl, transport).catch(
            () => null
          );
          const dlNick = (appSchemeTarget.searchParams.get('host_nickname') || '').trim();
          return {
            ok: true,
            platform: 'xiaohongshu',
            roomId: dlRoomId,
            url: canonicalRoomUrl,
            ...(enriched?.hostId ? { hostId: enriched.hostId } : {}),
            suggestedName: initial.suggestedName || enriched?.anchorName || dlNick || undefined,
          };
        }
        return {
          ok: false,
          needsPlatform: false,
          reason: '该小红书短链跳转至客户端专属页面，请复制直播间网页链接后粘贴',
        };
      }
      if (
        invalidRedirect ||
        !finalHost ||
        cookieDomainMatches(finalHost, 'xhslink.com') ||
        !lastResp ||
        lastResp.status < 200 ||
        lastResp.status >= 300
      ) {
        return {
          ok: false,
          needsPlatform: false,
          reason: '该小红书分享短链已失效或无法访问，请重新复制最新直播链接',
        };
      }

      const finalParsed = parseLiveInput(finalUrl);
      if (finalParsed.ok && finalParsed.platform === 'xiaohongshu') {
        if (finalParsed.roomId !== 'home') {
          const enriched = await enrichXiaohongshuRoomMeta(
            finalParsed.roomId,
            finalParsed.url,
            transport
          ).catch(() => null);
          return {
            ...finalParsed,
            ...(enriched?.hostId ? { hostId: enriched.hostId } : {}),
            suggestedName: finalParsed.suggestedName || initial.suggestedName || enriched?.anchorName,
          };
        }
        return {
          ...finalParsed,
          suggestedName: finalParsed.suggestedName || initial.suggestedName,
        };
      }

      if (finalParsed.ok && finalParsed.platform === 'web') {
        return {
          ...finalParsed,
          suggestedName: initial.suggestedName || finalParsed.suggestedName,
        };
      }

      return {
        ok: false,
        needsPlatform: false,
        reason: '未能识别该小红书链接目标，请粘贴直播间链接或自由网页地址',
      };
    }

    for (let i = visitedUrls.length - 1; i >= 0; i--) {
      const candidate = parseLiveInput(visitedUrls[i], initial.platformHint);
      if (candidate.ok && isLivePlatform(candidate.platform) && candidate.roomId !== 'home') {
        if (candidate.platform === 'douyu') {
          const resolved = await resolveDouyuRealRid(candidate.roomId, transport).catch(() => null);
          const finalRid = resolved?.rid || candidate.roomId;
          return {
            ...candidate,
            roomId: finalRid,
            url: buildCanonicalUrl('douyu', finalRid),
            suggestedName: candidate.suggestedName || initial.suggestedName || resolved?.room?.nickname,
          };
        }
        return {
          ...candidate,
          suggestedName: candidate.suggestedName || initial.suggestedName,
        };
      }
    }

    const htmlText = lastResp ? await lastResp.text().catch(() => '') : '';

    if (
      initial.platformHint === 'douyu' ||
      visitedUrls.some((u) => /douyu\.com|douyucdn\.cn/i.test(u))
    ) {
      const ridFromUrl = visitedUrls
        .map((u) => u.match(/[?&](?:rid|roomId|room_id)=(\d+)/)?.[1])
        .find(Boolean);
      const ridFromHtml =
        htmlText.match(/"rid"\s*:\s*(\d+)/)?.[1] ||
        htmlText.match(/room_id["']?\s*[:=]\s*["']?(\d+)/)?.[1] ||
        htmlText.match(/\$ROOM\.room_id\s*=\s*(\d+)/)?.[1];
      const rawRid = ridFromUrl || ridFromHtml;
      if (rawRid) {
        const resolved = await resolveDouyuRealRid(rawRid, transport).catch(() => null);
        const finalRid = resolved?.rid || rawRid;
        return {
          ok: true,
          platform: 'douyu',
          roomId: finalRid,
          url: buildCanonicalUrl('douyu', finalRid),
          suggestedName: initial.suggestedName || resolved?.room?.nickname,
        };
      }
      return {
        ok: false,
        needsPlatform: false,
        reason: '未能从该斗鱼链接解析出房间号，请直接粘贴直播间链接或输入斗鱼房间号',
      };
    }

    if (
      initial.platformHint === 'douyin' ||
      visitedUrls.some((u) => /douyin|iesdouyin|amemv/i.test(u))
    ) {
      let roomId: string | undefined;
      let webRid: string | undefined;
      for (const u of visitedUrls) {
        if (!webRid) {
          webRid =
            u.match(/[?&]web_rid=(\d+)/)?.[1] || u.match(/live\.douyin\.com\/(\d+)/)?.[1];
        }
        if (!roomId) {
          roomId =
            u.match(/\/reflow\/(\d+)/)?.[1] ||
            u.match(/\/share\/live\/(\d+)/)?.[1] ||
            u.match(/[?&]room_id=(\d+)/)?.[1];
        }
      }

      let nickname: string | undefined;

      if (roomId) {
        try {
          const infoResp = await (restricted ? fetchRestricted : fetch)(
            `https://webcast.amemv.com/webcast/room/reflow/info/?type_id=0&live_id=1&room_id=${roomId}&app_id=1128`,
            {
              signal: controller.signal,
              headers: { 'User-Agent': MOBILE_UA },
            }
          );
          const infoJson = (await infoResp.json().catch(() => null)) as {
            data?: { room?: { owner?: { web_rid?: string; nickname?: string } } };
          } | null;
          webRid = infoJson?.data?.room?.owner?.web_rid || webRid;
          nickname = infoJson?.data?.room?.owner?.nickname || undefined;
        } catch {
          // Ignore reflow API lookup failures and fallback below
        }
      }

      if (!webRid && htmlText) {
        const htmlWebRid =
          htmlText.match(/"web_rid"\s*:\s*"(\d+)"/) || htmlText.match(/web_rid=(\d+)/);
        webRid = htmlWebRid?.[1];
      }

      if (webRid) {
        return {
          ok: true,
          platform: 'douyin',
          roomId: webRid,
          url: buildCanonicalUrl('douyin', webRid),
          suggestedName: nickname || initial.suggestedName,
        };
      }

      if (/^https?:\/\//i.test(finalUrl) && !/live\.douyin\.com\/?(\?|$)/i.test(finalUrl)) {
        return {
          ok: true,
          platform: 'web',
          roomId: buildWebRoomId(finalUrl),
          url: finalUrl,
          suggestedName: initial.suggestedName || suggestWebSiteName(finalUrl),
        };
      }

      return {
        ok: false,
        needsPlatform: false,
        reason: '该抖音分享链接已失效或主播已下播未返回房间号，请粘贴 live.douyin.com/房间号',
      };
    }

    const hasCompletedLanding =
      !invalidRedirect &&
      !appSchemeTarget &&
      !redirectLoopDetected &&
      !redirectExhausted &&
      (!lastResp || (lastResp.status >= 200 && lastResp.status < 300));
    if (hasCompletedLanding && /^https?:\/\//i.test(finalUrl)) {
      return {
        ok: true,
        platform: 'web',
        roomId: buildWebRoomId(finalUrl),
        url: finalUrl,
        suggestedName: initial.suggestedName || suggestWebSiteName(finalUrl),
      };
    }

    return {
      ok: false,
      needsPlatform: false,
      reason: `短链接未能解析出有效直播间（落地点：${finalUrl.slice(0, 48)}），请直接粘贴直播间地址或房间号`,
    };
  } catch {
    return {
      ok: false,
      needsPlatform: false,
      reason: '短链接解析超时或网络异常，可直接粘贴直播间链接或选择平台输入房间号',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function resolveShortLiveInputRestricted(
  rawInput: string,
  fallbackPlatform?: ChannelPlatform,
  options: RestrictedHttpOptions = {}
): Promise<ResolvedLiveInput> {
  try {
    const result = await resolveShortLiveInput(rawInput, fallbackPlatform, options);
    return result.ok && normalizeLiveTarget(result.platform, result.roomId)
      ? result
      : projectRestrictedLiveInputFailure(result);
  } catch {
    return projectRestrictedLiveInputFailure({ ok: false });
  }
}
