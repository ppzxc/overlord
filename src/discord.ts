import { ChannelError, type TelegramMessage, type TelegramSink } from "./telegram.js";

/** Discord 메시지 본문의 글자 수 한도. */
export const DISCORD_MAX_TEXT = 2000;
/** 빈자리 알림을 쪼갤 때 쓰는 한도. 이스케이프로 늘어나는 글자를 위한 여유를 둔다. */
export const DISCORD_SPLIT_TEXT = 1500;
const SUPPRESS_EMBEDS = 1 << 2;
const SUPPRESS_NOTIFICATIONS = 1 << 12;
const BUTTONS_PER_ROW = 5;
const MAX_ROWS = 5;
const MAX_LABEL = 80;
const TIMEOUT_MS = 15_000;

export interface DiscordPayload {
  content: string;
  flags: number;
  allowed_mentions: { parse: [] };
  components?: { type: 1; components: { type: 2; style: 5; label: string; url: string }[] }[];
}

/** Discord webhook 경계. 테스트에서 기록용으로 바꿔 끼운다. */
export interface DiscordSink {
  send(webhookUrl: string, payload: DiscordPayload): Promise<void>;
}

const unescapeHtml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const escapeMarkdown = (s: string) => s.replace(/[\\*_~`|[\]]/g, "\\$&");

/** 렌더러가 만드는 Telegram HTML(`b`, `code`, `a`만 쓴다)을 Discord Markdown으로 바꾼다. */
function htmlToMarkdown(html: string): string {
  let out = "";
  let href: string | undefined;
  let inCode = false;
  for (const part of html.split(/(<\/?(?:b|code|a)(?: [^>]*)?>)/)) {
    if (part === "<b>" || part === "</b>") out += "**";
    else if (part === "<code>" || part === "</code>") {
      inCode = part === "<code>";
      out += "`";
    } else if (part.startsWith("<a ")) {
      href = unescapeHtml(/href="([^"]*)"/.exec(part)?.[1] ?? "");
      out += "[";
    } else if (part === "</a>") {
      out += `](${(href ?? "").replace(/\)/g, "%29")})`;
      href = undefined;
    } else {
      out += inCode ? unescapeHtml(part) : escapeMarkdown(unescapeHtml(part));
    }
  }
  return out;
}

const CUT_MARK = "\n…(생략)";

/**
 * 한도를 넘으면 줄 경계에서 자른다(굵은 글씨와 링크는 줄을 넘지 않아 마크업이 깨지지 않는다).
 * 한 줄이 한도를 혼자 넘으면 글자 중간에서 자르되 서로게이트 쌍은 깨지 않는다. 자르지 않으면 400으로 통째로 사라진다.
 */
function fitToLimit(markdown: string): string {
  if (markdown.length <= DISCORD_MAX_TEXT) return markdown;
  const room = DISCORD_MAX_TEXT - CUT_MARK.length;
  const lineEnd = markdown.lastIndexOf("\n", room);
  if (lineEnd > 0) return markdown.slice(0, lineEnd) + CUT_MARK;
  let end = room;
  const last = markdown.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--; // 서로게이트 쌍의 앞 절반만 남기지 않는다
  return `${markdown.slice(0, end)}…`;
}

/** 메시지를 Discord webhook 본문으로 바꾼다. 2000자를 넘으면 잘라 400을 피한다. */
export function toDiscordPayload(msg: TelegramMessage): DiscordPayload {
  const content = fitToLimit(htmlToMarkdown(msg.text));
  const buttons = (msg.reply_markup?.inline_keyboard ?? []).flat().map((b) => ({
    type: 2 as const,
    style: 5 as const,
    label: b.text.slice(0, MAX_LABEL),
    url: b.url,
  }));
  const rows = Array.from({ length: Math.min(MAX_ROWS, Math.ceil(buttons.length / BUTTONS_PER_ROW)) }, (_, i) => ({
    type: 1 as const,
    components: buttons.slice(i * BUTTONS_PER_ROW, (i + 1) * BUTTONS_PER_ROW),
  }));
  return {
    content,
    flags: SUPPRESS_EMBEDS | (msg.disable_notification ? SUPPRESS_NOTIFICATIONS : 0),
    allowed_mentions: { parse: [] },
    ...(rows.length > 0 ? { components: rows } : {}),
  };
}

/** `wait=true`로 보내야 저장에 실패했을 때 오류가 돌아와 전송 실패를 알 수 있다. */
export function createDiscordSink(fetchFn: typeof fetch = fetch): DiscordSink {
  return {
    async send(webhookUrl, payload) {
      let res: Response;
      try {
        res = await fetchFn(`${webhookUrl}?wait=true&with_components=true`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        // 원본 오류 메시지에 토큰이 든 주소가 들어갈 수 있어 버린다.
        throw new ChannelError("Discord 네트워크 오류");
      }
      if (!res.ok) {
        const retryAfter = ((await res.json().catch(() => null)) as { retry_after?: number } | null)?.retry_after;
        throw new ChannelError(`Discord 전송 실패: HTTP ${res.status}`, res.status, typeof retryAfter === "number" ? retryAfter : undefined);
      }
    },
  };
}

/** Discord 알림 대상도 Telegram과 같은 재시도 정책(`sendWithRetry`)을 타도록 맞춘다. 첫 인자는 webhook 주소다. */
export function asChannelSink(discord: DiscordSink): TelegramSink {
  return {
    sendMessage: (webhookUrl, msg) => discord.send(webhookUrl, toDiscordPayload(msg)),
    getUpdates: async () => [],
  };
}
