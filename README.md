# TwitchAdBlock

A userscript that blocks Twitch ads while keeping the stream at full quality.

> [!NOTE]
> Changes Twitch made in December 2026 required reworking how the script blocks ads. The new
> version may still show some issues, currently under analysis, and some behaviour that differs
> from before:
>
> - **On 1440p channels, the stream plays at 1080p while an ad break is running.** This is
>   intended: the player returns to full quality on its own when the break ends, about 30 seconds
>   after the ad leaves the screen, once no ad segment is left in the playlist.
> - **Twitch itself buffers around ad transitions**: some stalling is not caused by the script.
> - **Twitch changes its player regularly**, so the script may break again. Updates follow when it
>   does.

Based on `vaft` from [pixeltris/TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions),
since rewritten around the same core idea.

## Install

1. Install a userscript manager: [Tampermonkey](https://www.tampermonkey.net/) or
   [Violentmonkey](https://violentmonkey.github.io/).
2. Open [`vaft.user.js`](https://github.com/scamorza/TwitchAdBlock/raw/master/vaft.user.js) and
   confirm the installation.

Updates are automatic. Mobile (`m.twitch.tv`) is not supported.

Remove any other script from the TwitchAdSolutions family first: only one can run, and which one
wins is a race.

## How it works

**Stitched ads** are inserted into the stream playlist. When ad markers appear, the script fills
the gap with segments from a backup stream of the same channel, kept ready by a separate anonymous
viewer. Both streams are aligned on `EXT-X-TWITCH-LIVE-SEQUENCE`, so the player sees one continuous
timeline. If the backup carries ads as well, a fresh one is opened.

The backup reaches 1080p. On channels that stream 1440p in HEVC, the player is switched to 1080p for
the length of the break and back to its quality afterwards.

**Display ads** (pod above chat, squeezeback, pause ads) are declined through Twitch's own ad
manager before they are requested. The mini player above chat is refused locally.

**VOD ads** are blocked both ways: the VOD is requested in the form without built-in ads, and
any ad request is answered with an empty response, so the video starts right away at full quality.

The script also recovers the player when Twitch pauses or drops it after a break.

## Ad indicator

While an ad is being blocked, an icon is shown over the player. It can be customised from the
browser console on twitch.tv:

```js
vaft2.banner({ ColorBanner: '#9146ff', SizeBanner: 28 })   // apply and save
vaft2.banner()                                              // show current settings
vaft2.banner(null)                                          // restore defaults
```

| Setting | Default | Description |
|---|---|---|
| `ShowBanner` | `true` | Show the icon |
| `BlurBanner` | `false` | Faded, blurred icon |
| `SizeBanner` | `20` | Size in pixels |
| `ColorBanner` | `'white'` | Any CSS color |
| `HaloBanner` | `'rgba(0,0,0,.9)'` | Outline color, `''` for none |

Settings are saved in the browser and survive script updates. Changes made by assigning
`vaft2.config` directly are not saved.

## Configuration

Options are in `Config` at the top of the script; the defaults are the tested setup. Edits there
are overwritten by updates.

- `DeclineClientSideAds`: blocks display ads and VOD ads.
- `BackupPlayerTypes`: player types the backup stream is requested as, in order.
- `HideVisibility`: reports the page as visible, so Twitch does not lower quality in background
  tabs.
- `PinHighestQuality`: starts the player at the highest quality, over Twitch's own Auto setting.
  `vaft2.quality(false)` turns it off and keeps it across updates, `vaft2.quality(null)` restores
  the default; it applies from the next page load.
- `LogLevel`: `info` by default; `vaft2.setLogLevel('debug')` changes it for the session.

`vaft2.help()` lists every console command. `vaft2.status()` prints the current state, useful when
reporting an issue.

## Credits and licence

Thanks to [pixeltris](https://github.com/pixeltris) for `vaft` and TwitchAdSolutions, and to
[CommanderRoot](https://github.com/CommanderRoot), whose downscale script inspired the quality
handling.

MIT licensed, see [`LICENSE`](LICENSE).

## Disclaimer

Twitch does not endorse ad-blocking tools, and using one goes against its Terms of Service. Use at
your own risk, including possible account suspension. Provided "as is", without warranty of any
kind.
