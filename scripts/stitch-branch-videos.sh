#!/usr/bin/env bash
set -euo pipefail

# Reusable script to horizontally stack 3 agent branch gameplay clips
# (ship, visuals, waves) side-by-side and optionally append the final
# integrated `ready-for-morning` gameplay clip.
#
# Usage:
#   ./scripts/stitch-branch-videos.sh [.demo-kit/gameplay]

DIR="${1:-.demo-kit/gameplay}"
FFMPEG="${FFMPEG_BIN:-/opt/homebrew/bin/ffmpeg}"

find_clip() {
  local base="$1"
  for ext in mp4 mov mkv webm; do
    if [[ -f "${DIR}/${base}.${ext}" ]]; then
      echo "${DIR}/${base}.${ext}"
      return 0
    fi
  done
  return 1
}

SHIP="$(find_clip ship || true)"
VISUALS="$(find_clip visuals || true)"
WAVES="$(find_clip waves || true)"
FINAL="$(find_clip final || true)"

if [[ -z "$SHIP" || -z "$VISUALS" || -z "$WAVES" ]]; then
  echo "Missing input clips in ${DIR}/"
  echo "Expected: ship.{mp4,mov}, visuals.{mp4,mov}, waves.{mp4,mov} (and optional final.{mp4,mov})"
  exit 1
fi

OUT_3WAY="${DIR}/before-3way.mp4"
OUT_FULL="${DIR}/before-after-comparison.mp4"

echo "Stitching 3-way horizontal comparison -> ${OUT_3WAY}"
"$FFMPEG" -y -i "$SHIP" -i "$VISUALS" -i "$WAVES" \
  -filter_complex "\
    [0:v]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2:color=#050814,fps=30,drawtext=text='BEFORE: agent/ship':x=(w-text_w)/2:y=14:fontsize=24:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=6[v0]; \
    [1:v]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2:color=#050814,fps=30,drawtext=text='BEFORE: agent/visuals':x=(w-text_w)/2:y=14:fontsize=24:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=6[v1]; \
    [2:v]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2:color=#050814,fps=30,drawtext=text='BEFORE: agent/waves':x=(w-text_w)/2:y=14:fontsize=24:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=6[v2]; \
    [v0][v1][v2]hstack=inputs=3:shortest=1[out]" \
  -map "[out]" -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$OUT_3WAY"

echo "Saved: ${OUT_3WAY}"

if [[ -n "$FINAL" ]]; then
  echo "Appending final integrated gameplay -> ${OUT_FULL}"
  "$FFMPEG" -y -i "$OUT_3WAY" -i "$FINAL" \
    -filter_complex "\
      [0:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=#050814,fps=30,setsar=1[b]; \
      [1:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=#050814,fps=30,setsar=1,drawtext=text='AFTER OVERNIGHT SHIFT: ready-for-morning (ALL AGENTS INTEGRATED)':x=(w-text_w)/2:y=24:fontsize=32:fontcolor=#00f5d4:box=1:boxcolor=black@0.75:boxborderw=8[a]; \
      [b][a]concat=n=2:v=1:a=0[out]" \
    -map "[out]" -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$OUT_FULL"
  echo "Saved: ${OUT_FULL}"
else
  echo "No final.{mp4,mov} found yet — re-run after recording ready-for-morning to build ${OUT_FULL}."
fi
