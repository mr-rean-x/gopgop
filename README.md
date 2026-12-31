# WA OTP Bot v2

Register WhatsApp numbers from Telegram, keep the sessions alive, and set each new profile up on the way in.

## Deploy (Railway)

1. Push this project to a GitHub repo.
2. Railway → New Project → Deploy from GitHub repo.
3. Add a Volume, mount path `/data`. Without it every session and the proxy pool vanish on redeploy.
4. Variables: `BOT_TOKEN` (@BotFather), `OWNER_ID` (your numeric id). Optional: `WA_NAME`, `PROFILE_NAMES`.
5. Deploy, then send `/start` in the DM.

`proxies.txt` ships with your Webshare lines and loads on boot.

## Commands

| Command | Does |
|---|---|
| `/give 8801…` | Full onboarding: name, OTP, profile setup, lands in the inbox |
| `/try 8801…` | OTP only, then pick SMS or voice |
| `/tryx` | Bulk OTP, reply with a list or upload a .txt |
| `/otp 123456` | Submit the code |
| `/avatar` | Reply to a photo to use it on every `/give` account |
| `/names` | Manage the random-name pool |
| `/list`, `/used` | Tracked and consumed numbers |
| `/check`, `/logout` | Status, log out |
| `/proxy` | Pool status, add, test, reset |
| `/stats`, `/settings` | Counters, method order, pacing |

## How the proxy layer behaves

Each number sticks to one proxy for its whole registration so `/code` and `/register` leave from the same IP. Every proxy is TCP-preflighted before use; three failures benches it for five minutes and the number moves to the next healthy exit. `process.env.SOCKS_PROXY` is global, so proxy-switched calls are serialised through a mutex — that is also why `/tryx` runs one number at a time with jitter.

## Raising the delivery rate

No setup reaches 100%, WhatsApp decides. What helps: the iOS device profile with silent-push capture (both default), residential exits instead of datacenter, `WA_FRIDA_HOST` for real Play Integrity / App Attest tokens, and keeping `BULK_DELAY_MS` at 4000+ with jitter on.

## Notes

- Method chain defaults to `sms → voice → wa_old`, advancing automatically on `no_routes`.
- A successful login moves the number to the used list and locks it out of a second run.
- `wa_old` only works while the number still has official WhatsApp installed.
- Connecting a number that is live on a real phone logs that phone out.
