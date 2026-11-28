[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/salikamarlisa3-cell/png-squeeze-01-run-20261127-v1/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/salikamarlisa3-cell/png-squeeze-01-run-20261127-v1/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze — smallest lossless PNG for screenshots

A lossless PNG re-encoder for the make.fun **png-squeeze-01-run-20261127** bounty:
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127).

`main.ts` (Node 22, no dependencies) reads each 1280×720 RGBA screenshot from
`/input/<id>/image.png` and writes the same image — every pixel exact,
including the colour of fully transparent pixels — as the smallest PNG it
can produce to `/output/<id>/image.png`.

How it squeezes:

- **Colour-form reduction first.** Palette (type 3) when the image holds at
  most 256 distinct RGBA values, grey (0) or grey+alpha (4) when every pixel
  is grey, RGB (2) when the image is opaque or has a single keyable
  transparent colour, RGBA (6) otherwise.
- **Per-row adaptive filtering.** Every row is filtered all five ways in one
  pass; whole-image candidates are assembled by three per-row costs (minimum
  sum of signed bytes, fewest distinct adjacent byte pairs, lowest
  histogram-entropy estimate) plus a fixed Paeth control stream.
- **Measured selection.** Candidates are screened with zlib level 6, the
  best three are re-deflated at level 9 — always including the Paeth stream
  among the finalists, since it can rank below the heuristics at level 6 yet
  win at level 9 on alpha screenshots — and the smallest complete file wins,
  PLTE/tRNS overhead included in the comparison.
- **Wall-clock guard.** A soft limit degrades the search on long sets so all
  8 instances still finish inside the 60 second budget.

Local run on the kit's practice set:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
