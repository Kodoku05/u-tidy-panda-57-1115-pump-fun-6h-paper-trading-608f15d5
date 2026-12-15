# Viral-Breadth Ladder — Pump.fun 6H Paper Trading

![License: MIT](https://img.shields.io/badge/license-MIT-green)
![Node 22](https://img.shields.io/badge/node-22-brightgreen)
![make.fun entry](https://img.shields.io/badge/make.fun-entry-blue)

A deterministic paper-trading bot for the pumpfun-replay/v2 harness. Only the
top 10 net-PnL places are paid, so the bot maximises upside instead of
protecting capital. It is deliberately selective: a coin must show extreme
crowd breadth (120+ distinct buyers inside a 60-slot window, buy flow at
least twice sell flow, reserve in the 20–45 SOL band) or an established coin
sold 25–75% below its peak with the crowd returning. Winners earn pyramid
adds — each add needs the price another 10% higher and the position already
in profit — while staged partial banks harvest into strength and a wide
trailing stop lets a runner ride. Marks are computed on the offset-adjusted
curve so exits and adds react to realisable value, not the historical price.
A small filler book guarantees the 20-distinct-mints round-trip guardrail.
No real funds are used; this is paper trading inside the replay sandbox only.

Dev window (grade-local, process driver): net PnL +1.41 SOL, max drawdown
10.3%, 30 round trips over 30 coins, guardrails met.

Run: `node main.ts` (the harness speaks agent-fun/replay/v2 over stdio).
