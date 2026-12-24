/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { SiteFile } from "./model";

const BASE_CSS = `*{box-sizing:border-box}
body{margin:0;background:var(--background,#fbfbfa);color:var(--foreground,#1c1c1e);font:14px/1.5 var(--font-sans,system-ui,sans-serif)}
main{max-width:760px;margin:0 auto;padding:0 20px 28px}
h1{font:500 30px/1.1 Georgia,serif;letter-spacing:-.6px;margin:4px 0}
h2{font-size:13px;font-weight:600;margin:0 0 10px}
.eyebrow{margin:0;font-size:10px;font-weight:650;letter-spacing:.12em;text-transform:uppercase;color:var(--primary,#2a7f86)}
.muted,.sub{color:var(--muted-foreground,#6b6b70)}
.card{border:1px solid var(--border,#e4e4e7);border-radius:12px;padding:14px 16px;background:var(--card,#fff)}
button{font:inherit;color:inherit;cursor:pointer}
input[type=range]{width:100%;accent-color:var(--primary,#2a7f86)}
`;

export const TRIP_COMPANION_FILES: readonly SiteFile[] = [
  {
    path: "index.html",
    text: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trip Companion</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header class="hero">
  <img src="coast.svg" alt="A bridge and palms on the coast at sunset">
</header>
<main>
  <p class="eyebrow">Florida trip</p>
  <h1>Trip Companion</h1>
  <p class="sub">Two days on the road, one night in Savannah.</p>
  <section class="stops-section">
    <div class="stops" id="stops" role="tablist" aria-label="Stops"></div>
    <article class="card stop" id="stop" role="tabpanel"></article>
  </section>
  <section class="grid">
    <div class="card">
      <h2>Drive and fuel</h2>
      <label>Average speed <output id="speedOut"></output>
        <input id="speed" type="range" min="50" max="75" value="62"></label>
      <label>Gas price <output id="gasOut"></output>
        <input id="gas" type="range" min="2.8" max="4.5" step="0.05" value="3.35"></label>
      <dl class="stats">
        <div><dt>Drive time</dt><dd id="time"></dd></div>
        <div><dt>Fuel</dt><dd id="fuel"></dd></div>
        <div><dt>Distance</dt><dd id="miles"></dd></div>
      </dl>
    </div>
    <div class="card">
      <h2>Savannah dinner</h2>
      <ul class="picks" id="picks"></ul>
    </div>
  </section>
  <section class="card">
    <h2>Trip progress</h2>
    <div class="progress"><span id="bar"></span></div>
    <p id="progressText" class="muted"></p>
  </section>
</main>
<script src="app.js"></script>
</body>
</html>
`,
  },
  {
    path: "app.js",
    text: `const state = { stop: 0, reached: new Set(), dinner: null };
const $ = (id) => document.getElementById(id);

fetch("stops.json")
  .then((response) => response.json())
  .then((trip) => {
    const total = trip.stops[trip.stops.length - 1].miles;

    function renderStops() {
      $("stops").innerHTML = trip.stops
        .map((stop, index) =>
          \`<button role="tab" aria-selected="\${index === state.stop}" data-index="\${index}">
            <span>\${String(index + 1).padStart(2, "0")}</span>\${stop.name}</button>\`)
        .join("");
      const stop = trip.stops[state.stop];
      $("stop").innerHTML = \`<p class="eyebrow">Day \${stop.day} · mile \${stop.miles}</p>
        <h3>\${stop.name}</h3><p>\${stop.detail}</p>
        <label class="check"><input type="checkbox" \${state.reached.has(stop.id) ? "checked" : ""}>
        We made it here</label>\`;
      $("stop").querySelector("input").onchange = (event) => {
        if (event.target.checked) state.reached.add(stop.id);
        else state.reached.delete(stop.id);
        renderProgress();
      };
    }

    function renderDrive() {
      const speed = Number($("speed").value);
      const gas = Number($("gas").value);
      const hours = total / speed;
      $("speedOut").textContent = \`\${speed} mph\`;
      $("gasOut").textContent = \`$\${gas.toFixed(2)}/gal\`;
      $("time").textContent = \`\${Math.floor(hours)}h \${Math.round((hours % 1) * 60)}m\`;
      $("fuel").textContent = \`$\${Math.round((total / trip.mpg) * gas)}\`;
      $("miles").textContent = \`\${total} mi\`;
    }

    function renderPicks() {
      $("picks").innerHTML = trip.dinner
        .map((pick, index) =>
          \`<li><button aria-pressed="\${state.dinner === index}" data-pick="\${index}">
            <b>\${pick.name}</b><span>\${pick.note}</span><em>\${pick.price}</em></button></li>\`)
        .join("");
    }

    function renderProgress() {
      const reached = trip.stops.filter((stop) => state.reached.has(stop.id));
      const miles = Math.max(0, ...reached.map((stop) => stop.miles));
      $("bar").style.width = \`\${(miles / total) * 100}%\`;
      $("progressText").textContent = reached.length
        ? \`\${reached.length} of \${trip.stops.length} stops · \${miles} of \${total} miles\`
        : "Check off stops as you reach them.";
    }

    $("stops").onclick = (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      state.stop = Number(button.dataset.index);
      renderStops();
    };
    $("picks").onclick = (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const pick = Number(button.dataset.pick);
      state.dinner = state.dinner === pick ? null : pick;
      renderPicks();
    };
    $("speed").oninput = renderDrive;
    $("gas").oninput = renderDrive;
    renderStops();
    renderDrive();
    renderPicks();
    renderProgress();
  });
`,
  },
  {
    path: "styles.css",
    text: `${BASE_CSS}.hero img{display:block;width:100%;height:150px;object-fit:cover}
.stops-section{margin:18px 0 14px}
.stops{display:flex;gap:6px;overflow-x:auto;padding-bottom:8px}
.stops button{display:flex;align-items:center;gap:6px;white-space:nowrap;border:1px solid var(--border,#e4e4e7);background:transparent;border-radius:999px;padding:5px 11px;font-size:12px}
.stops button span{font-size:10px;font-weight:650;color:var(--primary,#2a7f86)}
.stops button[aria-selected=true]{background:color-mix(in srgb,var(--primary,#2a7f86) 13%,transparent);border-color:transparent;font-weight:600}
.stop h3{margin:4px 0 2px;font:500 20px/1.2 Georgia,serif}
.stop p{margin:0 0 8px}
.check{display:flex;gap:8px;align-items:center;font-size:12px;color:var(--muted-foreground,#6b6b70)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:12px}
label{display:block;font-size:12px;color:var(--muted-foreground,#6b6b70);margin-bottom:8px}
output{float:right;color:var(--foreground,#1c1c1e);font-variant-numeric:tabular-nums}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:12px 0 0}
.stats dt{font-size:11px;color:var(--muted-foreground,#6b6b70)}
.stats dd{margin:0;font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
.picks{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.picks button{width:100%;text-align:left;display:grid;grid-template-columns:1fr auto;gap:0 8px;border:1px solid var(--border,#e4e4e7);background:transparent;border-radius:9px;padding:8px 10px}
.picks span{grid-column:1;font-size:12px;color:var(--muted-foreground,#6b6b70)}
.picks em{grid-row:1;grid-column:2;font-style:normal;font-size:12px;color:var(--muted-foreground,#6b6b70)}
.picks button[aria-pressed=true]{border-color:var(--primary,#2a7f86);background:color-mix(in srgb,var(--primary,#2a7f86) 9%,transparent)}
.progress{height:8px;border-radius:999px;background:var(--accent,#f1f1f2);overflow:hidden}
.progress span{display:block;height:100%;width:0;background:var(--primary,#2a7f86);transition:width .3s}
`,
  },
  {
    path: "stops.json",
    text: `{
  "mpg": 29,
  "stops": [
    { "id": "home", "name": "Head south", "detail": "Leave after breakfast with a full tank and the cooler packed.", "miles": 0, "day": 1 },
    { "id": "florence", "name": "Lunch in Florence", "detail": "Barbecue off I-95, then a stretch at the riverfront park.", "miles": 290, "day": 1 },
    { "id": "savannah", "name": "Savannah, Georgia", "detail": "Check in, then walk to the riverfront for dinner.", "miles": 460, "day": 1 },
    { "id": "coast", "name": "Coastal route", "detail": "Cross into Florida and take A1A over Amelia Island.", "miles": 600, "day": 2 },
    { "id": "augustine", "name": "St. Augustine", "detail": "Arrive by late afternoon. Beach walk before dinner.", "miles": 700, "day": 2 }
  ],
  "dinner": [
    { "name": "The Grey", "note": "A restored bus station. Book two weeks out.", "price": "$$$" },
    { "name": "Husk Savannah", "note": "Southern menu, a short walk from the hotel.", "price": "$$$" },
    { "name": "Fox & Fig", "note": "Easy cafe if we roll in late.", "price": "$" }
  ]
}
`,
  },
  {
    path: "coast.svg",
    text: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 460 118" preserveAspectRatio="xMidYMid slice">
  <defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#9fd3cf"/><stop offset="1" stop-color="#f6c99a"/></linearGradient></defs>
  <path fill="url(#sky)" d="M0 0H460V89H0z"/>
  <circle cx="315" cy="56" r="29" fill="#f2a65a"/>
  <path d="M0 82L100 79L150 81L230 77L285 80L350 79L460 71V118H0Z" fill="#3a8f8a" opacity=".55"/>
  <path d="M0 94H139M230 101H296M296 87h40m-20 5h26m-68 17h68m-186-5h59M368 96h90" stroke="#fff" stroke-width="2" opacity=".6"/>
  <g fill="#2a6f6b"><path d="M-5 68Q100 69 158 54Q195 45 225 58Q279 77 464 72V76Q279 81 225 62Q195 49 158 58Q100 73 -5 72Z"/>
  <path d="M110 65h4v20h-4zm38-8h5v25h-5zm29-6h5v33h-5zm29 2h5v30h-5zm29 9h4v21h-4zm37 7h3v13h-3zm75 4h3v7h-3z"/></g>
  <g fill="#1f3340" opacity=".85"><path d="M0 80Q35 76 74 94L126 108L179 118H0ZM465 88L401 99L363 118H465Z"/>
  <path id="palm" d="M46 106Q64 75 56 30Q70 69 55 106ZM56 32Q28 7 11 31Q35 22 56 35Q20 23 15 57Q30 39 57 35Q31 42 43 67Q45 44 59 35Q84 43 88 58Q89 38 62 31Q86 28 99 39Q86 16 60 29Q66 10 87 7Q67 0 56 27Q49 4 27 6Q50 18 56 32Z"/>
  <use href="#palm" transform="translate(464 45) scale(-.63 .63)"/></g>
</svg>
`,
  },
];

export const KITCHEN_PLANNER_FILES: readonly SiteFile[] = [
  {
    path: "index.html",
    text: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kitchen Layout Planner</title>
<link rel="stylesheet" href="theme.css">
</head>
<body>
<main>
  <p class="eyebrow">Renovation</p>
  <h1>Kitchen Layout Planner</h1>
  <p class="sub">Try island sizes and finishes before the contractor visit.</p>
  <section class="layout">
    <svg id="plan" viewBox="0 0 320 220" role="img" aria-label="Kitchen floor plan"></svg>
    <div class="card controls">
      <label>Island width <output id="widthOut"></output>
        <input id="width" type="range" min="36" max="84" step="6" value="60"></label>
      <h2>Cabinet finish</h2>
      <div class="finishes" id="finishes"></div>
      <label>Hardware pulls <output id="pullsOut"></output>
        <input id="pulls" type="range" min="12" max="36" value="24"></label>
    </div>
  </section>
  <section class="card">
    <h2>Budget</h2>
    <table class="budget"><tbody id="budget"></tbody></table>
    <p class="muted" id="clearance"></p>
  </section>
</main>
<script src="planner.js"></script>
</body>
</html>
`,
  },
  {
    path: "planner.js",
    text: `fetch("fixtures.json")
  .then((response) => response.json())
  .then((kitchen) => {
    const $ = (id) => document.getElementById(id);
    let finish = kitchen.finishes[0];

    function render() {
      const width = Number($("width").value);
      const pulls = Number($("pulls").value);
      $("widthOut").textContent = \`\${width} in\`;
      $("pullsOut").textContent = \`\${pulls}\`;
      const islandPx = width * 2;
      const clearance = Math.round((kitchen.roomWidth - width - kitchen.counterDepth * 2) / 2);
      $("plan").innerHTML = \`
        <rect x="10" y="10" width="300" height="200" rx="6" fill="none" stroke="currentColor" opacity=".25"/>
        <rect x="10" y="10" width="300" height="34" fill="\${finish.color}"/>
        <rect x="10" y="10" width="34" height="200" fill="\${finish.color}"/>
        <rect x="\${160 - islandPx / 2 + 17}" y="100" width="\${islandPx}" height="54" rx="4" fill="\${finish.color}" stroke="currentColor" stroke-opacity=".3"/>
        <text x="177" y="131" text-anchor="middle" font-size="11" fill="#2b2118">Island · \${width} in</text>
        <text x="170" y="32" text-anchor="middle" font-size="10" fill="#2b2118" opacity=".7">Sink run</text>\`;
      const rows = [
        ["Cabinets", kitchen.linearFeet * finish.pricePerFoot],
        ["Island", width * kitchen.islandPerInch],
        ["Pulls", pulls * kitchen.pullPrice],
        ["Install", kitchen.install],
      ];
      const total = rows.reduce((sum, [, cost]) => sum + cost, 0);
      $("budget").innerHTML = [...rows, ["Total", total]]
        .map(([name, cost]) => \`<tr><th>\${name}</th><td>$\${Math.round(cost).toLocaleString()}</td></tr>\`)
        .join("");
      $("clearance").textContent = clearance >= 42
        ? \`About \${clearance} in of walkway on each side. Comfortable for two cooks.\`
        : \`Only \${clearance} in of walkway on each side. Aim for 42 in or more.\`;
      $("finishes").innerHTML = kitchen.finishes
        .map((option) => \`<button aria-pressed="\${option === finish}" data-name="\${option.name}">
          <i style="background:\${option.color}"></i>\${option.name}</button>\`)
        .join("");
    }

    $("finishes").onclick = (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      finish = kitchen.finishes.find((option) => option.name === button.dataset.name);
      render();
    };
    $("width").oninput = render;
    $("pulls").oninput = render;
    render();
  });
`,
  },
  {
    path: "theme.css",
    text: `${BASE_CSS}main{padding-top:20px}
.layout{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(220px,1fr);gap:12px;margin:16px 0 12px}
@media (max-width:620px){.layout{grid-template-columns:1fr}}
#plan{width:100%;height:auto;border:1px solid var(--border,#e4e4e7);border-radius:12px;background:var(--card,#fff);color:var(--foreground,#1c1c1e)}
label{display:block;font-size:12px;color:var(--muted-foreground,#6b6b70);margin-bottom:12px}
output{float:right;color:var(--foreground,#1c1c1e);font-variant-numeric:tabular-nums}
.finishes{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:12px}
.finishes button{display:flex;align-items:center;gap:7px;border:1px solid var(--border,#e4e4e7);background:transparent;border-radius:8px;padding:6px 8px;font-size:12px}
.finishes button[aria-pressed=true]{border-color:var(--primary,#2a7f86);background:color-mix(in srgb,var(--primary,#2a7f86) 9%,transparent)}
.finishes i{width:14px;height:14px;border-radius:4px;border:1px solid rgb(0 0 0/.15)}
.budget{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.budget th{text-align:left;font-weight:500;color:var(--muted-foreground,#6b6b70);padding:5px 0;border-bottom:1px solid var(--border,#e4e4e7)}
.budget td{text-align:right;padding:5px 0;border-bottom:1px solid var(--border,#e4e4e7)}
.budget tr:last-child th,.budget tr:last-child td{border:0;font-weight:650;color:var(--foreground,#1c1c1e)}
`,
  },
  {
    path: "fixtures.json",
    text: `{
  "roomWidth": 168,
  "counterDepth": 25,
  "linearFeet": 22,
  "islandPerInch": 58,
  "pullPrice": 14,
  "install": 3800,
  "finishes": [
    { "name": "White oak", "color": "#d9bf94", "pricePerFoot": 410 },
    { "name": "Walnut", "color": "#7a5236", "pricePerFoot": 520 },
    { "name": "Sage paint", "color": "#a7b89a", "pricePerFoot": 360 },
    { "name": "Navy paint", "color": "#34465f", "pricePerFoot": 360 }
  ]
}
`,
  },
];

export const CUT_LIST_FILES: readonly SiteFile[] = [
  {
    path: "index.html",
    text: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cut list optimizer</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<main>
  <p class="eyebrow">Bench build</p>
  <h1>Cut list optimizer</h1>
  <p class="sub">Packs the bench parts onto 8 ft boards with a 1/8 in kerf.</p>
  <section class="card">
    <label>Board length <output id="lengthOut"></output>
      <input id="length" type="range" min="72" max="144" step="12" value="96"></label>
    <div id="boards"></div>
    <p class="muted" id="waste"></p>
  </section>
</main>
<script src="calc.js"></script>
</body>
</html>
`,
  },
  {
    path: "calc.js",
    text: `const parts = [
  { name: "Top slat", length: 60, count: 4 },
  { name: "Leg", length: 33, count: 4 },
  { name: "Long stretcher", length: 48, count: 2 },
  { name: "Short stretcher", length: 20, count: 4 },
];
const kerf = 0.125;
const $ = (id) => document.getElementById(id);

function pack(boardLength) {
  const pieces = parts
    .flatMap((part) => Array.from({ length: part.count }, () => part))
    .sort((a, b) => b.length - a.length);
  const boards = [];
  for (const piece of pieces) {
    const board = boards.find((b) => b.used + piece.length + kerf <= boardLength);
    if (board) {
      board.pieces.push(piece);
      board.used += piece.length + kerf;
    } else {
      boards.push({ pieces: [piece], used: piece.length + kerf });
    }
  }
  return boards;
}

function render() {
  const length = Number($("length").value);
  $("lengthOut").textContent = \`\${length / 12} ft\`;
  const boards = pack(length);
  $("boards").innerHTML = boards
    .map((board, index) => \`<div class="board"><span>\${index + 1}</span><div class="bar">\${board.pieces
      .map((piece) => \`<i style="width:\${(piece.length / length) * 100}%" title="\${piece.name}">\${piece.length}"</i>\`)
      .join("")}</div></div>\`)
    .join("");
  const waste = boards.reduce((sum, board) => sum + (length - board.used), 0);
  $("waste").textContent = \`\${boards.length} boards · \${Math.round(waste)} in of offcuts\`;
}

$("length").oninput = render;
render();
`,
  },
  {
    path: "styles.css",
    text: `${BASE_CSS}main{padding-top:20px}
.card{margin-top:14px}
label{display:block;font-size:12px;color:var(--muted-foreground,#6b6b70);margin-bottom:12px}
output{float:right;color:var(--foreground,#1c1c1e)}
.board{display:flex;align-items:center;gap:8px;margin:6px 0}
.board span{width:16px;font-size:11px;color:var(--muted-foreground,#6b6b70)}
.bar{flex:1;display:flex;gap:2px;height:26px;border-radius:6px;background:var(--accent,#f1f1f2);overflow:hidden}
.bar i{display:grid;place-items:center;font-style:normal;font-size:10px;background:color-mix(in srgb,var(--primary,#2a7f86) 30%,transparent);color:var(--foreground,#1c1c1e)}
`,
  },
];
