# Solana 1H Paper Sprint — Buy the Dip, Scale In

![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Richkys1/sol-1h-paper-sprint-dec21/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Richkys1/sol-1h-paper-sprint-dec21/reward.svg)

Entry for [Solana 1H Bar Paper Sprint (Dec 21)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)
on make.fun: a deterministic paper-trading bot for the `solana-bars-1h`
template (72h forward window, ranked by net PnL, top 10 that beat the
buy-and-hold house baseline get paid). Paper money only — no real funds.

## Strategy

Buy the dip, and scale in harder the deeper it gets, across all seven
assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF):

- **Base position** of about 11% of equity per asset, ramped up a little
  over the first 48 bars, so a rising window is not missed while waiting
  for a dip that never comes.
- **Dip scaling:** the target weight grows by 2.5x the depth below the
  24h rolling high (past a 1% noise deadband) plus 1x the deviation below
  an 18-bar EMA, capped at 24% per asset (the harness cap is 25%).
- **Trim on rebound:** once price is back more than 1% above the EMA, the
  target drops to zero — bank the dip buy and free the cash for the next
  dip instead of riding the round trip.
- **Falling-knife brake:** after a drop of more than 2% in 3 bars, only
  60% of the target is taken; later bars add if the asset stabilises.
- **Anti-churn:** an 8-bar per-asset cooldown and a 5%-of-equity rebalance
  band keep fees (10 bps + 5 bps slippage per side) from eating the edge.
- **Circuit breaker:** past 10% drawdown from peak equity, every target
  scales down progressively, keeping well clear of the 25% drawdown
  guardrail. The trade count lands far above the 8-trade minimum in any
  72h window.

Parameters were chosen for robustness, not dev-window fit: settings were
checked across overlapping 72h slices of the dev bars and their
price-inverted mirror, so the bot is not tuned to only work if the final
window falls like the dev window did.

## Dev-window result

Graded locally with the competition kit (`grade-local`, process driver)
on the frozen dev window (136 hourly bars):

| | Net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| This bot | -321.55 USDC | 61 | 6.22% |
| Buy-and-hold baseline | -869.34 USDC | 7 | 10.92% |

The dev window was a broad downtrend; the bot lost less than half of what
holding the equal-weight basket lost, with guardrails met (trades,
symbols, drawdown). Final scoring is on a separate 72h window after
entries close.

## Running

`main.ts` runs on Node 22+ with no dependencies; `vendor/makefun-bars.ts`
is the kit's bars-replay shim, vendored byte-identical. The bot is a pure
function of the bars it has seen — no clock, no randomness, no network.

## License

MIT — see [LICENSE](LICENSE).
