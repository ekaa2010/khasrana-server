# خسرانة KHASRANA — the rules as implemented

This is a summary of the confirmed rules exactly as `engine.js` implements
them (the server engine is a faithful port of the client engine). In
Khasrana everything is reversed: capturing cards is a **penalty**, and the
player whose total first reaches the match target **loses** — the winner
is whoever holds the lowest total when the match ends.

## The deal

- 52-card deck, shuffled with 7 Fisher–Yates passes (crypto randomness)
  plus a random cut.
- Every round opens with **4 cards on the floor** and **4 cards to each
  player**. The opening floor is screened: at most 1 face card, no Jack,
  no 7♦, and scored down if it would be Basra-ready.
- Redeals are hands-only, 4 to each player, and a deal is all-or-nothing:
  it happens only when the deck holds a full 4-per-player deal.
- Exception — a round that starts with a **carried burned Komi** (below)
  opens with the lone burned Komi as its floor and plays from the
  remaining 51 cards; its final 3 cards simply stay undealt.

## Captures and the forced Basra

- **Only a Basra is forced, never an ordinary capture.** If a player
  holds a card that can take **all** the cards on the floor, they must
  play it (their other cards are locked). Taking-all counts via one sum,
  via several disjoint groups each summing to the card's value, or via a
  matching rank for face cards. If a capture would leave any card on the
  floor, it is not a Basra and is optional. A capturing card can never be
  trailed.
- A manual capture («اقترح أكلة») must take **every** capturable group
  for the played card; cherry-picking a smaller group is rejected.
- Face cards (J/Q/K) have no numeric value: they cannot be captured by a
  sum, only by a matching face card or swept by a Jack / the Komi. Each
  counts as exactly 1 card in the captured pile. A face-card capture that
  empties the floor is a Basra.

## The Jack

- If the floor has cards, a Jack sweeps them all — as an **ordinary**
  capture (0 Basra points), whether or not the floor contains a Jack.
- **The one Jack Basra (30 points):** the floor is exactly one lone Jack
  and it is taken by a Jack. This one is **forced** — holding a Jack with
  a lone Jack on the floor locks the player's other cards.
- A Jack may be **burned** (played onto an empty floor, capturing
  nothing) only when every card left in the player's hand is a sweeper,
  and never while a Komi is in hand (the Komi burns first).

## The Komi (7♦)

- If the floor is Basra-able by one value and a player holds the Komi,
  the Komi is **forced**: it stands in for the needed value and takes the
  forced Basra (10 points).
- Played voluntarily onto a large non-Basra floor, the Komi also sweeps
  everything as an ordinary capture. If the Komi sweeps a floor holding
  a Jack plus other cards, that is ordinary — not a Basra. A Komi taking
  a lone floor Jack is a Basra (10).
- **The burnt-Komi trap:** a Komi burned as a player's last card onto an
  empty floor waits alone on the floor. The **next player to play — with
  any card they choose — automatically takes it as a forced Basra**:
  10 points, or 30 if they play a Jack. If the burn ended the round, the
  trap **carries into the next round**: that round's floor is the lone
  burned Komi (no extra floor cards), every player is still dealt exactly
  4 cards per deal, and the round's final 3 deck cards stay undealt.

## Scoring

- Ordinary Basra: **10** points against the player who takes it.
- Jack Basra (lone Jack taken by a Jack): **30**. Burnt-Komi trap: **10**,
  or **30** when taken with a Jack.
- At round end, leftover floor cards go to the **last capturer** (a
  burned Komi is never awarded this way — it carries, see above).
- Whoever captured the **most cards** in the round scores **30** — only a
  unique holder; on a tie for most cards, nobody gets the 30.
- Match target is selectable: 50 / 100 / 150 / 200 (default 100). The
  first player to reach the target loses; the **lowest total wins**. An
  exact tie for the lowest total is a **draw among the tied seats only**:
  online, each seat sitting **on** the minimum total records a "tie",
  and every seat **above** the minimum records a "loss" — the same
  result the prizes screen shows. So with totals [50, 50, 100] the two
  50s tie and the 100 loses; with [40, 40] both seats tie; with a single
  lowest total that seat simply wins and the rest lose. This holds for
  2, 3 and 4 players alike.
