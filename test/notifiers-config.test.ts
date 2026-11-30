import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { ENV } from "./harness.js";

const HOOK = "https://discord.com/api/webhooks/123456789/abc-DEF_ghi";
const env = { ...ENV, DISCORD_WEBHOOK_URL: HOOK };

const yaml = (notifiers: string, notify = "[default]", extra = "") => `
dailySummary: { enabled: false }
providers:
  goraebul: { pollIntervalSeconds: 150 }
notifiers:
${notifiers}
watches:
  - name: 주말
    provider: goraebul
    zones: [DKA]
    checkIn: { from: 2026-09-29, to: 2026-09-29 }
    notify: ${notify}
${extra}`;

const TELEGRAM = "  telegram: { type: telegram, botToken: ${TELEGRAM_BOT_TOKEN}, chatId: ${TELEGRAM_CHAT_ID} }";
const TELEGRAM_OFF = "  telegram: { type: telegram, enabled: false, botToken: ${TELEGRAM_BOT_TOKEN}, chatId: ${TELEGRAM_CHAT_ID} }";
const DISCORD = "  default: { type: discord, webhookUrl: ${DISCORD_WEBHOOK_URL} }";

describe("알림 대상 설정", () => {
  it("discord 알림 대상은 webhookUrl을 받고 enabled 기본값은 true다", () => {
    const config = loadConfig(yaml(DISCORD), env);
    expect(config.notifiers.default).toEqual({ type: "discord", webhookUrl: HOOK, enabled: true });
  });

  it("discord가 아닌 webhook 주소는 거절한다", () => {
    expect(() => loadConfig(yaml("  default: { type: discord, webhookUrl: https://example.com/hook }"), env)).toThrow("webhookUrl");
  });

  it("꺼진 알림 대상은 감시 조건의 notify에서 빠진다", () => {
    const config = loadConfig(yaml(`${DISCORD}\n${TELEGRAM_OFF}`, "[default, telegram]"), env);
    expect(config.watches[0]!.notify).toEqual(["default"]);
    expect(config.notifiers.telegram!.enabled).toBe(false);
  });

  it("켜진 알림 대상이 하나도 없는 감시 조건은 설정 오류다", () => {
    expect(() => loadConfig(yaml(TELEGRAM_OFF, "[telegram]"), env)).toThrow("켜진 알림 대상");
  });

  it("꺼진 알림 대상은 추첨 알림의 notify에서도 빠진다", () => {
    const config = loadConfig(
      yaml(`${DISCORD}\n${TELEGRAM_OFF}`, "[default]", "forestLotteryReminder: { enabled: true, notify: [default, telegram] }"),
      env,
    );
    expect(config.forestLotteryReminder.notify).toEqual(["default"]);
  });

  it("telegram 알림 대상은 지금처럼 동작한다", () => {
    const config = loadConfig(yaml(`${TELEGRAM}\n${DISCORD}`, "[telegram, default]"), env);
    expect(config.notifiers.telegram).toMatchObject({ type: "telegram", chatId: "42", enabled: true });
  });
});
