# Changelog

## 1.2.9
- Reports synchronous Google Flow `error 7` (`ogiZ0b`) rejections as non-ambiguous (`ambiguous: false`) so Gateway can fail over and retry on another healthy worker while the rejected worker enters its 20–45 s backoff.

## 1.2.8
- Rotates idle Google Flow tabs cleanly to a fresh project every `150` completed jobs (`flowProjectRotateEveryJobs`, configurable in Advanced settings) so long-running browser tabs stay light.
- Forwards `machineId` and `machineName` (from managed seed/config) in worker telemetry and claims so Gateway can group workers by Mac.

## 1.2.7
- Automatically opens and self-heals pinned background tabs for enabled or selected audio providers (ElevenLabs and Fish Audio) using the same 45 s backoff and sign-in attention flagging as Google Flow (`autoOpenElevenLabs`, `autoOpenFish`).
- Reports `extensionVersion` in every telemetry heartbeat and job claim so Gateway's fleet audit can detect outdated workers.

## 1.2.6
- Opens Google Flow by itself: on browser start, extension install/update/reload and every 30 s check, a paired worker with no Flow project tab opens one in a pinned background tab (the last project it used, or Flow home where it presses New project), so no manual clicks are needed. If the tab is closed or crashes it is reopened; if Google sign-in is needed the worker is flagged instead of opening more tabs.
- Shows the extension version (and the paired Gateway version) in the side panel header and the toolbar button tooltip.
- Reports whether the Flow tab is on a project or the home page so Gateway can say "no Flow tab" / "no project" instead of "ready".

## 1.2.5
- Humanized random pauses between generations are always on: a zero or too-tight pacing range from Gateway, Relay or the panel is raised to a 3–8 s floor, and the panel default is now 5–15 s (matching Gateway).

## 1.2.4
- Replace the fixed post-job delay with randomized Gateway `control.pacing` (`minSeconds`–`maxSeconds`), falling back to panel `humanDelayMinSec`–`humanDelayMaxSec`.
- Enforce post-job pacing cooldown across ticks with persistent `unifiedCooldownState`, `pacingCooldownUntil` telemetry, and `20–45s` randomized backoff on Google Flow `ogiZ0b` (`error 7`) rejects.

## 1.2.3
- Probe ElevenLabs (`/v1/user/subscription`) and Fish Audio (`/wallet/self/api-credit`) character/credit balances, reset timestamps, and plan tiers, tagging Flow as `daily` and ElevenLabs/Fish Audio as `monthly`.
- Forward `limit: true` and exact `ambiguous` state on quota/429 failures so Gateway immediately marks exhausted accounts and re-queues work to healthy workers.
- Back off credit/subscription probes to once every 12 hours while Gateway marks an account `exhausted` before reset, waking immediately on reset expiry or Gateway **Recheck**.
- Add 1.5–3.5s randomized post-job poll jitter for fairer burst distribution across parallel profiles.

## 1.2.2
- Raise Google Flow image (`BELUGA` / `HARBOR_SEAL`) `maxReferenceImages` from 4 to 16 (live-verified against Flow `generateImage` RPC).
- Preserve uploaded reference MIME file extensions (`.jpg` / `.webp` / `.png`) and assert every reference upload returns a valid `mediaId` before submitting `generateImage` or `submitVideo`.

## 1.2.1
- Add Show / Copy token recovery, a standalone Test connection button, saved-vs-verified connection badge states, and plain-English Gateway pairing hints in Connection Settings.

## 1.2.0
- Add full Google Flow Video controls: Ingredients / Frames mode pills, Aspect Ratio pills (16:9 / 9:16), Resolution pills (360p / 720p), Output count pills (x1-x4), 3-15s Length slider for Omni 1.2 Flash (8s locked for Veo 3.1 Lite), and live attached-reference counter.
- Replace extension icon and header badge with the new obsidian + blue/emerald Story Studio icon.
- Expose `resolutions`, `outputCounts`, `aspectRatios`, and full 3-15s duration range in live worker inventory telemetry.

## 1.1.1
- Clamp panel and grid widths for narrow 320px–360px side-panel viewports with zero horizontal clipping.

## 1.1.0
- Refactored side panel UI/UX: segmented Image / Video / Audio mode switcher, bespoke provider icons (Google Flow, OpenAI, AI Studio, Leonardo, Fish Audio, ElevenLabs), Auto tab detection vs manual provider selection, Settings drawer, and clean collapsible activity tray.

## 1.0.4
- Download generated Flow image URLs in the extension service worker with `credentials: 'omit'` to avoid CORS `Failed to fetch` on wildcard `flow-content.google` responses.

## 1.0.3
- Load persisted `unifiedControlRevision` in `getSettings()` and bump `observedAt` when Gateway updates `control.revision` so `claim` uses the acknowledged revision immediately.

## 1.0.2
- Report `nextEligibleAt` on ready Flow workers so `quoteRequired` claims succeed immediately and chain queued jobs.

## 1.0.1
- Match worker state fields across telemetry.state and account payloads and refresh on Flow tab load.

## 1.0.0
- Initial unified Story Studio Extension (Image + Video + Audio in one extension).
