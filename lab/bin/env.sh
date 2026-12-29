# Resolves where the two source trees and the build outputs live.
# Layout 1 (inside the repository, branch storage-destinations-lab): lab/ sits
#   at the repository root; "patch" is the repository itself and "main" is a
#   worktree of the base commit created on demand under lab/.work/main.
# Layout 2 (private workspace): lab/ sits beside fork/ and wt/patch.
LAB="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE_COMMIT="${BASE_COMMIT:-dfae811}"
if [ -d "$LAB/../../fork/.git" ]; then
  SRC_MAIN="${SRC_MAIN:-$(cd "$LAB/../../fork" && pwd)}"
  SRC_PATCH="${SRC_PATCH:-$(cd "$LAB/../../wt/patch" 2>/dev/null && pwd)}"
  OUT="${OUT:-$(cd "$LAB/.." && pwd)/out}"
else
  SRC_PATCH="${SRC_PATCH:-$(cd "$LAB/.." && pwd)}"
  SRC_MAIN="${SRC_MAIN:-$LAB/.work/main}"
  OUT="${OUT:-$LAB/.work/out}"
  if [ ! -d "$SRC_MAIN" ]; then
    git -C "$SRC_PATCH" worktree add --detach "$SRC_MAIN" "$BASE_COMMIT" >&2
  fi
fi
mkdir -p "$OUT/main" "$OUT/patch"
PROJECT=storageperapp
BUILD_CPUS="${BUILD_CPUS:-10}"
BUILD_MEM="${BUILD_MEM:-10g}"
export LAB SRC_MAIN SRC_PATCH OUT PROJECT BASE_COMMIT
