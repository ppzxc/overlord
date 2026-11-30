import { describe, expect, it } from "vitest";
import { createDiscordSink, toDiscordPayload } from "../src/discord.js";
import { ChannelError, TelegramError, type TelegramMessage } from "../src/telegram.js";

const msg = (over: Partial<TelegramMessage> = {}): TelegramMessage => ({ chatId: "x", text: "hi", parse_mode: "HTML", ...over });

describe("Telegram 메시지를 Discord 본문으로 바꾼다", () => {
  it("굵은 글씨·코드·링크를 Markdown으로 바꾸고 엔티티를 되돌린다", () => {
    const p = toDiscordPayload(msg({ text: '<b>주말 &amp; 평일</b>\n<code>providers.a.pollIntervalSeconds</code> <a href="https://x.kr/a?b=1&amp;c=2">예약 화면</a> 1 &lt; 2' }));
    expect(p.content).toBe("**주말 & 평일**\n`providers.a.pollIntervalSeconds` [예약 화면](https://x.kr/a?b=1&c=2) 1 < 2");
  });

  it("일반 글자에 든 Markdown 기호는 이스케이프한다", () => {
    expect(toDiscordPayload(msg({ text: "<b>A_B*C</b> ~x~ [y]" })).content).toBe("**A\\_B\\*C** \\~x\\~ \\[y\\]");
  });

  it("링크 주소의 닫는 괄호는 퍼센트 인코딩한다", () => {
    expect(toDiscordPayload(msg({ text: '<a href="https://x.kr/a_(1)">t</a>' })).content).toBe("[t](https://x.kr/a_(1%29)");
  });

  it("알림음을 끄지 않으면 SUPPRESS_EMBEDS만, 끄면 SUPPRESS_NOTIFICATIONS도 켠다", () => {
    expect(toDiscordPayload(msg()).flags).toBe(4);
    expect(toDiscordPayload(msg({ disable_notification: true })).flags).toBe(4 | 4096);
  });

  it("멘션은 항상 막는다", () => {
    expect(toDiscordPayload(msg({ text: "<b>@everyone</b>" })).allowed_mentions).toEqual({ parse: [] });
  });

  it("버튼은 link button으로 바꿔 줄마다 5개씩 묶는다", () => {
    const keyboard = Array.from({ length: 8 }, (_, i) => [{ text: `예약 ${i}`, url: `https://x.kr/${i}` }]);
    const p = toDiscordPayload(msg({ reply_markup: { inline_keyboard: keyboard } }));
    expect(p.components).toHaveLength(2);
    expect(p.components![0]).toEqual({
      type: 1,
      components: keyboard.slice(0, 5).map(([b]) => ({ type: 2, style: 5, label: b!.text, url: b!.url })),
    });
    expect(p.components![1]!.components).toHaveLength(3);
  });

  it("버튼 이름은 80자로 자른다", () => {
    const p = toDiscordPayload(msg({ reply_markup: { inline_keyboard: [[{ text: "가".repeat(100), url: "https://x.kr" }]] } }));
    expect(p.components![0]!.components[0]!.label).toHaveLength(80);
  });

  it("버튼이 없으면 components를 싣지 않는다", () => {
    expect(toDiscordPayload(msg())).not.toHaveProperty("components");
  });

  it("2000자를 넘으면 잘라 400을 피한다", () => {
    const content = toDiscordPayload(msg({ text: "가".repeat(5000) })).content;
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content.endsWith("…")).toBe(true);
  });

  it("줄 경계에서 잘라 링크나 굵은 글씨가 중간에 끊기지 않는다", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `<b>줄${i}</b> <a href="https://x.kr/${i}">예약 화면</a>`);
    const content = toDiscordPayload(msg({ text: lines.join("\n") })).content;
    expect(content.length).toBeLessThanOrEqual(2000);
    const kept = content.split("\n").slice(0, -1);
    for (const line of kept) expect(line).toMatch(/^\*\*줄\d+\*\* \[예약 화면\]\(https:\/\/x\.kr\/\d+\)$/);
    expect(content.endsWith("…(생략)")).toBe(true);
  });

  it("한 줄이 한도를 넘어 글자 중간에서 잘라도 서로게이트 쌍을 깨지 않는다", () => {
    const content = toDiscordPayload(msg({ text: "😀".repeat(1500) })).content;
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(() => encodeURIComponent(content)).not.toThrow(); // 외톨이 서로게이트면 던진다
  });
});

describe("Discord webhook 전송", () => {
  const URL = "https://discord.com/api/webhooks/1/secret-token";
  const payload = toDiscordPayload(msg());
  const fakeFetch = (res: { status: number; body?: unknown } | Error) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (res instanceof Error) throw res;
      return new Response(res.body === undefined ? null : JSON.stringify(res.body), { status: res.status });
    }) as typeof fetch;
    return { fn, calls };
  };

  it("wait=true와 with_components=true로 JSON을 POST한다", async () => {
    const f = fakeFetch({ status: 200, body: { id: "1" } });
    await createDiscordSink(f.fn).send(URL, payload);
    const url = new globalThis.URL(f.calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe(URL);
    expect(url.searchParams.get("wait")).toBe("true");
    expect(url.searchParams.get("with_components")).toBe("true");
    expect(f.calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual(payload);
  });

  it("429는 소수 초 retry_after를 담아 던진다", async () => {
    const f = fakeFetch({ status: 429, body: { retry_after: 1.5 } });
    const err = await createDiscordSink(f.fn).send(URL, payload).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelError);
    expect(err).toMatchObject({ status: 429, retryAfterSeconds: 1.5 });
  });

  it("그 밖의 거절은 상태만 담고 주소(토큰)를 오류에 싣지 않는다", async () => {
    const f = fakeFetch({ status: 404 });
    const err = (await createDiscordSink(f.fn).send(URL, payload).catch((e: unknown) => e)) as ChannelError;
    expect(err.status).toBe(404);
    expect(err.message).not.toContain("secret-token");
  });

  it("네트워크 오류는 status 없이 던지고 원본 메시지(주소)를 버린다", async () => {
    const f = fakeFetch(new Error(`fetch failed ${URL}`));
    const err = (await createDiscordSink(f.fn).send(URL, payload).catch((e: unknown) => e)) as ChannelError;
    expect(err).toBeInstanceOf(ChannelError);
    expect(err.status).toBeUndefined();
    expect(err.message).not.toContain("secret-token");
  });

  it("TelegramError도 ChannelError라 같은 재시도 정책을 쓴다", () => {
    expect(new TelegramError("x", 429, 3)).toBeInstanceOf(ChannelError);
  });
});

describe("Discord 길이 한도", () => {
  it("빈자리 알림은 한도에 맞춰 나누고, 변환한 뒤에도 2000자를 넘지 않는다", async () => {
    const { renderOpenings } = await import("../src/telegram.js");
    const { goraebulAdapter } = await import("../src/adapters/goraebul.js");
    const { DISCORD_SPLIT_TEXT } = await import("../src/discord.js");
    const info = goraebulAdapter.describe();
    const entries = Array.from({ length: 30 }, (_, i) => ({
      watchName: `감시_${i}*별`,
      query: { provider: "goraebul", facility: info.facilities[0]!.code, zone: "DKA", checkIn: "2026-10-03", nights: 1 },
      sites: Array.from({ length: 20 }, (_, j) => ({ id: `${i}-${j}`, name: `텐트_사이트_${i}_${j}호` })),
      link: `https://x.kr/${i}`,
    }));
    const parts = renderOpenings({ chatId: "discord", info, entries, maxText: DISCORD_SPLIT_TEXT });
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const payload = toDiscordPayload(part.message);
      expect(payload.content.endsWith("…")).toBe(false); // 잘리지 않았다
      expect(payload.content.length).toBeLessThanOrEqual(2000);
    }
    // 모든 자리가 어느 메시지에든 실렸다.
    const carried = parts.flatMap((p) => p.items.flatMap((i) => i.sites)).length;
    expect(carried).toBe(30 * 20);
  });
});
