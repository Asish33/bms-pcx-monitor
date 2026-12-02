# BMS PCX Monitor

Watches the public BookMyShow showtimes page for **Avengers: Doomsday** at **Prasads Multiplex, Hyderabad** and sends a WhatsApp message (via Twilio) when:

- a **new PCX / Infinity Vision show** appears, or
- an existing PCX show **changes from not-bookable / sold out to bookable**.

It runs on GitHub Actions, so your laptop is not needed. State is kept between runs, so unchanged information never triggers a repeat alert.

> Read **Limitations** at the bottom before relying on this for a trip.

---

## Files

| File | Purpose |
|---|---|
| `monitor.js` | Loads the page with Playwright, extracts PCX shows, detects changes (modes: `run`, `test-notify`, `debug`) |
| `notifier.js` | Twilio WhatsApp sender (retry/backoff) + message formatting |
| `state.js` | Persistent state, de-duplication, change detection |
| `config.js` | All settings, read from environment variables |
| `.github/workflows/monitor.yml` | Cloud scheduler + state persistence |
| `.env.example` | Template for local runs |
| `test/state.test.js` | Unit tests for the change-detection logic (`npm test`) |

---

## 1. Find your BookMyShow URL

1. In a normal browser open https://in.bookmyshow.com/, select **Hyderabad**.
2. Open the **Prasads Multiplex** cinema page (search the cinema name).
3. Pick the date you want. The address bar URL ends in `/YYYYMMDD`, for example `.../buytickets/PRHY/20261218`.
4. Copy it. If you want several dates, copy one URL per date (comma-separated later).

Use the **cinema page** (not the movie page) so everything on it belongs to Prasads.

If the movie is not listed yet, use the cinema URL for the planned release date anyway; the monitor logs "no PCX shows" and stays silent until something appears.

## 2. Create the GitHub repository

Use a **public** repository. The monitor runs almost continuously, which would use far more than the 2,000 free minutes/month of a private repo; public repos have free Actions minutes. Your credentials stay in GitHub Secrets and are never in the code.

```bash
cd bms-pcx-monitor
git init -b main
git add .
git commit -m "BMS PCX monitor"
git remote add origin https://github.com/<your-username>/bms-pcx-monitor.git
git push -u origin main
```

(Create the empty repo first at https://github.com/new. Do **not** commit `.env`; it is git-ignored.)

## 3. Twilio WhatsApp Sandbox

1. Create/sign in to a Twilio account: https://console.twilio.com/
2. Go to **Messaging > Try it out > Send a WhatsApp message** (the Sandbox page).
3. Note the **sandbox number** (usually `+1 415 523 8886`) and your **join code** (`join <two-words>`).
4. From **your** WhatsApp, send `join <your-code>` to the sandbox number. You should get a confirmation reply.
5. Copy your **Account SID** and **Auth Token** from the Twilio Console dashboard.

Sandbox rules that affect this bot:

- Your join lasts about **72 hours**. Re-send `join <code>` before it expires (set a phone reminder).
- WhatsApp only allows free-form messages within **24 hours of your last message to the sandbox**. If you have not messaged the sandbox for more than 24 h, Twilio will accept the alert but WhatsApp will not deliver it (error 63016). **Send any message (e.g. "hi") to the sandbox number at least once a day** while you are waiting for tickets.
- For a permanent setup you need your own approved WhatsApp sender and message templates (Twilio docs: "WhatsApp self sign-up"). Not needed for a trip-length watch.

## 4. GitHub Secrets and Variables

Repo > **Settings > Secrets and variables > Actions**.

**Secrets** (tab "Secrets"):

| Name | Value |
|---|---|
| `TWILIO_ACCOUNT_SID` | `ACxxxxxxxx...` |
| `TWILIO_AUTH_TOKEN` | your auth token |
| `TWILIO_WHATSAPP_FROM` | `whatsapp:+14155238886` (sandbox number) |
| `TWILIO_WHATSAPP_TO` | `whatsapp:+91XXXXXXXXXX` (your number; comma-separate to alert friends too, each must join the sandbox) |

**Variables** (tab "Variables"):

| Name | Value |
|---|---|
| `BMS_URLS` | the URL(s) from step 1, comma-separated |

Optional variables: `MOVIE_NAME`, `CINEMA_NAME`, `FORMAT_REGEX`, `FORMAT_MAX_SHARED_PILLS`, `NOTIFY_SEAT_CHANGES`.

Then enable Actions: repo > **Actions** tab > "I understand my workflows, go ahead and enable them" if prompted.

## 5. Test the notification

Actions tab > **BMS PCX Monitor** > **Run workflow** > mode **`test-notify`**.

You should receive "TEST MESSAGE" on WhatsApp within a few seconds. The log prints the Twilio delivery status. If it says `undelivered` / error 63016, message the sandbox number again (see rules above).

Locally: `cp .env.example .env`, fill it in, `npm install`, `npm run test:notify`.

## 6. Check that the parser understands the page (important)

BookMyShow's HTML is not a public API and can change, so run this once:

Actions > **Run workflow** > mode **`debug`**. When it finishes, download the **bms-debug** artifact and look at:

- `page-0.png` / `page-0.txt`: what the browser actually saw (a normal page, or a block/captcha?).
- `result-0.json`: what the parser extracted. `diagnostics.pillCount` > 0 means showtimes were found; `results` lists the PCX shows.

Compare with the real page in your own browser:

- If the real page shows PCX shows but `results` is empty, the PCX label is probably shared by a row of showtimes. Set variable `FORMAT_MAX_SHARED_PILLS` to `20` (and re-run debug) and check the results are still only PCX.
- If the label uses other words, set `FORMAT_REGEX` (for example `PCX|Infinity|P\.C\.X`).
- If `result-0.json` contains an `error` of type `BlockedError`, BookMyShow is refusing automated access; see Limitations.

## 7. Start monitoring and verify it works

The schedule starts automatically after you push (first run within ~5-10 minutes), or run mode **`run`** manually.

Verify:

1. **Actions** tab shows a run of "BMS PCX Monitor" every ~5 minutes, each lasting about 1-2 minutes.
2. Open a run, step **Run**: you should see a `check complete ...` or `no PCX shows listed ... right now` line.
3. A `monitor-state` branch appears in the repo containing `state.json` (known shows and their last status).
4. Your first real alert will arrive when a PCX show is found that is not yet in `state.json`. If PCX shows already exist when you start, you get one alert for them (that is a real detection, not a test). To dry-run the whole alert path without waiting, delete the `monitor-state` branch while a PCX show exists; the next run re-alerts once.

Alerts are only sent when a real change is detected. Nothing is simulated.

## Health alerts

If BookMyShow blocks the monitor (403/429/captcha/"access denied") for 3 checks in a row, or the page repeatedly fails to load, you get **one** clearly labelled "BMS MONITOR HEALTH" WhatsApp (at most every 12 h) so you know the bot is blind. It is not a ticket alert.

## Local run

```bash
npm install
npx playwright install chromium
cp .env.example .env   # fill in
npm start              # one check
LOOP_MINUTES=60 CHECK_INTERVAL_SECONDS=300 npm start   # check every 5 min for an hour
npm test               # unit tests
```

---

## How duplicates are prevented

- Every PCX show has a key `date|time|format`, stored with its last status in `state.json`.
- An alert is sent only for: a key never seen before, or a status change from not-available/sold-out to available.
- The state entry is updated **only after Twilio accepts the message**. If sending fails the change is retried next check; once sent it never repeats.
- State is saved to an orphan `monitor-state` branch after every run (even failed or cancelled ones), and a `concurrency` group guarantees only one monitor runs at a time.
- Seat-availability labels ("Filling fast", "Almost full") are recorded and logged; set `NOTIFY_SEAT_CHANGES=true` to also get WhatsApp alerts for them.

## Limitations and reliability (please read)

1. **Not verified against live BookMyShow.** I could not reach BookMyShow from the build environment. The parser was tested on a mock page only. It looks for showtime pills (clock times), groups them under the movie title, and requires a PCX/Infinity label on the pill. BMS markup differs by page and changes over time, so **run `debug` mode (step 6) before you rely on it**, and tune `FORMAT_REGEX` / `FORMAT_MAX_SHARED_PILLS` if needed.
2. **BookMyShow may block automation.** It uses bot protection. This project deliberately does **not** bypass captchas, queues, login walls or fingerprinting, and uses no private endpoints. GitHub Actions runners use cloud IP ranges, which BookMyShow may refuse. If that happens the monitor reports "blocked" (log + one health WhatsApp) and does nothing else. Automated access may also be restricted by BookMyShow's terms; use this for personal, low-frequency checking only (one page per date, every 5 minutes).
3. **Check frequency is every 5 minutes, best effort.** GitHub's minimum schedule interval is 5 minutes and scheduled runs are not guaranteed on time; they can start several minutes late or occasionally be skipped. Each run does one check. GitHub also disables scheduled workflows after 60 days without repo activity.
4. **Detection ≠ guaranteed booking.** "Available" is inferred from the public page (link present, not marked sold-out/disabled). Seat availability is only the coarse label shown on the page. Tickets can sell out within minutes of opening; open the link immediately.
5. **Sandbox WhatsApp window.** Alerts can silently fail to deliver if you have not messaged the sandbox in the last 24 h or the 72 h join expired (see step 3). `test-notify` shows the delivery status.
6. **A missed alert is possible** if the monitor is blocked, GitHub is delayed, or BMS changes its markup. For a once-only trip, also check BookMyShow manually and consider BMS's own "Notify me" for the movie.
7. If the `monitor-state` branch is deleted or corrupted, existing PCX shows are alerted once more.
