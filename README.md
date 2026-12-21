# Kuronai Telegram Login Bot

This service verifies a one-time login challenge using Telegram, checks required channel membership, and returns the credentials that the JV Studio extension needs.

## Render environment variables

- `BOT_TOKEN`: BotFather token.
- `BOT_USERNAME`: bot username without `@`.
- `JV_LUNA_SILENT_TOKEN`: the exact same value configured as `JV_LUNA_CLIENT_TOKEN` on the JV Render processing server. This value is stored on the bot service and returned only after successful Telegram verification.
- `KURONAI_TG_ID`: the exact fixed `tg_id` value required by your Kuronai upload API. Set this to the value confirmed by your Kuronai backend; do not use an example or guessed value. It is shared for all verified users.
- `REQUIRED_CHANNEL`: channel username (for example `@KuronaiUpdates`) or numeric channel ID.
- `JOIN_CHANNEL_URL`: public or invite URL for the required channel.
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`: Upstash Redis REST credentials.
- `DEFAULT_PLAN`: optional, defaults to `free`.

Add the bot as an administrator of the required channel so Telegram can verify membership.

## Login flow

1. Extension calls `POST /v1/login/start` and opens the returned Telegram deep link.
2. User presses Start. Bot checks channel membership. If needed, it presents Join and Verify Membership buttons.
3. On successful membership verification, bot writes the Telegram profile, fixed Kuronai `tg_id`, and Luna silent token into the short-lived Redis challenge.
4. Extension polls `GET /v1/login/poll/:challenge` and stores the returned values in `chrome.storage.local`.

Challenges are random, one-use, and expire after five minutes. Redis keeps challenge state across Render restarts and multiple instances.

## Important security note

The Luna token is a shared secret delivered to a browser extension after Telegram verification. It can still be extracted from a client device. This implements the requested flow, but it is not equivalent to a per-user server-validated session.


## Render deployment settings

This project directory contains `package.json` and `server.js`. Configure the Render Web Service so its Root Directory points to `kuronai-telegram-render-bot` when that folder exists inside the connected repository. If the contents of this folder are committed directly at the repository root, leave Root Directory blank.

- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`

The HTTP listener now binds to `0.0.0.0:$PORT` before Redis and Telegram initialization. This allows Render to detect the web service while dependencies start. `/health` returns HTTP 503 until both Redis and Telegram are ready, then returns HTTP 200.
