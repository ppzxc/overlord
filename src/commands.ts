import { readFileSync } from "node:fs";
import { renderCatalog, renderFacilities } from "./catalog.js";
import { renderLiveDiff } from "./catalog-live.js";
import { renderForestLive, renderForestZones } from "./catalog-foresttrip.js";
import { defaultFacility, resolveFacility } from "./facility.js";
import type { Command } from "./cli.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { toDiscordPayload, type DiscordSink } from "./discord.js";
import { ChannelError, TelegramError, chatsFromUpdates, type TelegramSink } from "./telegram.js";
import { msUntilRushEnd } from "./schedule.js";
import type { ProviderAdapter, Transport } from "./types.js";

export interface CatalogDeps {
  adapters: Record<string, ProviderAdapter>;
  transport: Transport;
  version: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  out: (text: string) => void;
  err: (text: string) => void;
  /** 있으면 설정의 openingRush가 예약처 기본값을 덮어쓴다. */
  config?: Config;
  /** 환경 변수. 어댑터가 `ProviderInfo.secrets`로 선언한 이름만 `--live`에 쓴다. */
  env?: Record<string, string | undefined>;
}

/** catalog 명령을 실행하고 종료 코드를 돌려준다. */
export async function runCatalog(command: Extract<Command, { kind: "catalog" }>, deps: CatalogDeps): Promise<number> {
  const adapter = deps.adapters[command.provider ?? ""];
  if (!adapter) {
    deps.err(`사용법: catalog <예약처> [<시설>] [--live]. 쓸 수 있는 예약처: ${Object.keys(deps.adapters).join(", ")}\n`);
    return 1;
  }
  const facilities = adapter.describe().facilities;
  const codes = facilities.map((f) => f.code).join(", ");
  if (command.facility !== undefined && !facilities.some((f) => f.code === command.facility)) {
    deps.err(`없는 시설: ${command.facility}. 쓸 수 있는 값: ${codes}\n`);
    return 1;
  }
  // 시설을 안 골랐을 때 시설이 하나면 그 시설이다. 둘 이상이면 목록만 보이고, --live는 요청 없이 거부한다.
  const facility = command.facility ?? defaultFacility(adapter.describe())?.code;
  if (facility === undefined) {
    if (command.live) {
      deps.err(`시설을 골라야 한다. 쓸 수 있는 값: ${codes}\n`);
      return 1;
    }
    deps.out(renderFacilities(adapter));
    return 0;
  }
  const forest = adapter.describe().id === "foresttrip";
  deps.out(forest ? renderForestZones(resolveFacility(adapter.describe(), facility)) : renderCatalog(adapter, facility));
  if (!command.live) return 0;
  const rush = deps.config?.providers[adapter.describe().id]?.openingRush ?? adapter.describe().openingRush;
  if (rush && msUntilRushEnd(deps.now(), rush) > 0) {
    deps.err(`오픈 경쟁 시간(${rush.from}~${rush.to} KST)에는 --live를 실행하지 않는다. 그 뒤에 다시 실행하라\n`);
    return 1;
  }
  deps.out("\n실제 예약처와 비교:\n");
  const live = {
    transport: deps.transport,
    version: deps.version,
    now: deps.now(),
    clock: { now: deps.now, sleep: (ms: number) => deps.sleep(ms) },
    random: deps.random,
    facility,
    ...(deps.env ? { env: deps.env } : {}),
  };
  const result = forest ? await renderForestLive(adapter, live, { zones: command.zones, seats: command.seats }) : await renderLiveDiff(adapter, live);
  deps.out(result.text);
  return result.failed ? 1 : 0;
}

/** 설정 파일을 읽어 검증한다. 실패하면 사용자에게 보여 줄 메시지를 담아 던진다. */
export function readConfig(path: string, env: Record<string, string | undefined>): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigError([`설정 파일을 찾을 수 없다: ${path}`]);
    throw e;
  }
  return loadConfig(text, env);
}

export interface TelegramDeps {
  sink: TelegramSink;
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** telegram 하위 명령을 실행하고 종료 코드를 돌려준다. 봇 토큰은 환경 변수 TELEGRAM_BOT_TOKEN에서 읽는다. */
export async function runTelegram(command: Extract<Command, { kind: "telegram" }>, deps: TelegramDeps): Promise<number> {
  if (command.sub === undefined) {
    deps.err("사용법: telegram chats\n");
    return 1;
  }
  const token = deps.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    deps.err("환경 변수 TELEGRAM_BOT_TOKEN이 비어 있다.\n");
    return 1;
  }
  let updates: unknown[];
  try {
    updates = await deps.sink.getUpdates(token);
  } catch (e) {
    // 토큰이 들어 있을 수 있는 원문 대신 상태만 알린다.
    const status = e instanceof TelegramError ? ` (HTTP ${e.status ?? "네트워크 오류"})` : "";
    deps.err(`업데이트를 가져오지 못했다${status}. 토큰을 확인한다.\n`);
    return 1;
  }
  const chats = chatsFromUpdates(updates);
  if (chats.length === 0) {
    deps.out("최근 받은 업데이트가 없다. 봇에게 메시지를 보내거나 그룹에 봇을 초대한 뒤 다시 실행한다.\n");
    return 0;
  }
  deps.out(["chatId\t종류\t이름", ...chats.map((c) => `${c.id}\t${c.type}\t${c.name}`)].join("\n") + "\n");
  return 0;
}

export interface NotifyTestDeps {
  env: Record<string, string | undefined>;
  sink: TelegramSink;
  discordSink: DiscordSink;
  out: (text: string) => void;
  err: (text: string) => void;
}

/**
 * notify test: 켜진 알림 대상(이름을 주면 꺼진 것이어도 그 하나)마다 소리 나는 시험 메시지를 보낸다.
 * 시작 알림은 무음이라 폰이 울리는지는 이 명령으로만 확인한다.
 */
export async function runNotifyTest(command: Extract<Command, { kind: "notify" }>, deps: NotifyTestDeps): Promise<number> {
  if (command.sub !== "test") {
    deps.err("사용법: notify test [설정 파일] [알림 대상 이름]\n");
    return 1;
  }
  const config = readConfig(command.configPath, deps.env);
  // 이름을 직접 주면 꺼 둔 대상도 시험한다(켜기 전에 확인하려는 경우).
  const all = Object.entries(config.notifiers);
  const targets = command.name ? all.filter(([name]) => name === command.name) : all.filter(([, n]) => n.enabled);
  if (targets.length === 0) {
    deps.err(`${command.name ? `알림 대상 ${command.name}이(가) 없다. ` : ""}쓸 수 있는 값: ${all.map(([n]) => n).join(", ") || "(없음)"}\n`);
    return 1;
  }
  const text = "🔔 overlord 알림 시험\n이 메시지가 소리와 함께 왔다면 알림이 정상이다.";
  let failed = false;
  for (const [name, n] of targets) {
    try {
      if (n.type === "discord") await deps.discordSink.send(n.webhookUrl, toDiscordPayload({ chatId: "discord", text, parse_mode: "HTML" }));
      else await deps.sink.sendMessage(n.botToken, { chatId: n.chatId, text, parse_mode: "HTML" });
      deps.out(`${name}: 보냈다\n`);
    } catch (e) {
      failed = true;
      const status = e instanceof ChannelError ? ` (HTTP ${e.status ?? "네트워크 오류"})` : "";
      // 오류 원문에 토큰이 들어 있을 수 있어 싣지 않는다.
      deps.out(`${name}: 실패${status}\n`);
    }
  }
  return failed ? 1 : 0;
}
