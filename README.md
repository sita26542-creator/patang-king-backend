# Patang King accounts and multiplayer backend

The Node.js service provides player accounts, saved stage progress, a
developer-only player list, private rooms, random matchmaking, and a WebSocket
relay. Account data is stored in SQLite locally, or PostgreSQL when
`DATABASE_URL` is configured. The Multiplayer menu and Login button in the game
use this backend.

Private rooms and quick matches open the same 3D Festival maps and kite-cutting
game used by single-player. Each room participant gets a kite, and account
display names appear above the kites. The server relays game controls and cut
events; it does not authoritatively simulate kite physics.

## Requirements

Node.js 22.5 or later (`node:sqlite` is used for persistence).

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

SQLite data is written to `multiplayer-server/data/multiplayer.sqlite` and
excluded from source control. Use `DATABASE_PATH` to choose another local path.

## Hosted persistence with Neon

The backend selects PostgreSQL when `DATABASE_URL` is set and creates its
schema during startup. On Render, set `DATABASE_URL` to Neon's pooled
connection string in the service's private environment settings. Never commit
the connection string or place it in a client-side file. Deploy this backend
version before setting the variable; otherwise the running service will keep
using SQLite. If `DATABASE_URL` is absent, local development continues to use
SQLite.

`file://` and `null` origins are for private local testing only. For a hosted
game, set `ALLOWED_ORIGINS` to the exact HTTPS game origin, set `HOST=0.0.0.0`
if the host requires it, and connect through `wss://` behind TLS. Use persistent
storage for the SQLite database.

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
  Signed-in game clients report presence every 20 seconds; connected
  multiplayer rooms and room participants are counted separately from
  single-player gameplay. Online presence expires after one minute without a
  heartbeat or authenticated WebSocket connection.
- The account UI states what data is stored. Sign-up and login attempts are
  rate-limited.

## Saved stage progress

- `POST /api/progress/open` saves the player's last selected unlocked stage.
- `POST /api/progress/complete` accepts a completed stage score of at least 12
  and unlocks the following stage, up to Stage 52. Each successful completion
  also adds its cut score to the player's points.
- After login, the player can choose **Resume Stage** to reopen their last
  saved stage.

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
   unlocked stage. The server returns `room:created` and `room:ready` immediately,
   so the room starts with its creator and can accept up to nine more players.
2. The other player sends `{"type":"room:join","roomCode":"ABC123"}`.
3. When a second player joins, both receive `room:ready` with their player
   index, opponent name, and the selected stage number. Further players join
   the active lobby up to its 10-player limit; later join attempts receive
   `ROOM_FULL`. Quick matchmaking uses Stage 1.

Random matchmaking:

1. Send `{"type":"queue:join"}`; receive `queue:waiting`.
2. When another authenticated player joins, both receive `match:found`.
3. Send `{"type":"queue:leave"}` to leave the waiting queue.

After joining a room, the game client sends `{"type":"game:legacy:join"}` and
receives the room roster. Festival game actions use
`{"type":"game:legacy:event","event":1,"args":[[0,0,0,0,0,0,0]]}`; the server
relays kite controls and cut events to the room and updates the cut scoreboard.
Send `{"type":"room:leave"}` to leave the match.
Unsuccessful requests return an `error` message with a machine-readable code.
Rooms and matchmaking are held in memory and disappear when the service
restarts.

Run the focused checks with `npm.cmd test`.
