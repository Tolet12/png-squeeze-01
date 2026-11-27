# png-squeeze-01 — lossless PNG re-encoder

Entry for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026"
bounty (https://make.fun/bounty/png-squeeze-01-run-20261127).

`main.ts` (Node 22, built-in `node:zlib` only) reads each 1280x720 RGBA stored PNG
under `/input/<id>/image.png` and writes a lossless re-encoding to
`/output/<id>/image.png`: it decodes the PNG, analyses the image (palette of at
most 256 colours via PLTE+tRNS, greyscale detection, opaque-alpha drop, single
transparent key via tRNS), tries several colour forms and per-row filter choices
(fixed filters, minimum-sum, fewest-pairs and brute-force-by-deflate-cost), and
deflates each candidate with zlib level 9 at memLevel 5/6, default and filtered
strategies, keeping the smallest whole file. Deterministic: fixed candidate list,
no clock reads, no randomness. It verifies losslessness by decoding its own
output and comparing every pixel before writing.

Practice-set grade (kit `grade-local`, `--driver process`): **712,174**
vs the house baseline fixed-paeth 1.0.0's 420,399; all 8 instances answered.

MIT licensed.
