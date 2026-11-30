import type { Config } from "./config.js";
import type { PollerDeps } from "./poller.js";
import type { ProviderHealth } from "./health.js";
import { isQuiet } from "./schedule.js";
import { asChannelSink, DISCORD_SPLIT_TEXT, type DiscordSink } from "./discord.js";
import { ChannelError, sendWithRetry, type TelegramMessage, type TelegramSink } from "./telegram.js";
import type { ProviderInfo } from "./types.js";

export const DEFAULT_POLL_INTERVAL_SECONDS = 150;

/** 바퀴 간격(ms). 설정 → 예약처 정보의 기본값 → 150초 순이다. */
export function pollIntervalMs(config: Config, providerId: string, info: ProviderInfo | undefined): number {
  const seconds =
    config.providers[providerId]?.pollIntervalSeconds ?? info?.defaultPollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS;
  return seconds * 1000;
}

type Notifier = Config["notifiers"][string];

/** 렌더러에 넘기는 수신처 값. Telegram은 chat, Discord는 webhook이 곧 수신처라 자리만 채운다. */
export const chatIdOf = (n: Notifier): string => (n.type === "telegram" ? n.chatId : "discord");

/** 알림 대상의 비밀값(Telegram 봇 토큰, Discord webhook 주소). 로그와 오류에서 가린다. */
export const secretOf = (n: Notifier): string => (n.type === "telegram" ? n.botToken : n.webhookUrl);

/** 빈자리 알림 한 건의 글자 수 한도. 렌더러 기본값(Telegram 4096)을 쓰려면 undefined. */
export const maxTextOf = (n: Notifier): number | undefined => (n.type === "discord" ? DISCORD_SPLIT_TEXT : undefined);

const noDiscord: DiscordSink = {
  send: async () => {
    throw new ChannelError("Discord 전송 수단이 연결되지 않았다");
  },
};

export interface DayStats {
  rounds: number;
  /** 실패가 하나라도 있었던 바퀴 수 */
  failures: number;
}

export type Sender = (notifierName: string, label: string, msg: (chatId: string) => TelegramMessage) => Promise<boolean>;

/** 예약처 바퀴들과 일일 요약이 함께 쓰는 것. */
export interface Shared {
  send: Sender;
  /** 알림 대상 모두의 마지막 전송이 성공했는가. 아직 보낸 적 없는 대상은 정상으로 본다(보내 보기 전에는 알 수 없고, 그때까지 ping을 끊으면 조용한 설정이 오경보를 낸다). */
  channelOk(): boolean;
  /** dead-man 서비스에 살아 있다고 알린다. deadManPingUrl이 없으면 아무것도 하지 않는다. */
  pingDeadMan(): Promise<void>;
  /** 예약처별 상태와 날짜(KST)별 바퀴 수·실패한 바퀴 수. 일일 요약이 읽는다. */
  stats: Map<string, ProviderStat>;
  /** 프로세스 가동 시작 시각. 바퀴 수를 세기 시작한 기준이다. */
  startedAt: Date;
}

export interface ProviderStat {
  health: ProviderHealth;
  days: Map<string, DayStats>;
  /** KST 시(YYYY-MM-DDTHH)별 바퀴 수·실패한 바퀴 수. 시간별 요약이 읽는다. */
  hours: Map<string, DayStats>;
  /** 실패 없이 끝난 마지막 바퀴의 시각. 아직 없으면 undefined. */
  lastSuccessAt?: Date | undefined;
}

/** map[key]의 바퀴 수를 하나 올린다. keep(key)가 거짓인 오래된 키는 버린다. */
export function recordRound(map: Map<string, DayStats>, key: string, failed: boolean, keep: (key: string) => boolean): void {
  const stat = map.get(key) ?? { rounds: 0, failures: 0 };
  map.set(key, stat);
  for (const k of map.keys()) if (!keep(k)) map.delete(k);
  stat.rounds++;
  if (failed) stat.failures++;
}

/** 감시 조건이 알림을 보내는 대상 이름들(중복 없이). */
export function notifierNamesOf(config: Config): string[] {
  return [...new Set(config.watches.flatMap((w) => w.notify))];
}

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createShared(deps: PollerDeps, signal: AbortSignal): Shared {
  const { config, clock } = deps;
  const log = deps.log ?? (() => {});
  const results = new Map<string, boolean>();

  /** 알림 한 건을 재시도 정책으로 보낸다. 조용한 시간이면 무음으로 보낸다. 실패해도 던지지 않는다. */
  const send: Sender = async (notifierName, label, msg) => {
    const notifier = config.notifiers[notifierName]!; // 설정을 읽을 때 notify 이름을 이미 검증했다.
    const built = msg(chatIdOf(notifier));
    const sink: TelegramSink = notifier.type === "discord" ? asChannelSink(deps.discordSink ?? noDiscord) : deps.sink;
    const secret = secretOf(notifier);
    const message: TelegramMessage = isQuiet(clock.now(), config.quietHours) ? { ...built, disable_notification: true } : built;
    try {
      await sendWithRetry(
        sink,
        secret,
        message,
        (ms) => clock.sleep(ms, signal),
        () => signal.aborted,
      );
      results.set(notifierName, true);
      log("notify sent", { watch: label, notifier: notifierName });
      return true;
    } catch (err) {
      // 전송 실패는 기록하지 않아 다음 바퀴에 다시 보낸다. 다른 알림 대상은 계속 진행한다.
      if (!signal.aborted) {
        results.set(notifierName, false);
        // sink가 던지는 오류에는 토큰이 없지만, 남의 오류 메시지를 그대로 믿지 않는다.
        const text = errMessage(err).replaceAll(secret, "***");
        log("notify failed", { watch: label, notifier: notifierName, message: text });
      }
      return false;
    }
  };

  // 예약처가 여럿이어도 ping은 가장 짧은 바퀴 간격의 절반에 한 번만 나간다.
  const minIntervalMs = Math.min(
    ...config.watches.map((w) => pollIntervalMs(config, w.provider, deps.adapters[w.provider]?.describe())),
  );
  let lastPingAt = -Infinity;
  const pingDeadMan = async () => {
    const url = config.deadManPingUrl;
    if (!url || signal.aborted) return;
    const nowMs = clock.now().getTime();
    if (nowMs - lastPingAt < minIntervalMs / 2) return;
    lastPingAt = nowMs;
    try {
      // 헤더도 본문도 싣지 않는 GET만 보낸다.
      const res = await deps.transport({ method: "GET", url, headers: {}, timeoutMs: 10_000 });
      if (res.status >= 400) log("dead-man ping failed", { status: res.status });
    } catch (err) {
      // URL에 비밀 토큰이 들어 있는 경우가 많아 오류 메시지의 URL을 가린다.
      log("dead-man ping failed", { message: errMessage(err).replaceAll(url, "***") });
    }
  };

  return { send, channelOk: () => [...results.values()].every(Boolean), pingDeadMan, stats: new Map(), startedAt: clock.now() };
}
