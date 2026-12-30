kept() { grep -a "described-call\|blocking-call\|engine-invoke\|Tests \|Duration\|FAIL\|same-language\|definition-noise" | sed "s/^/$1 /" || true; }
node -e 'const c=require("os").cpus();console.log("MACHINE",c.length,c[0].model)'
for turn in 1 2 3 4 5 6 7 8 9 10; do
  npx vitest run test/benchmarks/benchmarks.test.ts 2>&1 | kept "ALONE node"
  npx --yes bun@1.4.4 --bun vitest run test/benchmarks/benchmarks.test.ts 2>&1 | kept "ALONE bun"
done
npx vitest run 2>&1 | kept "SUITE node"
npx --yes bun@1.4.4 --bun vitest run 2>&1 | kept "SUITE bun"
