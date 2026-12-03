# Codex

## ChatGPT mode stop

The workbench does not enable a stop click path for ChatGPT mode. The composer shows a hint that this mode must be stopped in the Codex desktop app.

A later consented live check should verify, before any click path is enabled:

- The control that stops generation is distinct from the voice button (do not click a voice-stop control).
- Non-English labels: confirmed catalog strings include English "Stop generation" and Chinese "停止生成". Do not match a bare prefix "停止", which would also hit voice controls such as 停止语音聊天, 停止听写, and 停止朗读. English prefix "Stop" is a last-resort locator only after the exact phrases.
- Fail closed if the control cannot be identified.

Codex-mode threads can still be renamed from the workbench through the official `thread/name/set` channel. ChatGPT conversations cannot. Pin and delete stay on the desktop: there is no safe write API for pins.
