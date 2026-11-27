# Birlikdə İzlə — Watch Party

A Chrome extension for watching a video in sync with a friend on (almost) any website, with an end-to-end encrypted chat. No server of my own: messages travel through public MQTT brokers, encrypted before they leave the browser.

> *Birlikdə İzlə* is Azerbaijani for "watch together". The UI is in Azerbaijani.

<img src="docs/panel.png" alt="Side panel with room controls, chat and reactions" width="320">

## What it does

- **Synced playback** — play, pause and seek on one side are applied on the other. Small drift (> 0.3 s) is corrected by nudging playback speed (0.95×–1.08×) instead of jumping.
- **Buffering wait** — if someone's video stalls for more than 1.5 s, everyone pauses and resumes together.
- **Encrypted room chat** in the Chrome side panel: clickable timestamps (`12:30` → everyone jumps there), reactions, typing indicator, 3-2-1 countdown, "movie night" summary card.
- **Invite** — the host copies a v4 invite token and sends it to a friend; the friend pastes it into the panel.

## Install (developer mode)

1. Download or clone this repository.
2. Open `chrome://extensions`, enable **Developer mode**.
3. **Load unpacked** → select the `extension/` folder (Chrome 116+).
4. Open a page with a video, click the extension icon — the side panel opens and the player on that tab is activated.

## How it works

```
 Browser A                                   Browser B
 ┌──────────────┐   AES-256-GCM ciphertext   ┌──────────────┐
 │ side panel   │──▶ wss:// public MQTT ───▶│ side panel   │
 │ (chat, room) │    (EMQX, HiveMQ,          │              │
 │ worker       │◀── Mosquitto, in parallel)◀│ worker       │
 │ player script│                            │ player script│
 └──────────────┘                            └──────────────┘
```

- **Transport:** a ~100-line MQTT 3.1.1 client over WebSocket (`mqtt-lite.js`, no dependencies), connected to three public brokers at once. Duplicates are dropped by sender + sequence number.
- **Room secret:** a random 128-bit room ID (used only as the MQTT topic) and a separate 256-bit invite secret. The AES-256-GCM key is derived with HKDF-SHA-256; the brokers never see the secret.
- **Integrity & authenticity:** AES-GCM with the protocol version and topic as additional data; P-256 (ECDSA) signatures per participant, the host key pinned in the invite; a replay window per sender.
- **Isolation:** chat, names and the invite live in the extension's side panel (`chrome-extension://` origin). The movie page only gets a small player script that handles video commands, injected after you click the icon (`activeTab` + `scripting`, no `<all_urls>`).

Details and limits: [SECURITY.md](SECURITY.md).

## The journey (v1 → v4)

**v1 — WebRTC peer-to-peer (PeerJS).** The obvious design: two browsers talk directly. In a real test my friend got stuck on "Connecting…". The cause was the network, not the code: most home connections here sit behind **CGNAT**, so a direct connection can't be established. WebRTC's fallback for that is a **TURN** relay server — and the free TURN servers PeerJS relied on no longer worked (zero relay candidates in testing).

**Why not run my own TURN?** It would need a paid server with a public IP, plus a separate signaling server. And behind CGNAT the TURN server relays all traffic anyway. Since only tiny text messages travel here (play/pause/time/chat — the video itself is never sent), WebRTC's strength (direct, high-bandwidth streams) bought nothing. If a relay is unavoidable, use a simple one.

**v2 — MQTT relay.** Both browsers connect *outbound* to public MQTT brokers over WSS, which works through CGNAT. Because the relay is public, every message was encrypted with AES-GCM.

**v3 — usability.** Invite links, smooth drift correction, buffering wait, reactions, countdown, clickable timestamps, fullscreen chat.

**v4 — security hardening.** Before publishing, I had the code audited (static review by an AI agent). It found two critical issues:

1. The 6-character room code was the key material — only ~2³⁰ possibilities, and the topic derived from it was visible to the brokers, so the code could be brute-forced offline in seconds.
2. The chat panel lived inside the movie page's DOM, so the website's own scripts could read the invite and the chat.

v4 fixes these and the medium/low findings: 256-bit invite secrets with HKDF, chat moved to the side panel, host-signed navigation and sync, MQTT parser limits, replay protection, no auto-sharing of page URLs, narrower permissions, a strict CSP. Each fix is a separate `security:` commit in the history.

## Testing

- Automated: `node tests/check-v4.cjs` runs the extension code in two VM contexts against three simulated brokers (invites, expiry, AAD, replay, worker restore, playback ordering, sync features). No dependencies.
- Live: two real Chrome 158 instances over the real public brokers, 5 runs in a row — room creation, joining with a v4 invite, chat both ways without duplicates, no chat/invite in the page DOM, play/pause/seek sync within ~0.3 s. The live run first exposed two playback race conditions (a dropped first `play`, a delayed `pause` undoing a newer `play`), fixed in the `fix(sync)` commits.
- Not yet tested: rooms with 3+ people, a wide range of real streaming sites.

## Known limitations

- Public brokers can see connection IPs, the (random) topic, timing and message sizes — not the content.
- Anyone holding the invite can join and control playback; share it only with the people you invite.
- In native fullscreen the reactions/countdown overlay may not be visible.
- Sites with DRM or unusual custom players may not be detectable.

## How this was built

This project was built with AI assistance (Claude Code; the v4 security fixes with OpenAI Codex). My part: the problem and requirements, real-world testing that found the CGNAT failure, the decision to move to a relay, ordering the security audit and deciding to fix every finding before publishing.

## License

[MIT](LICENSE)
