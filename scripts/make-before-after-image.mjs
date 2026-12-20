#!/usr/bin/env node
/**
 * Builds a single crisp Before (4 branches) -> After (1 integrated hero) visual
 * directly from the official 6-hour run's captured SVG frames.
 */
import fs from "node:fs";
import path from "node:path";

const MEDIA_DIR = process.argv[2] || "/Users/ishu/Kaggle_comp/branch_keeper/runs/official-6hr-shift-media";
const OUT_SVG = process.argv[3] || "/Users/ishu/Kaggle_comp/branch_keeper/docs/before-after-branches.svg";

function loadFrame(rel) {
  const full = path.join(MEDIA_DIR, rel);
  const b64 = fs.readFileSync(full).toString("base64");
  return `data:image/svg+xml;base64,${b64}`;
}

const beforeCards = [
  { title: "1. main (Baseline)", sub: "Classic ship · score=50", uri: loadFrame("before/main/frame-02.svg"), accent: "#38bdf8" },
  { title: "2. agent/ship", sub: "Starfighter + twin + shield · score=90", uri: loadFrame("before/agent-ship/frame-02.svg"), accent: "#00f5d4" },
  { title: "3. agent/visuals", sub: "Neon + animated cosmic wind · score=50", uri: loadFrame("before/agent-visuals/frame-02.svg"), accent: "#c084fc" },
  { title: "4. agent/waves", sub: "Horned dive-bombers · score=75", uri: loadFrame("before/agent-waves/frame-02.svg"), accent: "#fb923c" },
];
const afterCard = {
  title: "AFTER 6h 01m OVERNIGHT SHIFT: ready-for-morning",
  sub: "10 Cycles · 4 → 40 Tests · 2 Conflicts Auto-Fixed by Tirion · 1 Organic Quarantine · 2 SIGKILL Recoveries (0 Repeated Steps) · score=140",
  uri: loadFrame("after/ready-for-morning/frame-02.svg"),
};

const W = 1600;
const H = 1190;
const cardW = 368;
const cardH = 276;
const gap = 22;
const startX = 30;
const beforeY = 82;

const beforeSvg = beforeCards
  .map((c, i) => {
    const x = startX + i * (cardW + gap);
    return `
  <g transform="translate(${x}, ${beforeY})">
    <rect x="-4" y="-4" width="${cardW + 8}" height="${cardH + 56}" rx="12" fill="#161b22" stroke="${c.accent}" stroke-width="2"/>
    <image href="${c.uri}" x="0" y="0" width="${cardW}" height="${cardH}" preserveAspectRatio="xMidYMid meet"/>
    <text x="10" y="${cardH + 22}" fill="#f8fafc" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="16" font-weight="700">${c.title}</text>
    <text x="10" y="${cardH + 42}" fill="#94a3b8" font-family="monospace" font-size="12.5">${c.sub}</text>
  </g>`;
  })
  .join("\n");

const heroW = 840;
const heroH = 630;
const heroX = (W - heroW) / 2;
const heroY = 472;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <rect width="100%" height="100%" fill="#0d1117"/>

  <!-- Top Header -->
  <text x="${W / 2}" y="44" text-anchor="middle" fill="#e6edf3" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="26" font-weight="800">BEFORE: 4 Separate Branches (Each Works Alone, Clashes When Merged)</text>

  <!-- 4 Before Panels -->
  ${beforeSvg}

  <!-- Arrow + Divider -->
  <line x1="40" y1="432" x2="575" y2="432" stroke="#30363d" stroke-width="2"/>
  <rect x="590" y="410" width="420" height="44" rx="22" fill="#238636"/>
  <text x="${W / 2}" y="438" text-anchor="middle" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="16" font-weight="700">▼  BRANCH KEEPER (OMEGA + TIRION)  ▼</text>
  <line x1="1025" y1="432" x2="1560" y2="432" stroke="#30363d" stroke-width="2"/>

  <!-- 1 After Hero Panel -->
  <g transform="translate(${heroX}, ${heroY})">
    <rect x="-6" y="-6" width="${heroW + 12}" height="${heroH + 62}" rx="14" fill="#161b22" stroke="#00f5d4" stroke-width="3"/>
    <image href="${afterCard.uri}" x="0" y="0" width="${heroW}" height="${heroH}" preserveAspectRatio="xMidYMid meet"/>
    <text x="${heroW / 2}" y="${heroH + 26}" text-anchor="middle" fill="#00f5d4" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="19" font-weight="800">${afterCard.title}</text>
    <text x="${heroW / 2}" y="${heroH + 46}" text-anchor="middle" fill="#cbd5e1" font-family="monospace" font-size="11.5">${afterCard.sub}</text>
  </g>
</svg>
`;

fs.mkdirSync(path.dirname(OUT_SVG), { recursive: true });
fs.writeFileSync(OUT_SVG, svg, "utf8");
console.log("Wrote", OUT_SVG);
