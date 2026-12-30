set -x
probe() { npx vitest run "$@" --reporter=basic 2>&1 | grep -a "PROBE\|weivel-benchmark\|Tests \|Duration" || true; npx --yes bun@1.4.4 --bun vitest run "$@" --reporter=basic 2>&1 | grep -a "PROBE\|weivel-benchmark\|Tests \|Duration" || true; }
export PROBE_LABEL PROBE_N
load() { for i in 1 2 3 4; do node -e 'const e=Date.now()+900000;let a=[];while(Date.now()<e){a.push({x:Math.random()});if(a.length>2e5)a=[]}' & done; }
PROBE_LABEL=alone PROBE_N=5 probe test/benchmarks/probe.test.ts
PROBE_LABEL=suite PROBE_N=3 probe
PROBE_LABEL=alone2 PROBE_N=5 probe test/benchmarks/probe.test.ts
load
PROBE_LABEL=loaded PROBE_N=4 probe test/benchmarks/probe.test.ts
kill $(jobs -p) || true
