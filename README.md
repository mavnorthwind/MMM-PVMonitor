# MMM-PVMonitor
Show SolarEdge Inverter data on your Magic Mirror

![Screenshot](Screenshot.JPG)

## Configuration
- siteId: Enter the site ID from the SolarEdge monitoring portal
- ~~apiKey: Enter the apiKey generated in the SolarEdge monitoring portal~~ (Solaredge monitoring API uses OAuth2)
- accessToken: Enter the access token retrieved as described [in the Developer Platform Docs](https://api-docs.solaredge.com/docs/developer-platform/df8kx5j4z9vi0-homeowner-and-self-access-guide#3-run-oauth-against-your-own-account)
- refreshToken: Refresh token to get a new accessToken if the old one expires
- clientId: Client ID set up in the SolarEdge developer portal for your application
- clientSecret: Client Secret set up in the SolarEdge developer portal for your application
- minAgeDay / minAgeEvening: Minimum age (in ms) of the power flow data before it is fetched again, default 15 and 30 minutes. SolarEdge only publishes new data every 15 minutes
- eveningFrom: Time ("HH:MM") from which minAgeEvening applies, default 18:00
- staleAfter: Age (in ms) after which the table is dimmed while an update is in progress, default 30 minutes
- heartbeat: Optional interval (in ms) for updates without anyone present, only between activeFrom and activeUntil (default 06:00 - 21:30). Default 0 (off)
- creditBudget: Credits (API calls) per month the module should stay within, default 1850 (free tier: 2000). If the usage is projected to exceed it, updates are made less often, and they stop when it is used up
- creditResetDay: Day of the month (1-28) your SolarEdge billing period starts, default 1

Power flow updates are triggered by the presence detection (USER_PRESENCE notification) and when the module connects. A power flow update costs 2 credits. The credits used are counted in `credits.json`.

- Production, autarchy and site details are fetched once a day at 00:10

The current tokens are stored in `tokens.json` (access and refresh tokens are renewed automatically). If you put a new refreshToken into config.js, it replaces the stored tokens.

Add these to your MagicMirror's config.js.