# overlord

캠핑장 빈자리를 감시해서, 새 빈자리가 생기면 Telegram이나 Discord로 알려 주는 폴러.

## 실행

```sh
cp config.example.yaml config.yaml   # 감시 조건을 고친다
cp .env.example .env                 # 쓰는 알림 채널(TELEGRAM_*, DISCORD_WEBHOOK_URL)을 채운다
docker compose up -d --build
```

- `config.yaml`은 컨테이너에 읽기 전용으로 마운트된다. 고친 뒤에는 `docker compose restart`로 다시 읽힌다.
- 시간은 호스트 설정과 무관하게 KST 기준이다.
- 로그는 JSON 줄 단위로 stdout에 남고, 봇 토큰, Discord webhook 주소, dead-man URL은 가려진다.

## 설정

`config.example.yaml`에 예시가 있다. 주요 항목은 다음과 같다.

- `providers.<id>.pollIntervalSeconds`: 바퀴 사이 간격(60초 이상, 생략하면 예약처가 선언한 기본값, 그것도 없으면 150).
- `providers.<id>.openingRush`: 오픈 경쟁 시간 `{ from, to }`(HH:MM). 이 구간에는 조회하지 않고 끝까지 쉰다. 생략하면 예약처 기본값을 쓴다.
- `quietHours`: 알림을 무음으로 보내고 바퀴 간격을 3배로 늘리는 시간대.
- `dailySummary`: 일일 요약 시각. 예약처별 마지막 성공 시각과 프로세스 가동 시작 시각도 적는다.
- `hourlySummary`: 시간별 요약(기본 꺼짐). `everyHours`는 24의 약수이고 KST 정각에 맞춰 보낸다.
- `forestLotteryReminder`: 숲나들e 추첨 접수 기간에 매일 한 번 알림(기본 꺼짐). `enabled: true`로 켜면 국립 주말(매월 4~9일)과 다자녀 우선예약(4~8일)을 기본으로 알린다. `types`로 유형을 고르고 `notify`로 수신처를 고른다. `at`은 KST 09:00 이상 18:00 미만이며 기본 10:00이다. 월·성수기 추첨은 공고마다 달라 `periods`에 이름과 접수 시작·종료일을 직접 입력한다(`config.example.yaml` 참고). 공고 변경과 개별 시설의 접수 시각은 직접 확인해야 한다. 프로세스가 꺼진 동안의 알림은 소급하지 않는다.
- `notifiers`: 알림 대상. `type: telegram`(`botToken`, `chatId`)이나 `type: discord`(`webhookUrl`)이다. `enabled: false`로 끄면 감시 조건의 `notify`에서 빠지며, 켜진 대상이 하나도 없는 감시 조건은 시작을 거부한다. 꺼 둔 대상도 `${VAR}`는 채워져 있어야 한다.
- `deadManPingUrl`: 바퀴가 끝날 때마다 GET을 보낼 URL.
- `watches`: 감시 조건. 시설, 구역, 날짜 범위, 박수, 알림 대상을 정한다.

## 상태 확인과 복구

- `/healthz`(기본 `127.0.0.1:8080`)는 루프가 살아 있으면 200, 다음 바퀴 예정 시각에서 15분 넘게 멈췄으면 503이다.
- 루프가 멈추면 watchdog이 프로세스를 종료하고 Docker가 다시 띄운다.
- 차단이나 구조 변경으로 멈춘 예약처는 Telegram 알림이 오며, 원인을 해결한 뒤 `docker compose restart`로 재개한다.

## 개발

`npm run typecheck`, `npm run lint`, `npm test`.

알림 시험: `node dist/main.js notify test [config.yaml] [알림 대상]`은 켜진 대상(이름을 주면 꺼 둔 대상도)에 소리 나는 시험 메시지를 보낸다(시작 알림은 무음이라 폰이 울리는지는 이것으로 확인한다). Discord는 채널 알림을 "모든 메시지"로 두어야 한다(webhook은 멘션을 하지 않는다).

예약처 카탈로그: `node dist/main.js catalog <예약처> [<시설>] [--live] [--config config.yaml]`
