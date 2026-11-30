import type { Config } from "./config.js";
import { resolveFacility } from "./facility.js";
import { isConnectionFailure } from "./adapter-signals.js";
import { ProviderHealth, worstFailure, type Failure } from "./health.js";
import type { DiscordSink } from "./discord.js";
import { LOOP_TURN, type Liveness } from "./liveness.js";
import { createHttpClient, secretsOf } from "./http.js";
import { chatIdOf, createShared, errMessage, maxTextOf, notifierNamesOf, pollIntervalMs, recordRound, type DayStats, type ProviderStat, type Shared } from "./notify.js";
import { addDays, expandWatch, HOUR_MS, isExpired, isQuiet, kstDate, kstHourKey, msUntilRushEnd, unitKey } from "./schedule.js";
import { filterSeats } from "./seats.js";
import { runDailySummary, runHourlySummary } from "./summary.js";
import { runForestLotteryReminder } from "./forest-lottery-reminder.js";
import { queryOne } from "./query-one.js";
import {
  renderHealth,
  renderOpenings,
  renderSeatMismatch,
  renderStartup,
  renderUnitSkipped,
  renderWatchExpired,
  type OpeningEntry,
  type TelegramSink,
} from "./telegram.js";
import {
  AdapterError,
  type AdapterContext,
  type AvailabilityQuery,
  type AvailableSite,
  type Clock,
  type ProviderAdapter,
  type Transport,
  UnitSkipped,
} from "./types.js";

export interface PollerDeps {
  config: Config;
  adapters: Record<string, ProviderAdapter>;
  transport: Transport;
  clock: Clock;
  sink: TelegramSink;
  /** Discord webhook 전송. Discord 알림 대상이 없으면 안 줘도 된다. */
  discordSink?: DiscordSink;
  version: string;
  /** 0 이상 1 미만. 지터에 쓴다. 기본은 Math.random. */
  random?: () => number;
  /** 환경 변수. 어댑터가 `ProviderInfo.secrets`로 선언한 이름만 어댑터에 넘어간다. */
  env?: Record<string, string | undefined>;
  /** 예약처 루프가 살아 있는지 알리는 곳. 없으면 알리지 않는다. */
  liveness?: Liveness;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  /** true면 시작할 때 무음 기동 알림을 한 번 보낸다. 기본은 보내지 않는다. */
  notifyStartup?: boolean;
}

/** 예약처 사이에 첫 바퀴를 벌리는 간격. */
const STAGGER_MS = 30_000;
/** quietHours 안에서 바퀴 간격에 곱하는 배율. */
const QUIET_INTERVAL_FACTOR = 3;
/** 바퀴 간격의 ±비율. */
const INTERVAL_JITTER = 0.2;

/** ms에 ±ratio 안에서 지터를 준다. random이 0이면 -ratio, 0.5면 그대로. */
const jittered = (ms: number, ratio: number, random: () => number) => ms * (1 + (random() * 2 - 1) * ratio);

type Watch = Config["watches"][number];

/** 예약처마다 바퀴 루프를 하나씩 돌린다. */
export async function runPoller(deps: PollerDeps, signal: AbortSignal): Promise<void> {
  const providers = [...new Set(deps.config.watches.map((w) => w.provider))];
  for (const id of providers) {
    if (!deps.adapters[id]) throw new Error(`알 수 없는 예약처: ${id}`);
  }
  // 예약처가 여럿이면 첫 바퀴 시작 시각을 분산한다. 첫 예약처는 바로 시작한다.
  const random = deps.random ?? Math.random;
  const shared = createShared(deps, signal);
  deps.log?.("poller started", {
    providers,
    watches: deps.config.watches.map((w) => w.name),
    version: deps.version,
    // 꺼진 알림 대상은 감시 조건에서 이미 빠져 있다. 켜져 있는 줄 착각하지 않도록 남긴다.
    disabledNotifiers: Object.entries(deps.config.notifiers).filter(([, n]) => !n.enabled).map(([name]) => name),
  });
  for (const id of providers) deps.liveness?.beat(id, LOOP_TURN);
  await Promise.all([
    deps.notifyStartup ? sendStartup(deps, providers, shared) : Promise.resolve(),
    ...providers.map(async (id, i) => {
      if (i > 0) {
        const wait = i * STAGGER_MS + random() * STAGGER_MS;
        deps.liveness?.beat(id, wait); // 시작 전에 멈추는 것도 잡는다.
        await deps.clock.sleep(wait, signal);
      }
      await runProvider(deps, id, random, signal, shared);
    }),
    runDailySummary(deps, providers, shared, signal),
    runHourlySummary(deps, providers, shared, signal),
    runForestLotteryReminder(deps, shared, signal),
  ]);
}

/** 시작했다는 무음 알림을 알림 대상마다 한 건씩 보낸다. 실패해도 다시 시도하지 않는다. */
async function sendStartup(deps: PollerDeps, providers: string[], shared: Shared): Promise<void> {
  for (const name of notifierNamesOf(deps.config)) {
    await shared.send(name, "startup", (chatId) =>
      renderStartup({ chatId, version: deps.version, providers, watches: deps.config.watches.length, startedAt: shared.startedAt }),
    );
  }
}

async function runProvider(
  deps: PollerDeps,
  providerId: string,
  random: () => number,
  signal: AbortSignal,
  shared: Shared,
): Promise<void> {
  const { config, clock } = deps;
  const log = deps.log ?? (() => {});
  const adapter = deps.adapters[providerId]!;
  const info = adapter.describe();
  const watches = config.watches.filter((w) => w.provider === providerId);
  const intervalMs = pollIntervalMs(config, providerId, info);

  const rush = config.providers[providerId]?.openingRush ?? info.openingRush;

  const secrets = secretsOf(info, deps.env);
  const beatTurn = () => deps.liveness?.beat(providerId, LOOP_TURN);
  const ctx: AdapterContext = {
    clock,
    signal,
    log,
    ...(info.secrets ? { secrets } : {}),
    http: createHttpClient({
      transport: deps.transport,
      version: deps.version,
      userAgentSuffix: config.userAgentSuffix,
      blockedPaths: info.blockedPaths,
      cookieSession: info.cookieSession,
      // 요청 수가 많아 바퀴가 길어도 진행 중이면 멈춘 것이 아니다. 요청 하나가 걸려 있으면 신호가 끊겨 멈춘 것으로 본다.
      pacing: { clock, random, signal, onRequestDone: beatTurn },
    }),
  };
  // "알렸음" 상태(영속하지 않는다): 감시 조건 이름 → 알림 대상 이름 → 조회 단위 키 → 이미 알린 자리 이름.
  const notified = new Map<string, Map<string, Map<string, Set<string>>>>();
  // 만료 알림을 이미 보낸 (감시 조건, 알림 대상)
  const expiredSent = new Set<string>();
  const skippedSent = new Set<string>(); // 조회하지 않는 사유를 알린 (감시 조건, 알림 대상, 시설)
  // 자리 이름 불일치: 감시 조건 이름 → 지금 불일치 상태(없는 이름들, 전부면 stopped), (감시 조건, 알림 대상) → 마지막으로 알린 상태.
  const seatState = new Map<string, { missing: string[]; stopped: boolean }>();
  const seatNoticeSent = new Map<string, string>();
  let firstCycle = true;
  const health = new ProviderHealth();
  const stat: ProviderStat = { health, days: new Map<string, DayStats>(), hours: new Map<string, DayStats>() };
  shared.stats.set(providerId, stat);
  // 예약처 상태 알림에 싣는 현재 폴링 간격. 설정이 덮어쓰지 않았으면 예약처 기본값이다.
  const poll = {
    seconds: intervalMs / 1000,
    source: config.providers[providerId]?.pollIntervalSeconds !== undefined ? ("설정" as const) : ("예약처 기본값" as const),
    ...(info.minPollIntervalSeconds !== undefined ? { minSeconds: info.minPollIntervalSeconds } : {}),
  };
  let probeQuery: AvailabilityQuery | undefined;
  const healthNotifiers = [...new Set(watches.flatMap((w) => w.notify))];

  /** 상태가 바뀌었거나 같은 장애가 24시간 이어졌으면 이 예약처의 알림 대상 모두에게 알린다. 하나라도 보내면 알린 것으로 친다. */
  const announceHealth = async () => {
    const notice = health.pendingNotice(clock.now().getTime());
    if (!notice) return;
    let delivered = false;
    for (const name of healthNotifiers) {
      const ok = await shared.send(name, providerId, (chatId) => renderHealth({ chatId, provider: providerId, ...notice, poll }));
      delivered ||= ok;
    }
    if (delivered) {
      health.markAnnounced(clock.now().getTime());
      log("health notice sent", { provider: providerId, status: notice.status, reminder: notice.reminder });
    }
  };

  /**
   * 연결이 안 되는 예약처에 요청 하나(허용된 달력 주소 GET)를 보내 도달 여부만 본다. 접속이 되면 조회는 재개하지 않고 알림만 보낸다.
   * 간격을 늘린 설정으로 재시작해야 조회를 다시 시작한다(같은 간격으로 되돌아가면 다시 막힐 수 있다).
   */
  const probeReachability = async () => {
    if (!probeQuery) return;
    const at = clock.now().getTime();
    let reachable = false;
    let detail: string;
    try {
      const res = await ctx.http.get(adapter.deepLink(probeQuery));
      reachable = res.status < 400;
      detail = reachable ? `도달 시험: HTTP ${res.status}` : `도달 시험: 접속은 되나 HTTP ${res.status}`;
    } catch (err) {
      detail = `도달 시험 실패: ${errMessage(err)}`;
    }
    if (signal.aborted) return;
    health.recordProbe(reachable, at, detail);
    log(reachable ? "provider reachable again" : "provider still unreachable", { provider: providerId, detail });
  };

  const sleep = (ms: number) => {
    deps.liveness?.beat(providerId, ms);
    return clock.sleep(ms, signal);
  };

  while (!signal.aborted) {
    beatTurn(); // 바퀴 시작. 쉬는 동안은 sleep이 예정 시각을 알린다.
    // 멈춘 예약처는 조회하지 않고, 같은 상태가 이어지면 24시간마다 리마인드만 한다.
    if (health.stopped) {
      await sleep(health.stoppedWaitMs(intervalMs, clock.now().getTime()));
      if (!signal.aborted) await announceHealth();
      continue;
    }
    // 연결이 안 되는 예약처는 조회하지 않고 하루 두 번 도달 여부만 본다. 접속이 확인되면 시험도 멈춘다.
    if (health.unreachable) {
      await sleep(health.unreachableWaitMs());
      if (signal.aborted) continue;
      if (!health.reachableAgain) await probeReachability();
      await announceHealth();
      continue;
    }
    // 오픈 경쟁 시간(시작·재개·다음 바퀴 예정 시각이 구간 안)에는 조회하지 않고 구간 끝까지 쉰다. 예약처 상태는 건드리지 않는다.
    const rushWait = msUntilRushEnd(clock.now(), rush);
    if (rushWait > 0) {
      log("opening rush wait", { provider: providerId, waitMs: rushWait });
      // 살아있음 신호가 구간 내내 끊기지 않도록 폴링 간격마다 끊어 쉬며 보낸다.
      await sleep(Math.min(rushWait, intervalMs));
      if (!signal.aborted && shared.channelOk()) await shared.pingDeadMan();
      continue;
    }
    const now = clock.now();
    const active: Watch[] = [];
    for (const watch of watches) {
      if (!isExpired(watch, info.openingRule, now)) {
        active.push(watch);
        continue;
      }
      for (const name of watch.notify) {
        const key = `${watch.name}|${name}`;
        if (expiredSent.has(key)) continue;
        const ok = await shared.send(name, watch.name, (chatId) =>
          renderWatchExpired({ chatId, watchName: watch.name, checkIn: watch.checkIn }),
        );
        if (ok) expiredSent.add(key);
      }
    }

    // 같은 조회 단위는 감시 조건이 몇 개든 한 번만 조회한다.
    const plans = active.map((watch) => ({ watch, units: expandWatch({ ...watch, facility: resolveFacility(info, watch.facility).code }, info.openingRule, now) }));
    const results = new Map<string, AvailableSite[] | null>(); // null: 이번 바퀴에 조회 실패
    const queries = new Map<string, AvailabilityQuery>();
    for (const { watch, units } of plans) {
      for (const q of units) {
        if (adapter.isQueryable && !adapter.isQueryable(q, now)) continue; // 아직 조회할 수 없는 날짜는 조회 단위에 넣지 않는다.
        const key = unitKey(q);
        const prev = queries.get(key);
        const seats = [...new Set([...(prev?.seats ?? []), ...(watch.seats ?? [])])];
        const unfiltered = prev?.unfiltered === true || !watch.seats;
        queries.set(key, { ...q, ...(seats.length > 0 ? { seats } : {}), ...(unfiltered ? { unfiltered: true as const } : {}) });
      }
    }
    const skipped = new Map<string, UnitSkipped>();
    const failures: Failure[] = [];
    const fail = (key: string, err: unknown) => {
      results.set(key, null);
      if (signal.aborted) return; // 종료 중 끊긴 요청은 오류로 기록하지 않는다.
      const kind = err instanceof AdapterError ? err.kind : "error";
      failures.push({ kind, message: errMessage(err), ...(isConnectionFailure(err) ? { connection: true as const } : {}) });
      log("query failed", { kind, unit: key, message: errMessage(err) });
    };
    // 시설별 오픈 경쟁 시간: 설정의 openingRush가 없으면 어댑터가 시설마다 알려 주는 구간 안의 시설은 이번 바퀴에서 뺀다.
    let restWait = Infinity;
    if (adapter.facilityOpeningRush && !config.providers[providerId]?.openingRush && queries.size > 0 && !signal.aborted) {
      for (const facility of new Set([...queries.values()].map((q) => q.facility))) {
        const keysOf = [...queries].filter(([, q]) => q.facility === facility).map(([key]) => key);
        try {
          const wait = msUntilRushEnd(clock.now(), await adapter.facilityOpeningRush(facility, ctx));
          if (wait <= 0) continue;
          log("opening rush wait", { provider: providerId, facility, waitMs: wait });
          restWait = Math.min(restWait, wait);
          for (const key of keysOf) queries.delete(key);
        } catch (err) {
          for (const key of keysOf) fail(key, err);
        }
      }
      if (queries.size === 0 && restWait < Infinity && !signal.aborted) {
        // 감시 중인 시설이 모두 쉰다. 구간 끝(또는 폴링 간격)까지 쉬되 살아있음 신호는 끊지 않는다.
        await sleep(Math.min(restWait, intervalMs));
        if (!signal.aborted && shared.channelOk()) await shared.pingDeadMan();
        continue;
      }
    }
    probeQuery ??= [...queries.values()][0];
    const toQuery = [...queries].filter(([key]) => !results.has(key));
    if (adapter.queryAvailabilityBatch && toQuery.length > 0 && !signal.aborted) {
      try {
        const batch = await adapter.queryAvailabilityBatch(toQuery.map(([, q]) => q), ctx);
        for (const [key, q] of toQuery) {
          const found = batch.get(q);
          if (found instanceof UnitSkipped) {
            results.set(key, null); // 실패가 아니다: 알림 상태를 건드리지 않고 바퀴 실패에도 넣지 않는다.
            skipped.set(key, found);
          } else if (found instanceof Error) fail(key, found);
          else if (found) results.set(key, found);
          else fail(key, new Error("일괄 조회 결과에 조회 단위가 없다"));
        }
      } catch (err) {
        for (const [key] of toQuery) fail(key, err);
      }
    } else {
      for (const [key, q] of toQuery) {
        if (signal.aborted) break;
        try {
          results.set(key, await queryOne(adapter, q, ctx));
        } catch (err) {
          fail(key, err);
          break; // 바퀴 도중 실패하면 그 바퀴를 중단한다. 이미 성공한 결과는 아래에서 반영한다.
        }
      }
    }

    // 어댑터가 조회하지 않기로 한 단위(예: 호출 수 상한 초과)는 감시 조건·알림 대상·시설마다 한 번 알린다.
    for (const { watch, units } of plans) {
      for (const q of units) {
        const skip = skipped.get(unitKey(q));
        if (!skip) continue;
        for (const name of watch.notify) {
          const key = `${watch.name}|${name}|${q.facility}|${skip.dedupe ?? ""}`;
          if (skippedSent.has(key)) continue;
          const ok = await shared.send(name, watch.name, (chatId) => renderUnitSkipped({ chatId, watchName: watch.name, reason: skip.reason }));
          if (ok) skippedSent.add(key);
        }
      }
    }

    // 자리 이름으로 거는 예약처는 받은 상품 목록과 `seats:`를 견줘 오타와 없는 자리를 1회 알린다.
    if (info.seatMatch === "name" && adapter.seatNames) {
      for (const { watch, units } of plans) {
        const facility = units[0]?.facility;
        if (!watch.seats || !facility) continue;
        const lists = watch.zones.map((zone) => adapter.seatNames!(facility, zone, ctx));
        if (lists.some((l) => l === undefined)) continue; // 상품 목록을 아직 받지 못했다. 판단을 미룬다.
        const present = new Set(lists.flat());
        const missing = watch.seats.filter((s) => !present.has(s));
        const stopped = missing.length === watch.seats.length;
        if (missing.length === 0) {
          seatState.delete(watch.name);
          for (const name of watch.notify) seatNoticeSent.delete(`${watch.name}|${name}`);
          continue;
        }
        seatState.set(watch.name, { missing, stopped });
        const signature = `${stopped ? "stopped" : "partial"}:${missing.join("\u0000")}`;
        for (const name of watch.notify) {
          const key = `${watch.name}|${name}`;
          if (seatNoticeSent.get(key) === signature) continue;
          const ok = await shared.send(name, watch.name, (chatId) => renderSeatMismatch({ chatId, watchName: watch.name, missing, stopped }));
          if (ok) seatNoticeSent.set(key, signature);
        }
      }
    }

    // 알림 대상마다 이번 바퀴의 새 빈자리를 모아 메시지 한 건(넘치면 여러 건)으로 보낸다.
    type Pending = OpeningEntry & { known: Set<string> };
    const pending = new Map<string, Pending[]>();
    for (const { watch, units } of plans) {
      if (seatState.get(watch.name)?.stopped) continue; // 맞는 자리가 없어 멈춘 조건. 알림 상태는 건드리지 않는다.
      const byNotifier = notified.get(watch.name) ?? new Map<string, Map<string, Set<string>>>();
      notified.set(watch.name, byNotifier);
      for (const name of watch.notify) {
        const perUnit = byNotifier.get(name) ?? new Map<string, Set<string>>();
        byNotifier.set(name, perUnit);
        const planned = new Set(units.map(unitKey));
        // 더 이상 조회하지 않는 단위는 잊는다.
        for (const key of perUnit.keys()) if (!planned.has(key)) perUnit.delete(key);
        for (const q of units) {
          const key = unitKey(q);
          const found = results.get(key);
          if (!found) continue; // 조회 실패: 알림 상태를 건드리지 않는다.
          const sites = filterSeats(found, watch.seats, info.seatMatch);
          const current = new Set(sites.map((s) => s.name));
          // 사라진 자리는 잊어서, 다시 생기면 새 빈자리로 알린다.
          const known = new Set([...(perUnit.get(key) ?? [])].filter((n) => current.has(n)));
          perUnit.set(key, known);
          const fresh = sites.filter((s) => !known.has(s.name));
          if (fresh.length === 0) continue;
          const list = pending.get(name) ?? [];
          pending.set(name, list);
          list.push({ watchName: watch.name, query: q, sites: fresh, link: adapter.deepLink(q), known });
        }
      }
    }
    let newOpenings = 0;
    for (const entries of pending.values()) for (const e of entries) newOpenings += e.sites.length;
    for (const [name, entries] of pending) {
      const notifier = config.notifiers[name]!;
      const maxText = maxTextOf(notifier);
      for (const part of renderOpenings({ chatId: chatIdOf(notifier), info, entries, startupSnapshot: firstCycle, ...(maxText ? { maxText } : {}) })) {
        const label = [...new Set(part.items.map((i) => i.entry.watchName))].join(", ");
        if (!(await shared.send(name, label, () => part.message))) break; // 순서를 지키려고 뒤 메시지도 다음 바퀴로 미룬다.
        for (const { entry, sites } of part.items) sites.forEach((s) => entry.known.add(s.name)); // 이 메시지에 실린 자리만 기록한다.
      }
    }
    firstCycle = false;
    if (!signal.aborted) {
      log("cycle done", {
        provider: providerId,
        queries: queries.size,
        failed: failures.length,
        newOpenings,
        health: health.status,
      });
    }
    if (!signal.aborted && queries.size > 0) {
      const at = clock.now();
      // 성공한 조회가 하나도 없고 실패가 모두 연결 단계면 "연결 불가"로 센다.
      const worst = worstFailure(failures);
      const unreachableRound = failures.length > 0 && failures.every((f) => f.connection) && ![...results.values()].some((r) => r !== null);
      health.record(worst && { ...worst, connection: unreachableRound }, at.getTime());
      const failed = failures.length > 0;
      const today = kstDate(at);
      // 요약이 읽는 것은 전날뿐이라 그 전 기록은 버린다.
      recordRound(stat.days, today, failed, (d) => d >= addDays(today, -1));
      if (!failed) stat.lastSuccessAt = at;
      // 시간별 요약이 읽는 것은 지난 24시간 안이라 그보다 오래된 기록은 버린다.
      const oldestHour = kstHourKey(new Date(at.getTime() - 24 * HOUR_MS));
      recordRound(stat.hours, kstHourKey(at), failed, (k) => k >= oldestHour);
      await announceHealth();
    }
    if (health.stopped || health.unreachable) continue;
    // 바퀴가 끝났고 알림 채널이 정상일 때만 살아 있다고 알린다.
    if (!signal.aborted && shared.channelOk()) await shared.pingDeadMan();
    const quiet = isQuiet(clock.now(), config.quietHours) ? QUIET_INTERVAL_FACTOR : 1;
    // 깨어난 시각이 오픈 경쟁 시간 안이면 다음 순회 앞의 구간 확인이 구간 끝까지 미룬다.
    await sleep(jittered(health.nextIntervalMs(intervalMs) * quiet, INTERVAL_JITTER, random));
  }
  try {
    await adapter.close?.(ctx);
  } catch (err) {
    log("adapter close failed", { provider: providerId, message: errMessage(err) });
  }
}
