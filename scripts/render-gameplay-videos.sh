#!/usr/bin/env bash
set -euo pipefail

# Reusable script to auto-render smooth gameplay MP4 videos for each agent branch
# plus the integrated `ready-for-morning` branch, then stitch them horizontally!
#
# Usage:
#   ./scripts/render-gameplay-videos.sh [BEFORE_REPO_DIR] [AFTER_REPO_DIR] [OUT_DIR]

BEFORE_REPO="${1:-/Users/ishu/Kaggle_comp/arcade-wave-defender}"
AFTER_REPO="${2:-/tmp/rehearsal-conflict-repo}"
OUT_DIR="${3:-.demo-kit/gameplay}"
FRAMES="${VIDEO_FRAMES:-90}"
FPS="${VIDEO_FPS:-15}"
FFMPEG="${FFMPEG_BIN:-/opt/homebrew/bin/ffmpeg}"

mkdir -p "$OUT_DIR"
TMP_ROOT="$(mktemp -d /tmp/bk-video-XXXXXX)"
trap 'rm -rf "$TMP_ROOT"' EXIT

render_branch() {
  local repo="$1"
  local branch="$2"
  local out_name="$3"
  local wt="${TMP_ROOT}/wt-${out_name}"
  local svg_dir="${TMP_ROOT}/svg-${out_name}"
  local png_dir="${TMP_ROOT}/png-${out_name}"

  mkdir -p "$svg_dir" "$png_dir"
  echo "Rendering ${branch} (${FRAMES} frames) -> ${OUT_DIR}/${out_name}.mp4"
  git -C "$repo" worktree add --detach "$wt" "$branch" >/dev/null 2>&1
  (cd "$wt" && node scripts/playtest.js --record "$svg_dir" --video-frames "$FRAMES" --label "$branch" >/dev/null)
  git -C "$repo" worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"
  git -C "$repo" worktree prune >/dev/null 2>&1 || true

  qlmanage -t -s 800 -o "$png_dir" "$svg_dir"/frame-*.svg >/dev/null 2>&1
  "$FFMPEG" -y -framerate "$FPS" -i "${png_dir}/frame-%04d.svg.png" \
    -c:v libx264 -pix_fmt yuv420p -vf "scale=800:600:force_original_aspect_ratio=decrease,pad=800:600:(ow-iw)/2:(oh-ih)/2:color=#050814" \
    -movflags +faststart "${OUT_DIR}/${out_name}.mp4" >/dev/null 2>&1
}

render_branch "$BEFORE_REPO" "agent/ship" "ship"
render_branch "$BEFORE_REPO" "agent/visuals" "visuals"
render_branch "$BEFORE_REPO" "agent/waves" "waves"
render_branch "$AFTER_REPO" "ready-for-morning" "final"

./scripts/stitch-branch-videos.sh "$OUT_DIR"
ls -lh "$OUT_DIR"/*.mp4
