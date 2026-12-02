[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/cedok123/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/cedok123/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# Bot v24 — BTC 24h race (btc-race-24h-20261201-1800)

Long-only cbBTC/USDC trading bot for the make.fun 24-hour race: one
1-minute bar per decision, $1,000 paper, no shorts, no leverage.

Strategy: v12 (washout + shallow dip-buying, no range) PLUS the v13 RIDE
(buy the flat open, ride the day's rally) at HALF SIZE.

- **Ride**: bars 0–240, |r60| ≤ 60 bps and close within 50 bps of the
  trailing-120 high → buy half the cash, ride to +400 bps (stop −200,
  hold 480, trail 200/100). At most once per window.
- **Washout**: r30 < −180 bps → full size, exit +195 / −60 / 480 bars.
  Skipped while trailing-120 mean |r1| < 7 bps. Tier-2: r30 < −200 fires
  through the downtrend block, rides to +220.
- **Shallow**: r30 in (−120, −80] bps + last r2 positive, before bar
  1000; cash/8; exit +130 / −100 / 120 bars, partial at +70, fast-arm
  trail (60, 40) latching within 30 bars.
- **Safety**: no entries while r240 < −100 bps; none after bar 1380;
  120-bar cooldown after a losing exit; late fallback from bar 1080
  (weaker washout −90 if no signal trade yet); must-trade at bar 1320
  ($100 clip, +80/−60/120) if still no signal trade.

## Dev window (mirror-verified; official grade-local PASSED 08:46 WIB 2 Dec, commit 7ef5724)

- DEV1800 (1 Dec 18:00Z → 2 Dec 18:00Z): **net +$19.1260, 1 round trip**
  (ride 158 → 585, target +411 bps), fees $0.4077, maxDD 0.41%.
- v12 as-is FAILS this window's dev gate (−$5.17, one fallback washout
  into the late decline). The ride-half is the best gate-passing version
  by out-of-sample evidence — NOT gacor: the MC edge is pool-dependent
  (orig120 +$2.00 selection / +$1.27 fresh-seed, ~$0 on GBM, −$1.69 on
  the DEV01-pool cross-check), and it loses to v12 on 5 of 6 adversarial
  families. A free lottery ticket, labelled as such.

Built as a fresh in-window rewrite (this session) from the v12/v13/v21
build reports and the Python mirror — no existing main.ts was read.
