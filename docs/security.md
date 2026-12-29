# Security

Chipmunk holds your whole financial life, and the access to your banks. There's no login yet, so the server decides who's allowed in like this.

**Who can use it.** Only two things get an answer:
- **The app's own web page,** in a browser. The server checks the browser's `Sec-Fetch-Site` header (or `Origin` and `Referer` on plain HTTP over your network) to tell its own page from anything else. Other websites you visit can't call it, and a plain curl or script without a key gets 401.
- **A valid API key,** sent as `Authorization: Bearer cm_…`. Scripts, agents and MCP use these. See [docs/api.md](api.md).

Anyone who can open the web page is treated as you. The header check stops other websites, not programs: something on your network can fake those headers. So who can reach the port is what really protects it.

**Host names.** Without a key, the server only answers at an IP address, `localhost`, a name without a dot (`nas`), or a local name (`.local`, `.lan`, `.home.arpa`, `.internal`, `.ts.net`). That stops a website from pointing its own name at your server (DNS rebinding). If you open the app at another name, like `money.example.com`, add it to `ALLOWED_HOSTS` (comma-separated, and a leading dot allows subdomains: `.example.com`). Otherwise the app opens to a page saying the server won't answer at that name. Requests with an API key work at any name.

**Behind a reverse proxy.** Set `TRUSTED_AUTH_HEADER` to a header your proxy adds for people it has signed in (Tailscale Serve: `Tailscale-User-Login`, Cloudflare Access: `Cf-Access-Authenticated-User-Email`). Then requests without a key must also carry it, and a browser that reaches the app some other way gets a page asking it to come through the proxy. The server only checks that the header is there, not what it says or who added it. Anything that can reach the server's port directly can send it too, so keep the port private to the proxy: bind it to `127.0.0.1` (`HOST=127.0.0.1`, or the default `compose.yaml`) or to a private Docker network.

**The proxy must pass the browser's `Host` header on.** Without HTTPS the server tells its own page apart by comparing the page's address with that header. Caddy, Traefik, Tailscale Serve and cloudflared keep it, and nginx needs `proxy_set_header Host $host;`. A proxy that signs people in with HTTP Basic auth is fine: only `Authorization: Bearer` counts as an API key.

**Don't put it on the internet without a proxy that signs people in.** Never forward port 8787 on your router. Good options:
1. **[Tailscale Serve](https://tailscale.com/kb/1312/serve)** (the simplest): only your own devices can reach it, and it gives you HTTPS, which installing the app on a phone needs. Run `tailscale serve --bg 8787` on the server, set `TRUSTED_AUTH_HEADER=Tailscale-User-Login`, and open `https://<machine>.<tailnet>.ts.net`.
2. **Cloudflare Tunnel with Cloudflare Access**, to reach it from anywhere with a login. Add your name to `ALLOWED_HOSTS`.
3. **Caddy or Traefik with forward auth** (Authelia, Authentik) on a server of your own. Add your name to `ALLOWED_HOSTS`.

**API keys.** Give each script or agent its own key with the least access it needs. Only a hash is stored. A key limited to some ledgers can't touch anything app-wide (API keys, changing settings, bank connections, payees across ledgers, the full backup, which ledger the app opens). It only sees and links bank accounts already syncing into its ledgers. Ids are numbered across all ledgers, so such a key can tell from gaps in its ids roughly how much was added to the others, though it can't see any of it.

**API keys and shared accounts.** A [shared account](features.md#shared-accounts) is in more than one ledger, so a key limited to some ledgers needs every ledger an operation can touch, and gets 403 otherwise:
- **Both ledgers** to move a transaction from one to the other.
- **The ledger that holds the payment and every ledger with a share** to split a card payment.
- **The home and every ledger added or made the home** to share an account or change its home.
- **Every ledger that has the account** to take a ledger out of it, and to link or switch the bank account it syncs from.
- **Two or more of the ledgers that have the account** to list its transactions in all ledgers. It gets the transactions of the ledgers it can use only, and each balance after one counts those ledgers only.
- **Every ledger that has the account and the one it goes to** to move an account to another ledger, whatever its type.

Deleting, erasing or archiving a ledger that has the account also needs every ledger that has it. Without them it's refused with a 409 "Answer the questions first", and `GET /ledgers/{ledger}/questions` says why under `blockers`.

A key limited to some of the ledgers sees their own transactions and balances on the account, the account's total across those ledgers only, and the names of the other ledgers that have it. It never sees their transactions, how many they hold or their balances, and an id another ledger holds is answered like one that doesn't exist. A split payment it can see names every share, with its ledger and amount. In a ledger that isn't the home, nobody gets the account's bank link, starting balance or recorded balances. In the home, the bank's balance and the recorded balances are the whole account's, so a key that can use the home can still tell the other ledgers' part from them.

Sync is the exception. A key that can use the home can run **Sync now**, **Fetch all history** and **Check with the bank**, and the sync updates the account's transactions in whichever ledger holds them, the ones the key can't see included. It only writes what the bank says: dates, amounts, pending status, the bank's own payee wording and category, and removals. It also brings back a pending charge the bank dropped and sent again.

**API keys and transfers across ledgers.** A transfer can link a record in one ledger with a record in another. Linking them, and changing, unlinking, deleting or moving either while they're linked, needs a key that can use both ledgers, and gets 403 otherwise, the same answer as for a record that doesn't exist. So does restoring a transfer that was deleted as one thing and whose sides a move has put in two ledgers: nothing is restored without both. So does deleting or erasing either ledger, or deleting the account either record is on. A key limited to one of them still reads its own record as a transfer, with the other record's id (`transferPairId`) but not its ledger, its account or its account's name. Moving a record or its account keeps the link, and needs a key that can use the ledger holding the other record too. A bank removing a record, in a sync or in the review when you switch sync service, ends such a link without that check, and the other ledger's record stays there, counted again, with an entry in its Activity.

**API keys and refund and payback links across ledgers.** A refund or payback can be linked with a record in another ledger, by hand or by a move that leaves it so. Linking them needs a key that can use both ledgers: a record in a ledger the key can't use gets 404, the same answer as for a record that doesn't exist. Changing or unlinking the link, moving either record, deleting or restoring either record, changing the amount, the date or whether the money in is excluded from totals (the bill's ledger counts it), purging either record, and deleting or erasing either ledger or deleting either account, need a key that can use both ledgers (403 otherwise). The bill's own date and notes can be changed with its ledger alone. A key limited to one of them reads its own record's link and amount, with no id, ledger or anything else of the other record.

**API keys, bulk changes and Activity.** `POST /transactions/bulk` is all or nothing: when one record is refused, for a ledger the key can't use or anything else, no record is changed. In its ledger's Activity, a key limited to some ledgers reads each entry's before and after without the other ledger of a transfer, that ledger's account, or the other record of a refund or payback link, whether or not it can use that ledger. The entry's summary still names the other ledger, as a shared account does.

**Backups and `secret.key`.** Your data directory (`data/` from source, the `chipmunk-data` volume in Docker) holds `chipmunk.db`, the one database with every ledger in it. `secret.key` in it encrypts the access to your banks (SimpleFIN, Plaid and Wealthsimple), your Plaid secret, the ChatGPT sign-in and your AI keys. Backups leave `secret.key` out on purpose, so keep a copy of it somewhere safe and private, apart from the backups. Without `secret.key`, the app works but you have to enter those keys and connect your banks again. The safety copies in `backups/` are whole databases, every ledger and the sealed bank sign-ins included, so keep that folder as private as `chipmunk.db`. New installs create the data directory readable only by its owner (0700, files 0600).

To report a vulnerability, see [SECURITY.md](../SECURITY.md).
