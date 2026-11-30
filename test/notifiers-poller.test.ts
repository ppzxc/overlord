import { describe, expect, it } from "vitest";
import { ChannelError } from "../src/telegram.js";
import { ENV, fixture, settle, startPoller } from "./harness.js";

const HOOK = "https://discord.com/api/webhooks/123456789/abc-DEF_ghi";
const open = () => ({ status: 200, body: fixture("dka-2026-09-29-1night.htm") });

const yaml = (notifiers: string, notify: string) => `
userAgentSuffix: "\${UA_SUFFIX}"
dailySummary: { enabled: false }
providers:
  goraebul: { pollIntervalSeconds: 150 }
notifiers:
${notifiers}
watches:
  - name: 9월 말 숲속야영장
    provider: goraebul
    zones: [DKA]
    checkIn: { from: 2026-09-29, to: 2026-09-29 }
    nights: 1
    notify: ${notify}
`;
const env = { DISCORD_WEBHOOK_URL: HOOK };
const DISCORD = "  default: { type: discord, webhookUrl: ${DISCORD_WEBHOOK_URL} }";
const TELEGRAM_OFF = "  telegram: { type: telegram, enabled: false, botToken: ${TELEGRAM_BOT_TOKEN}, chatId: ${TELEGRAM_CHAT_ID} }";

describe("Discord 알림 대상", () => {
  it("빈자리를 webhook으로 보내고 Telegram에는 보내지 않는다", async () => {
    const p = startPoller(open, { yaml: yaml(`${DISCORD}\n${TELEGRAM_OFF}`, "[default, telegram]"), env });
    await settle();
    expect(p.sent).toHaveLength(0);
    expect(p.discordSent).toHaveLength(1);
    expect(p.discordSent[0]!.url).toBe(HOOK);
    expect(p.discordSent[0]!.payload.content).toContain("텐트사이트 A02호");
    expect(p.discordSent[0]!.payload.components![0]!.components[0]!.url).toContain("stay.yd.go.kr");
    await p.stop();
  });

  it("시작 알림도 켜진 대상에만 가고 무음 flag가 켜진다", async () => {
    const p = startPoller(() => ({ status: 200, body: fixture("dka-2026-09-30-2nights-soldout.htm") }), {
      yaml: yaml(`${DISCORD}\n${TELEGRAM_OFF}`, "[default, telegram]"),
      env,
      notifyStartup: true,
    });
    await settle();
    expect(p.sent).toHaveLength(0);
    expect(p.discordSent).toHaveLength(1);
    expect(p.discordSent[0]!.payload.content).toContain("overlord 시작");
    expect(p.discordSent[0]!.payload.flags & 4096).toBe(4096);
    await p.stop();
  });

  it("일시 오류는 Telegram처럼 다시 시도해 한 건만 보낸다", async () => {
    let n = 0;
    const p = startPoller(open, {
      yaml: yaml(DISCORD, "[default]"),
      env,
      failDiscord: () => n++ === 0 && new ChannelError("서버", 502),
    });
    await settle();
    await p.clock.advance(2_000);
    await settle();
    expect(p.discordSent).toHaveLength(1);
    await p.stop();
  });

  it("전송 로그와 오류 로그에 webhook 주소가 남지 않는다", async () => {
    const p = startPoller(open, { yaml: yaml(DISCORD, "[default]"), env, failDiscord: () => new ChannelError(`거절 ${HOOK}`, 400) });
    await settle();
    expect(JSON.stringify(p.logs)).not.toContain("abc-DEF_ghi");
    expect(p.logs.some((l) => l.msg === "notify failed")).toBe(true);
    await p.stop();
  });

  it("telegram 알림 대상은 기존처럼 Telegram으로만 간다", async () => {
    const p = startPoller(open, {
      yaml: yaml("  default: { type: telegram, botToken: ${TELEGRAM_BOT_TOKEN}, chatId: ${TELEGRAM_CHAT_ID} }", "[default]"),
    });
    await settle();
    expect(p.sent).toHaveLength(1);
    expect(p.discordSent).toHaveLength(0);
    await p.stop();
  });
});

void ENV;
