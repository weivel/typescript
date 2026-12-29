(npx vitest run test/host test/library > /dev/null 2>&1; true) &
FOR=420 KINDS=2 npx vitest run test/program/probe.test.ts -t STRESS > /tmp/v.txt 2>&1
tail -5 /tmp/v.txt; cat /tmp/stress.txt
