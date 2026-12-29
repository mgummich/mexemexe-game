# Getting Started in 5 Minutes

This tutorial walks you from a fresh clone to playing a local match in your browser, running an optional 2-player online room on `localhost`, and replaying a deterministic AI match from the command line.

## 1. Prerequisites

- **Node.js 26+** and `npm`
- **Rust stable toolchain** (`cargo`, `rustfmt`, `clippy`) — required only for the online room server and full `just check`
- **[`just`](https://github.com/casey/just)** command runner (optional; every recipe wraps standard `npm` / `cargo` commands)

## 2. Install and start local play

```bash
git clone https://github.com/mgummich/mexemexe-game.git
cd mexemexe-game
just setup
just dev
```

Open **`http://localhost:5173`** in your browser:

1. Switch language between Portuguese (`PT`) and English (`EN`) from the top-right toggle (or visit `http://localhost:5173/?lang=en`).
2. Click **Tutorial** to walk through the 13 interactive teach-by-doing lessons, or **Play** (`Jogar`) to configure a 2–4 seat table against AI personalities (*Dona Cida*, *Juninho*, *Bia*, *Seu Zé*).
3. On your turn, drag a card from your hand onto the table (or tap a card, then tap a destination) to enter **Mexe Mode**, rearrange melds freely, and press **FEITO** (`F`) when every meld is valid — or **COMPRAR** (`C`) to draw one card.

> **No backend required for local play.** Everything above runs 100% client-side and works offline once installed as a PWA.

## 3. Try a local online room (optional)

In a second terminal, start the Rust WebSocket room server on port `8787`:

```bash
npm run server
```

 verify the server is healthy:

```bash
curl -fsS http://localhost:8787/health
```

Now open two separate browser windows (for example, one normal tab and one private/incognito window so each has its own `sessionStorage` seat token) at `http://localhost:5173`:

1. In Window 1, choose **Online (Alpha)** → **Create Room**, and copy the 5-character room code (or invite link).
2. In Window 2, choose **Online (Alpha)** → **Join Room**, enter the code, and mark **Ready**.
3. Start the match from Window 1. Every deal and move is validated by `mexe-server`, and neither tab ever receives the other player's hidden hand.

## 4. Record and verify a deterministic replay

Every local deal and AI policy is pure and deterministic per numeric seed — no browser required:

```bash
npm run replay record 42 tmp/demo-replay.json 40 bia,ze
npm run replay run tmp/demo-replay.json
```

You will see a one-line `PASS replay ... hash=...` digest confirming that replaying those 40 actions from seed `42` reproduced the exact final `GameState` hash.

## Next steps

- Run the full fast local CI gate before making changes: `just check`
- Learn the complete card rules and joker edge cases: [Game rules](../reference/game-rules.md)
- Explore the three-layer architecture and TS/Rust parity boundary: [Architecture](../explanation/architecture.md)
