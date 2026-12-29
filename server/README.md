# Filda Go race server

This folder is the small server that lets friends race each other in Filda Go
("Race with friends" on the Race screen). It runs on Cloudflare Workers, on the
free plan, with one Durable Object (a "room") per 4-digit race code.

- `src/index.js`: the server code
- `wrangler.jsonc`: Cloudflare settings. `ALLOWED_ORIGINS` lists the web addresses
  allowed to use the server (the game's own site). Add an address there if the game
  moves to a new one.

No accounts or messages are stored. A room only holds who is connected (with the
name and penguin they picked) while they're in it, and it's emptied when everyone has left.
Names are limited to 12 letters or numbers, and a short list of rude words is blocked.

## Visit count

The game tells the server each time it's opened, and the server adds one to that day's
total. Only the date and the total are saved. Open `/stats` on the server's address to
see the numbers. Anyone with that address can see them too.

Cloudflare's logs are switched off in `wrangler.jsonc`, because they would keep players'
names and internet addresses. If you turn them on, update `privacy.html` first.

## Setting it up on Cloudflare

1. Sign in at dash.cloudflare.com (a free account is enough).
2. Go to **Workers & Pages** and select **Create application**.
3. Next to **Import a repository**, select **Get started**, and connect your GitHub
   account if Cloudflare asks.
4. Pick the **filda** repository.
5. In the settings:
   - **Project name:** `filda-race` (it must match the `name` in `wrangler.jsonc`)
   - **Path / Root directory** (under Advanced settings): `server`
   - Leave the deploy command as it is (`npx wrangler deploy`).
6. Select **Deploy**.
7. When it's finished, open the Worker and copy its address. It ends in
   `.workers.dev`, for example `https://filda-race.yourname.workers.dev`.
   Opening it in a browser should show "Filda Go race server is running."
8. Put that address in `index.html` (the line `const RACE_SERVER='';`).

After that, every time this folder changes on GitHub, Cloudflare deploys it again.
