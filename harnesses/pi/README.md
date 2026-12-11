# Hyper Extension for Pi (`@hypervideo/pi-hyper`)

Connect Pi Coding Agent directly into live Hyper video calls with a persistent TUI status badge, `/hyper` command, live tool activity streaming, instant barge-in abort, and native meeting tools (`hyper_post_chat`, open-canvas tools).

## Install

```bash
pi install npm:@hypervideo/pi-hyper
```

Or try it directly from a local checkout:

```bash
pi -e ./harnesses/pi/dist/index.js
```

## Usage

1. In Hyper, open **More → Connect local agent** and copy the pairing code (`hyper_link_v1...`).
2. Inside Pi, run:
   ```
   /hyper join hyper_link_v1.<pairing-code>
   ```
3. Watch the live `● Hyper Call (live)` status bar & widget appear in Pi's TUI. Speak to **Pi** in the call; say **"stop"** anytime to abort the active Pi turn.
4. Leave with `/hyper leave`.
