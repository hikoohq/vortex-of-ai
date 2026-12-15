# Privacy

Hikoo runs on your computer. Your identities, workspaces, sessions and settings stay in the Hikoo home directory, `~/.hikoo` by default or the directory in `HIKOO_HOME`. Credentials, such as the vault and the keys of the local service, stay in a private directory outside it. Hikoo has no analytics or tracking SDK.

## Network connections

Hikoo itself connects to the network only in the cases below. As with any request, the server receives your IP address.

| Connection | When | Destination | What is sent | How to change or turn it off |
| --- | --- | --- | --- | --- |
| Install count | Once after you install an item from the market | `POST {platform}/api/market/items/{category}/{item}/install-ping` | The item ID, in the address. No body, account or device details | Settings → 网络与市场 (Network & Market) → 市场 → 安装后发送匿名计数, or `HIKOO_DISABLE_INSTALL_PING=1` |
| Update check | Shortly after startup, and when you check for updates | `{platform}/api/releases/latest` | App, version, release channel, operating system and architecture | `HIKOO_DISABLE_UPDATE_CHECK=1` turns off the check at startup; `HIKOO_UPDATE_CHANNEL=beta` selects the beta channel |
| Update download | When you choose to download an update | The address the update check returned | Ordinary download requests | Only runs when you ask |
| Market catalog | When you browse or refresh the market | `https://github.com/hikoohq/market-of-ai.git` | Ordinary Git requests | `HIKOO_MARKET_REPO` reads the market from a local Git checkout instead |
| Market account | When you sign in to the market, while you stay signed in (to renew the session), and when you publish or submit an evaluation | `{platform}`, and for evaluation material the upload address it returns | Your sign-in session and the material you choose to submit | `HIKOO_MARKET_ORIGIN` |
| Feedback | Only when you send feedback | `https://hikoohq.com/api/feedback` | Your message, any contact you enter, the screenshots you attach and, unless you untick it, diagnostics: app and system versions, locale, installed plugins and recent app events, with paths and secrets redacted | `HIKOO_FEEDBACK_ENDPOINT` |
| Proxy kernel | When you install the kernel for encrypted proxy nodes | Releases of `https://github.com/XTLS/Xray-core` | Ordinary download requests | Not needed for plain HTTP or SOCKS proxies |
| Proxy test | When you test a proxy node | `https://www.gstatic.com/generate_204` | An empty request through that node | Only runs when you ask |

`{platform}` is `https://hikoohq.com` unless `HIKOO_MARKET_ORIGIN` sets another origin.

## Services you connect

Model gateways, external channels such as Telegram or Slack, and AI engines such as Claude Code or Codex send your prompts, messages and files to the providers you configure. Those providers' own terms and privacy policies apply. Channel plugins ship with the app but are installed only when you ask.

## Questions

Open an issue in [hikoohq/hikoo](https://github.com/hikoohq/hikoo/issues), or use Feedback in the app.
