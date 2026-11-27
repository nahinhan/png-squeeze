# Squeeze

[![make.fun](https://make.fun/badge.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun](https://make.fun/badge2.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun](https://make.fun/badge3.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG compressor for 1280x720 screenshots, built for make.fun's
"Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.

`main.ts` (Node 22, standard library only) reads each screenshot from
`/input/<id>/image.png` and writes the same pixels back as the smallest PNG it
can in `/output/<id>/image.png`. Every pixel decodes exactly.

It wins bytes over a plain RGBA + Paeth + zlib write by choosing the colour
form (palette, grey, grey+alpha, RGB, RGBA, or a tRNS key), by choosing each
row's filter (None, Sub, Up, Average, Paeth) by minimum-sum, fewest-distinct-
pairs, or brute force, and by writing the winner with zlib at level 9 (or
level 6, whichever is smaller). Deterministic: two runs write byte-identical
files.
