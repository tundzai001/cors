# Zalo CORS dialogue and bot deployment

The backend answers bounded CORS and atmospheric-observation questions with
local RiveScript rules and province-name matching. It does not use a model or
external AI key. A status reply describes cached source health; it does not
confirm that a receiver is publishing RTCM or has a fixed GNSS solution.

## Deploy the bots

Install the backend requirements and restart the backend after changing bot
settings. `ENABLE_ZALO_BOT` controls the service. Existing `ZALO_BOT_*` and
`ZALO_WEBHOOK_*` values configure Bot CORS Manager. The optional Bot TB CORS
uses `ZALO_TB_BOT_TOKEN`, `ZALO_TB_BOT_MODE`, `ZALO_TB_WEBHOOK_URL`, and
`ZALO_TB_WEBHOOK_SECRET`; an empty TB token keeps the single-bot setup.

Tun uses `/api/zalo/webhook`; TB uses `/api/zalo/webhook/tb` and its own secret.
Give each bot a unique token and webhook secret. A bot uses either polling or a
webhook, not both. For webhooks, configure the public HTTPS URL and secret before
enabling the bot. Deploy backend and frontend together when enabling TB so its
status appears in the administration UI. A ready status confirms initialization,
not successful delivery to a live chat.

Never commit bot tokens or webhook secrets. Keep production secrets in the
backend environment and restrict access to them.

## Production behavior

- CORS-only replies report source availability and regional observations. TEC
  values are observations, not forecasts; missing or delayed data stays marked.
- Replies do not claim access to an individual receiver's RTCM/FIX telemetry.
- Province scope and follow-up context are isolated per chat and sender, expire
  after 20 minutes, and are bounded in memory.
- Public chat registration grants no dashboard, station, or command permissions.
  Existing protected commands continue to require their normal authorization.
- Use [public CORS commands](zalo-public-cors.md) to pause or resume a chat and
  configure per-chat delivery mode.
