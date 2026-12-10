#!/usr/bin/env python3
"""Per-turn latency of two format-parity result sets (same arm, different plugin builds), by case.

  overhead.py A.json [A2.json ...] -- B.json [B2.json ...]

Prints median and p90 of client-observed turn time in milliseconds for each side and the median
difference. Loopback stub timing: use only to compare builds on the same machine, not as absolute cost.
"""
import json, statistics, sys

split = sys.argv.index('--')
sides = [sys.argv[1:split], sys.argv[split + 1:]]


def times(paths):
    out = {}
    for p in paths:
        for name, turns in json.load(open(p))['cases'].items():
            out.setdefault(name, []).extend(t['elapsed_ms'] for t in turns if t.get('elapsed_ms') is not None)
    return out


def p90(v): return sorted(v)[max(0, int(len(v) * 0.9) - 1)]


a, b = times(sides[0]), times(sides[1])
print('%-18s %6s %8s %8s %8s %8s %9s' % ('case', 'n', 'A med', 'A p90', 'B med', 'B p90', 'B-A med'))
for name in sorted(a):
    x, y = a[name], b.get(name, [])
    if not x or not y: continue
    print('%-18s %6d %8.1f %8.1f %8.1f %8.1f %+9.1f' % (name, min(len(x), len(y)), statistics.median(x), p90(x), statistics.median(y), p90(y), statistics.median(y) - statistics.median(x)))
allx = [v for l in a.values() for v in l]; ally = [v for l in b.values() for v in l]
print('%-18s %6d %8.1f %8.1f %8.1f %8.1f %+9.1f' % ('ALL', min(len(allx), len(ally)), statistics.median(allx), p90(allx), statistics.median(ally), p90(ally), statistics.median(ally) - statistics.median(allx)))
