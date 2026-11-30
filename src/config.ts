import { LineCounter, isNode, parseDocument } from "yaml";
import { z } from "zod";
import type { ProviderAdapter } from "./types.js";
import { checkAgainstProviders, type Problem } from "./provider-check.js";
import { adapters as knownAdapters } from "./adapters/index.js";
import { WEEKDAY_KEYS } from "./schedule.js";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD 형식이어야 한다");

/** Discord incoming webhook 주소. 토큰이 들어 있어 비밀값으로 다룬다. */
const DISCORD_WEBHOOK = /^https:\/\/(?:discord|discordapp)\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/;

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM 형식이어야 한다");

const configSchema = z.strictObject({
  userAgentSuffix: z.string().default(""),
  quietHours: z
    .strictObject({ from: hhmm, to: hhmm })
    .refine((q) => q.from !== q.to, "from과 to가 같을 수 없다")
    .optional(),
  dailySummary: z
    .strictObject({ enabled: z.boolean().default(true), at: hhmm.default("09:00") })
    .default({ enabled: true, at: "09:00" }),
  hourlySummary: z
    .strictObject({
      enabled: z.boolean().default(false),
      everyHours: z
        .int("정수여야 한다")
        .refine((n) => n >= 1 && 24 % n === 0, "24의 약수여야 한다 (1, 2, 3, 4, 6, 8, 12, 24)")
        .default(1),
    })
    .default({ enabled: false, everyHours: 1 }),
  forestLotteryReminder: z.strictObject({
    enabled: z.boolean().default(false),
    at: hhmm.refine((v) => v >= "09:00" && v < "18:00", "09:00 이상 18:00 미만이어야 한다").default("10:00"),
    types: z.array(z.enum(["weekend", "multiChild"])).default(["weekend", "multiChild"]),
    periods: z.array(z.strictObject({
      name: z.string().min(1),
      from: date,
      to: date,
    }).refine((p) => p.from <= p.to, "from은 to보다 늦을 수 없다")).default([]),
    notify: z.array(z.string()).min(1).default(["default"]),
  }).default({ enabled: false, at: "10:00", types: ["weekend", "multiChild"], periods: [], notify: ["default"] }),
  deadManPingUrl: z.url("URL이어야 한다").optional(),
  healthz: z
    .strictObject({
      bind: z
        .string()
        .regex(/^[^:\s]+:\d{1,5}$/, "host:port 형식이어야 한다 (예: 127.0.0.1:8080)")
        .transform((b) => ({ host: b.slice(0, b.lastIndexOf(":")), port: Number(b.slice(b.lastIndexOf(":") + 1)) }))
        .refine((b) => b.port <= 65535, "포트는 65535 이하여야 한다")
        .default({ host: "127.0.0.1", port: 8080 }),
    })
    .default({ bind: { host: "127.0.0.1", port: 8080 } }),
  providers: z
    .record(
      z.string(),
      z.strictObject({
        pollIntervalSeconds: z.number().int("정수여야 한다").min(60, "60초 이상이어야 한다").optional(),
        openingRush: z
          .strictObject({ from: hhmm, to: hhmm, dayOfMonth: z.number().int("정수여야 한다").min(1, "1 이상이어야 한다").max(31, "31 이하여야 한다").optional() })
          .refine((q) => q.from !== q.to, "from과 to가 같을 수 없다")
          .refine((q) => q.dayOfMonth === undefined || q.from < q.to, "dayOfMonth를 쓰면 from이 to보다 앞서야 한다(자정을 넘는 구간은 쓸 수 없다)")
          .optional(),
      }),
    )
    .default({}),
  notifiers: z.record(
    z.string(),
    z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("telegram"),
        enabled: z.boolean().default(true),
        botToken: z.string().min(1),
        chatId: z.union([z.string().min(1), z.number()]).transform(String),
      }),
      z.strictObject({
        type: z.literal("discord"),
        enabled: z.boolean().default(true),
        webhookUrl: z.string().regex(DISCORD_WEBHOOK, "https://discord.com/api/webhooks/<id>/<token> 형식이어야 한다"),
      }),
    ]),
  ),
  watches: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        provider: z.string(),
        facility: z.string().optional(),
        // 숫자처럼 보이는 구역 코드(북구 `040100` 등)는 따옴표가 없으면 YAML이 숫자로 읽어 앞의 0이 사라진다. 코드를 짐작해 되살리지 않고 따옴표를 안내한다.
        zones: z
          .array(
            z.string({
              error: (issue) =>
                typeof issue.input === "number" ? '숫자로 읽혔다. 구역 코드는 따옴표로 감싸야 한다(예: zones: ["040100"]). 따옴표가 없으면 앞의 0이 사라진다' : undefined,
            }),
          )
          .min(1),
        seats: z
          .array(z.string()) // 형식은 예약처마다 달라 `checkAgainstProviders`가 본다.
          .min(1)
          .optional(),
        weekdays: z.array(z.enum(WEEKDAY_KEYS)).min(1).optional(),
        checkIn: z.strictObject({ from: date, to: date }),
        nights: z.number().int().min(1).default(1),
        notify: z.array(z.string()).default(["default"]),
      }),
    )
    .min(1),
});

export type Config = z.infer<typeof configSchema>;

export function substituteEnv(text: string, env: Record<string, string | undefined>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string, offset: number) => {
    const value = env[name];
    if (!value) {
      const line = text.slice(0, offset).split("\n").length;
      throw new Error(`${line}번째 줄: 환경 변수 ${name}이(가) 비어 있다`);
    }
    return value;
  });
}

/** 설정이 틀렸을 때 던진다. 메시지에 위치와 쓸 수 있는 값이 들어 있다. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`설정이 올바르지 않다:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

function checkNotifiers(config: Config): Problem[] {
  const names = Object.keys(config.notifiers);
  const watchProblems = config.watches.flatMap((w, i) =>
    w.notify.flatMap((n, j) =>
      names.includes(n)
        ? []
        : [{ path: ["watches", i, "notify", j], message: `알림 대상 ${n}이(가) notifiers에 없다. 쓸 수 있는 값: ${names.join(", ")}` }],
    ),
  );
  const reminderProblems = config.forestLotteryReminder.enabled ? config.forestLotteryReminder.notify.flatMap((n, i) =>
    names.includes(n) ? [] : [{ path: ["forestLotteryReminder", "notify", i], message: `알림 대상 ${n}이(가) notifiers에 없다. 쓸 수 있는 값: ${names.join(", ")}` }],
  ) : [];
  return [...watchProblems, ...reminderProblems];
}

/**
 * 꺼진(`enabled: false`) 알림 대상을 감시 조건과 추첨 알림의 notify에서 뺀다. 전송 단계에서 건너뛰면 실패로 셈해져
 * 재시도와 살아있음 신호가 꼬이므로, 설정을 읽을 때 한 번만 거른다. 켜진 대상이 하나도 안 남으면 오류다
 * (알림이 어디로도 안 가는데 살아있음 신호만 정상으로 나가는 것을 막는다).
 */
function dropDisabledNotifiers(config: Config): { config: Config; problems: Problem[] } {
  const off = new Set(Object.entries(config.notifiers).filter(([, n]) => !n.enabled).map(([name]) => name));
  if (off.size === 0) return { config, problems: [] };
  const problems: Problem[] = [];
  const watches = config.watches.map((w, i) => {
    const notify = w.notify.filter((n) => !off.has(n));
    if (notify.length === 0) problems.push({ path: ["watches", i, "notify"], message: `켜진 알림 대상이 없다(꺼진 대상: ${w.notify.join(", ")})` });
    return { ...w, notify };
  });
  const reminder = config.forestLotteryReminder;
  const reminderNotify = reminder.notify.filter((n) => !off.has(n));
  if (reminder.enabled && reminderNotify.length === 0) {
    problems.push({ path: ["forestLotteryReminder", "notify"], message: `켜진 알림 대상이 없다(꺼진 대상: ${reminder.notify.join(", ")})` });
  }
  return { config: { ...config, watches, forestLotteryReminder: { ...reminder, notify: reminderNotify } }, problems };
}

/** 예약처가 선언한 비밀 값(`ProviderInfo.secrets`)이 환경에 있는지 본다. 그 예약처를 가리키는 감시 조건이 있을 때만 확인한다. 값은 셸·변수 확장 없이 그대로 읽으므로 메시지에도 싣지 않는다. */
function checkSecrets(config: Config, env: Record<string, string | undefined>, adapters: Record<string, ProviderAdapter>): Problem[] {
  const problems: Problem[] = [];
  const seen = new Set<string>();
  config.watches.forEach((w, i) => {
    if (seen.has(w.provider)) return;
    const names = adapters[w.provider]?.describe().secrets ?? [];
    const missing = names.filter((n) => !env[n]);
    if (missing.length === 0) return;
    seen.add(w.provider);
    problems.push({ path: ["watches", i, "provider"], message: `${w.provider}는 환경 변수 ${missing.join(", ")}이(가) 필요한데 비어 있다(.env에 둔다)` });
  });
  return problems;
}

const dotted = (path: PropertyKey[]) => path.map(String).join(".") || "(최상위)";

export function loadConfig(
  yamlText: string,
  env: Record<string, string | undefined>,
  adapters: Record<string, ProviderAdapter> = knownAdapters,
): Config {
  const lineCounter = new LineCounter();
  let doc;
  try {
    doc = parseDocument(substituteEnv(yamlText, env), { lineCounter });
  } catch (e) {
    throw new ConfigError([(e as Error).message]);
  }
  if (doc.errors.length > 0) throw new ConfigError(doc.errors.map((e) => e.message));

  /** 위치의 줄 번호. 그 위치가 없으면 가까운 윗단계 위치를 쓴다. */
  const describe = (path: (string | number)[], message: string) => {
    for (let n = path.length; n > 0; n--) {
      const node = doc.getIn(path.slice(0, n), true);
      const offset = isNode(node) ? node.range?.[0] : undefined;
      if (offset !== undefined) return `${lineCounter.linePos(offset).line}번째 줄 ${dotted(path)}: ${message}`;
    }
    return `${dotted(path)}: ${message}`;
  };

  const parsed = configSchema.safeParse(doc.toJS());
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => describe(i.path as (string | number)[], i.message)));
  }
  const problems: Problem[] = [...checkNotifiers(parsed.data), ...checkAgainstProviders(parsed.data, adapters), ...checkSecrets(parsed.data, env, adapters)];
  if (problems.length > 0) throw new ConfigError(problems.map((p) => describe(p.path, p.message)));
  const { config, problems: offProblems } = dropDisabledNotifiers(parsed.data);
  if (offProblems.length > 0) throw new ConfigError(offProblems.map((p) => describe(p.path, p.message)));
  return config;
}
