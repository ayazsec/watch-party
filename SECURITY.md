# Security

## Threat model

| Party | Can | Cannot |
| --- | --- | --- |
| Public MQTT broker (or anyone subscribed to the topic) | see client IPs, the random 128-bit topic, timing, message sizes; drop or delay messages | read messages, forge or replay them, derive the room key from the topic |
| The website playing the video | see that a video is controlled; see the player script's DOM effects (e.g. reactions overlay) | read the chat, names or the invite (they live in the extension's side panel) |
| A participant holding the invite | read the chat, send messages, control playback | impersonate the host (host-only messages are signed with the host key pinned in the invite) |
| An outsider without the invite | — | join, read or inject (256-bit secret, AES-256-GCM, per-sender signatures) |

## Design

- **Invite (v4):** random 128-bit room ID + independent random 256-bit secret + host public key + expiry (12 h). Only the room ID is used as the MQTT topic.
- **Key derivation:** HKDF-SHA-256 (salt = room ID) → AES-256-GCM key.
- **Encryption:** fresh 96-bit random IV per message, 128-bit tag, additional data `v4|topic`.
- **Authenticity:** each participant signs with a P-256 key; host-only messages (`where`, `tick`, latency replies) must carry the host signature.
- **Replay:** per-sender sequence numbers with a 64-message window, persisted in `chrome.storage.session` so a service-worker restart does not reopen the window.
- **MQTT parsing:** bounded Remaining Length (≤ 4 bytes), packet and buffer size limits, topic check, schema validation of every decrypted message.
- **Extension surface:** no static content scripts; the player script is injected only after the user clicks the icon (`activeTab` + `scripting`); cross-origin player iframes need an explicit optional host permission. Worker messages are accepted only from the injected document (`tabId` + `frameId` + `documentId`) and from the side panel. CSP limits connections to the three broker WSS endpoints.
- **Navigation sharing:** never automatic. The host shares only an HTTPS origin with a button; the guest navigates only after clicking.

## Audit history

v3 was audited before publication (static review). 13 findings, including 2 critical (low-entropy room code used as key material; chat and invite readable from the page DOM). All were fixed in v4 — see the `security:` commits.

## Reporting

Found a problem? Please open an issue (for something sensitive, describe it without a working exploit and I'll get in touch).
