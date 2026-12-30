# tree.sh <commit or .> <directory> : a built tree with the siblings its repo.json pins
set -e
[ "$1" = . ] || git worktree add --detach "$2" "$1"
cd "$2"; mkdir -p siblings
node -e 'for (const d of require("./repo.json").dependencies) console.log(d.path, d.commit)' | tr -d '\r' | while read -r path commit; do
  name=$(basename "$path"); owner=weivel; [ "$name" = libffi ] && owner=libffi
  git clone -q --filter=blob:none "https://github.com/$owner/$name" "$path" </dev/null; git -C "$path" checkout -q "$commit"
done
npm ci --no-audit --no-fund; node scripts/native.ts > native.log 2>&1 || { tail -50 native.log; exit 1; }
