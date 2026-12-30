# Patang King accounts and multiplayer backend

The Node.js service provides player accounts, saved stage progress, a
developer-only player list, private rooms, random matchmaking, and a WebSocket
relay. Account data is stored in SQLite for local development or PostgreSQL
when `DATABASE_URL` is configured. The Multiplayer menu and Login button in
the game use this backend.

Private rooms and quick matches open the same 3D Festival maps and kite-cutting
game used by single-player. Each room participant gets a kite, and account
display names appear above the kites. The server relays game controls and cut
events; it does not authoritatively simulate kite physics.

## Requirements

Node.js 22.5 or later (`node:sqlite` is used by the local SQLite store).

## Run locally

From PowerShell:

```powershell
cd "C:\path\to\Patang_King_Website_and_Games_Starter\multiplayer-server"
npm.cmd install
$env:ALLOWED_ORIGINS = "file://,null"
$env:ADMIN_EMAIL = "your-owner-email@example.com"
$env:ADMIN_PASSWORD = "set-a-private-password-of-at-least-10-characters"
npm.cmd start
```

Set your own owner email and password in the shell; do not put real credentials
in source code or share them in chat. Both `ADMIN_EMAIL` and `ADMIN_PASSWORD`
must be configured to enable the developer account. Its password is stored as
a scrypt hash, never as readable text.

The backend listens on `127.0.0.1:8787` by default:

- Health check: `http://127.0.0.1:8787/health`
- Account API: `http://127.0.0.1:8787/api`
- WebSocket: `ws://127.0.0.1:8787/ws`
- Game client defaults: `window.PATANG_API_URL` and `window.PATANG_MULTIPLAYER_WS_URL` in `index.html`

Without `DATABASE_URL`, SQLite data is written to
`multiplayer-server/data/multiplayer.sqlite` and excluded from source control.
Use `DATABASE_PATH` to choose another persistent SQLite location. When
`DATABASE_URL` is set, the service uses PostgreSQL instead; the Neon deployment
steps are in `../deploy/neon/README.md`.

`file://` and `null` origins are for private local testing only. For a hosted
game, set `ALLOWED_ORIGINS` to the exact HTTPS game origin, set `HOST=0.0.0.0`
if the host requires it, and connect through `wss://` behind TLS. For a hosted
service with ephemeral filesystems, configure a durable PostgreSQL
`DATABASE_URL` instead of local SQLite.

## Player accounts and privacy

- Signup uses display name, email, and password. Email addresses are not
  verified in this first version.
- Passwords are hashed with scrypt; the developer dashboard cannot reveal
  passwords.
- Sessions last 30 days on the server; the browser keeps the session token in
  session storage.
- The developer-only player list shows only display name, email, and last
  active time. Stage progress is saved for the player's account but is not
  shown in that list.
- The developer command center refreshes live counts every five seconds.
  Signed-in game clients report online and playing status every 20 seconds.
  Anonymous guest gameplay is counted separately and uses a random per-tab
  session ID; no guest name or email is collected. Presence expires after one
  minute without a heartbeat or authenticated WebSocket connection.
- The account UI states what data is stored. Sign-up and login attempts are
  rate-limited.

The admin overview marks registered accounts as `ONLINE`, `PLAYING`, or
`IN ROOM`, and lists active anonymous sessions as `GUEST PLAYING`.
`POST /api/presence` accepts `{ "sessionId": "<uuid>", "playing": true|false }`
for authenticated players. `POST /api/presence/guest` accepts the same body
without authentication and only tracks active play for the dashboard.

## Saved stage progress

- `POST /api/progress/open` saves the player's last selected unlocked stage.
- `POST /api/progress/complete` accepts a completed stage score of at least 12
  and unlocks the following stage, up to Stage 52. Each successful completion
  also adds its cut score to the player's points.
- After login, the player can choose **Resume Stage** to reopen their last
  saved stage.

## Daily challenges and seasonal events

- `GET /api/challenges` returns the signed-in player's daily challenge and the
  current or next Uttarayan event.
- Daily challenges rotate by date in India Standard Time. Complete-stage
  results advance the daily challenge; stage credit is counted only once per
  stage for each challenge.
- The Uttarayan event runs from January 10 through January 16 in India Standard
  Time and asks players to complete three different stages while it is active.
- Completing either challenge awards its displayed bonus points once. Progress
  and rewards are stored with the account.

## Friends and rankings

- Sign-up rejects case-insensitive duplicate display names.
- Players can upload or replace a JPG/PNG profile photo from their account;
  photos are stored in the account database, limited to 256 KB and 2048 pixels
  per side, and shown in player search, friend requests, and rankings.
- `POST /api/profile/photo` accepts `{ "mimeType": "image/jpeg|image/png",
  "data": "<base64>" }`; authenticated players can fetch a photo from
  `GET /api/players/<player-id>/avatar`.
- `GET /api/players?search=<name>` searches player display names and returns
  presence plus friend-request status without exposing email addresses.
- `GET /api/friends` lists accepted friends and incoming requests for the
  signed-in player. Email addresses are used only to send a request and are
  never returned in friend lists.
- `POST /api/friends/request` sends a request by player ID or account email.
- `POST /api/friends/respond` accepts or declines an incoming request.
- `POST /api/friends/remove` removes an accepted friend.
- `GET /api/leaderboard?period=day|week|month|year` returns the top 50 players
  and the current player's rank for that UTC period. Rankings sum scores from
  successfully completed stages; replayed completions count again.

Scores are reported by the game client and are not independently validated by
the server, so rankings are not cheat-proof.

## WebSocket protocol

Every connection receives `connected`, then must authenticate with
`{"type":"auth","token":"<session-token>"}` before using rooms.

Private room:

1. Send `{"type":"room:create","stageNumber":2}`; the creator may choose any
   unlocked stage. The client lists all 52 stages and disables stages the
   creator has not unlocked. Add an optional 4-64 character `password` to make
   the room private; without one, the room appears in the open-room list. The
   server returns `room:created` and leaves the room in a waiting lobby;
   creating a room does not launch the game.
2. Share the returned six-character code. Friends send
   `{"type":"room:join","roomCode":"ABC123"}` and all room members receive an
   updated roster; password-protected rooms also require the matching
   `password` and are not shown in the open-room list. Joiners can play the
   host's selected stage even if it is still locked on their own account. The
   room accepts up to 10 players; later joins receive `ROOM_FULL`.

Authenticated clients receive `rooms:list` updates for up to 25 waiting,
password-free rooms. The open-room list is separate from random queue matching;
protected rooms are never advertised.
3. Each player sends `{"type":"room:ready-toggle","ready":true}` when ready.
   The server broadcasts `room:ready-updated` with the current roster and
   readiness states. The host sends `{"type":"room:start"}` after everyone is
   ready; the server then returns `room:ready` to each member and starts the
   selected Festival stage. This also works for a solo room once the host is
   ready. If the host leaves before starting, the next player becomes host.

Random matchmaking:

1. Send `{"type":"queue:join"}`; receive `queue:waiting`.
2. When another authenticated player joins, both receive `match:found`.
3. Send `{"type":"queue:leave"}` to leave the waiting queue.

After joining a room, the game client sends `{"type":"game:legacy:join"}` and
receives the room roster. Festival game actions use
`{"type":"game:legacy:event","event":1,"args":[[0,0,0,0,0,0,0]]}`; the server
relays kite controls and cut events to the room and updates the cut scoreboard.
Quick chat sends `{"type":"room:chat","messageKey":"nice_kite"}`; only the
server-approved preset messages are relayed, and chat is rate-limited.
Send `{"type":"room:leave"}` to leave the match.
Unsuccessful requests return an `error` message with a machine-readable code.
Rooms and matchmaking are held in memory and disappear when the service
restarts.

Run the focused checks with `npm.cmd test`.
