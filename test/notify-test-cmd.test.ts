import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli.js";
import { runNotifyTest } from "../src/commands.js";
import type { DiscordPayload } from "../src/discord.js";
import { ChannelError, type TelegramMessage } from "../src/telegram.js";
import { ENV } from "./harness.js";

const HOOK = "https://discord.com/api/webhooks/123456789/abc-DEF_ghi";
const CONFIG = `
notifiers:
  default: { type: discord, webhookUrl: \${DISCORD_WEBHOOK_URL} }
  telegram: { type: telegram, enabled: false, botToken: \${TELEGRAM_BOT_TOKEN}, chatId: \${TELEGRAM_CHAT_ID} }
  backup: { type: telegram, botToken: \${TELEGRAM_BOT_TOKEN}, chatId: \${TELEGRAM_CHAT_ID} }
watches:
  - { name: w, provider: goraebul, zones: [DKA], checkIn: { from: 2026-09-29, to: 2026-09-29 }, notify: [default, backup] }
`;

function setup(failDiscord = false) {
  const path = join(mkdtempSync(join(tmpdir(), "notify-")), "config.yaml");
  writeFileSync(path, CONFIG);
  const out: string[] = [];
  const err: string[] = [];
  const discord: DiscordPayload[] = [];
  const telegram: TelegramMessage[] = [];
  const deps = {
    env: { ...ENV, DISCORD_WEBHOOK_URL: HOOK },
    sink: { sendMessage: async (_t: string, m: TelegramMessage) => void telegram.push(m), getUpdates: async () => [] },
    discordSink: {
      send: async (_u: string, p: DiscordPayload) => {
        if (failDiscord) throw new ChannelError("거절", 404);
        discord.push(p);
      },
    },
    out: (t: string) => void out.push(t),
    err: (t: string) => void err.push(t),
  };
  return { path, deps, out, err, discord, telegram };
}

describe("notify test", () => {
  it("인자를 읽는다", () => {
    expect(parseArgs(["notify", "test", "c.yaml", "default"])).toEqual({ kind: "notify", sub: "test", configPath: "c.yaml", name: "default" });
    expect(parseArgs(["notify", "test"])).toEqual({ kind: "notify", sub: "test", configPath: "config.yaml" });
    expect(parseArgs(["notify"])).toMatchObject({ kind: "notify", sub: undefined });
  });

  it("켜진 알림 대상마다 소리 나는 시험 메시지를 보낸다(꺼진 대상은 건너뛴다)", async () => {
    const s = setup();
    expect(await runNotifyTest({ kind: "notify", sub: "test", configPath: s.path }, s.deps)).toBe(0);
    expect(s.discord).toHaveLength(1);
    expect(s.discord[0]!.flags & 4096).toBe(0);
    expect(s.telegram).toHaveLength(1);
    expect(s.telegram[0]!.disable_notification).toBeUndefined();
    expect(s.out.join("")).toContain("default");
    expect(s.out.join("")).not.toContain("telegram:");
  });

  it("이름을 주면 그 대상만 시험한다", async () => {
    const s = setup();
    await runNotifyTest({ kind: "notify", sub: "test", configPath: s.path, name: "backup" }, s.deps);
    expect(s.discord).toHaveLength(0);
    expect(s.telegram).toHaveLength(1);
  });

  it("이름을 직접 주면 꺼 둔 대상도 시험한다(켜기 전에 확인하려는 것이다)", async () => {
    const s = setup();
    expect(await runNotifyTest({ kind: "notify", sub: "test", configPath: s.path, name: "telegram" }, s.deps)).toBe(0);
    expect(s.telegram).toHaveLength(1);
  });

  it("없는 이름은 오류다", async () => {
    const s = setup();
    expect(await runNotifyTest({ kind: "notify", sub: "test", configPath: s.path, name: "nope" }, s.deps)).toBe(1);
    expect(s.err.join("")).toContain("nope");
  });

  it("전송이 실패하면 상태를 알리고 1을 돌려준다(주소는 싣지 않는다)", async () => {
    const s = setup(true);
    expect(await runNotifyTest({ kind: "notify", sub: "test", configPath: s.path }, s.deps)).toBe(1);
    const text = s.out.join("") + s.err.join("");
    expect(text).toContain("404");
    expect(text).not.toContain("abc-DEF_ghi");
  });
});
