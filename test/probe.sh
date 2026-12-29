sudo apt-get install -y gdb > /dev/null 2>&1; which gdb
(npx vitest run test/host test/library > /dev/null 2>&1; true) &
FOR=240 KINDS=2 npx vitest run test/program/probe.test.ts -t STRESS > /tmp/v.txt 2>&1
tail -5 /tmp/v.txt; cat /tmp/stress.txt
