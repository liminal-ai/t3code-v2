/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  buildPdf,
  parseFolderPath,
  slug,
  type Artifact,
  type ArtifactContent,
  type ArtifactVersion,
  type PdfPage,
  type SiteFile,
} from "./model";
import { CUT_LIST_FILES, KITCHEN_PLANNER_FILES, TRIP_COMPANION_FILES } from "./sampleSites";

const DAY_MS = 86_400_000;

interface SampleVersion {
  readonly author: string;
  readonly daysAgo: number;
  readonly summary: string;
  readonly content: ArtifactContent;
}

interface Sample {
  readonly title: string;
  readonly folder: string;
  readonly summary: string;
  readonly content: ArtifactContent;
  readonly daysAgo: number;
  readonly author?: string;
  readonly change?: string;
  /** Older versions, newest first. Without them a document or table gets a first draft. */
  readonly history?: readonly SampleVersion[];
}

const markdown = (body: string): ArtifactContent => ({ kind: "markdown", body });
const csv = (text: string): ArtifactContent => ({ kind: "csv", text });
const site = (root: string, files: readonly SiteFile[]): ArtifactContent => ({
  kind: "site",
  root,
  files,
});
const svg = (text: string): ArtifactContent => ({
  kind: "image",
  src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
});
const pdf = (title: string, pages: readonly PdfPage[]): ArtifactContent => ({
  kind: "pdf",
  // A data URL, unlike an object URL, needs nothing to free it.
  src: `data:application/pdf;base64,${btoa(buildPdf(title, pages))}`,
  pageCount: pages.length,
});
function textFile(mime: string, description: string, text: string): ArtifactContent {
  const blob = new Blob([text], { type: mime });
  return { kind: "file", mime, description, size: blob.size, load: async () => blob };
}

function firstDraft(content: ArtifactContent): ArtifactContent | null {
  if (content.kind === "markdown") {
    const lines = content.body.trimEnd().split("\n");
    return markdown(`${lines.slice(0, Math.ceil(lines.length * 0.6)).join("\n")}\n`);
  }
  if (content.kind === "csv") {
    const lines = content.text.trimEnd().split("\n");
    return lines.length > 3 ? csv(`${lines.slice(0, -2).join("\n")}\n`) : null;
  }
  return null;
}

function toArtifact(sample: Sample, nowMs: number): Artifact {
  const id = slug(sample.title);
  const draft = sample.history ? null : firstDraft(sample.content);
  const older: readonly SampleVersion[] =
    sample.history ??
    (draft
      ? [{ author: "Patrick", daysAgo: sample.daysAgo + 6, summary: "First draft", content: draft }]
      : []);
  const current: SampleVersion = {
    author: sample.author ?? (older.length ? "Fee" : "Patrick"),
    daysAgo: sample.daysAgo,
    summary: sample.change ?? (older.length ? "Edited" : "Created"),
    content: sample.content,
  };
  const all = [current, ...older];
  const versions = all.map((version, index): ArtifactVersion => ({
    id: `${id}-v${all.length - index}`,
    author: version.author,
    at: new Date(nowMs - version.daysAgo * DAY_MS).toISOString(),
    summary: version.summary,
    content: version.content,
  }));
  return {
    id,
    title: sample.title,
    folder: parseFolderPath(sample.folder),
    summary: sample.summary,
    versions: [versions[0]!, ...versions.slice(1)],
  };
}

const ITINERARY = `# The drive to Florida

Two days on the road, with an overnight in Savannah.

## Day one

1. **Head south.** Leave after breakfast. Lunch in Florence, South Carolina.
2. **Savannah, Georgia.** Check in at Perry Lane, then walk to the riverfront for dinner.

## Day two

3. **Coastal route.** Cross the state line and take A1A over Amelia Island.
4. **St. Augustine.** Arrive by late afternoon and walk the beach before dinner.

## Notes

- Fill up in Brunswick; gas is cheaper before the state line.
- Patrick checked the bridges: no closures on the coastal route this week.
- Fee wants an hour at Forsyth Park on the way out of Savannah.
`;

const ITINERARY_V2 = `# The drive to Florida

Two days on the road, with an overnight in Savannah.

## Day one

1. **Head south.** Leave after breakfast. Lunch in the Carolinas.
2. **Savannah, Georgia.** Check in, then walk to the riverfront for dinner.

## Day two

3. **Florida.** Cross the state line and take the coastal route.

## Notes

- Fill up before the state line.
`;

const ITINERARY_V1 = `# The drive to Florida

## Plan

1. Drive straight through on I-95, about eleven hours.
2. Stop for lunch somewhere in South Carolina.
`;

const PACKING = `# Packing checklist

Florida, two days of driving. Check things off as they go in the car.

## For the drive

- [ ] Phone chargers and the car adapter
- [ ] Sunglasses
- [x] Snacks and a cooler
- [ ] Travel mugs
- [ ] Paper map, in case the coast has no signal

## Overnight bag

- [ ] Toiletries
- [ ] One nice outfit for dinner in Savannah
- [ ] Swimsuits
- [ ] Book for the hotel
`;

const HOTELS = `# Overnight in Savannah

Three places Patrick found. All have parking; prices are for one night, Saturday.

| Hotel | Area | Price | Parking | Walk to river |
| --- | --- | --- | --- | --- |
| Perry Lane | Historic district | $289 | Valet, $38 | 8 min |
| The Alida | Riverfront | $319 | Valet, $42 | 1 min |
| Midtown Inn | Midtown | $164 | Free lot | 25 min |

## Notes

- **Perry Lane** has the rooftop bar and the quietest rooms. Fee's pick.
- **The Alida** is right on the water but the street gets loud on weekends.
- **Midtown** is the easy morning departure if we want an early start on day two.

We booked Perry Lane. Confirmation is in this folder.
`;

const TRIP_BUDGET = `Category,Estimate,Notes
Hotel,$289,"Perry Lane, one night"
Parking,$38,Valet overnight
Fuel,$96,"700 miles at 29 mpg"
Meals,$180,"Two lunches, two dinners"
Snacks,$25,Cooler and road stops
Tolls,$12,Coastal bridges
Activities,$60,"Castillo de San Marcos, tours"
`;

const ROUTE_MAP = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400">
  <rect width="640" height="400" fill="#eaf4f1"/>
  <path d="M640 0V400H452C470 352 446 318 462 276C478 232 450 190 470 150C488 112 470 64 496 30L520 0Z" fill="#9fd3cf"/>
  <path d="M640 0V400H500C512 352 492 318 506 276C520 232 494 190 512 150C528 112 512 64 536 30L560 0Z" fill="#7fc0bb"/>
  <path d="M96 52C150 110 238 120 300 160S402 232 430 276S452 352 470 372" fill="none" stroke="#2a6f6b" stroke-width="4" stroke-linecap="round" stroke-dasharray="2 10"/>
  <g font-family="Georgia, serif" fill="#1f3340">
    <circle cx="96" cy="52" r="7" fill="#1f3340"/>
    <text x="112" y="57" font-size="16">Home</text>
    <circle cx="232" cy="122" r="6" fill="#2a6f6b"/>
    <text x="246" y="118" font-size="14">Florence, SC</text>
    <circle cx="372" cy="210" r="9" fill="#f2a65a" stroke="#1f3340" stroke-width="2"/>
    <text x="250" y="232" font-size="18" font-weight="bold">Savannah</text>
    <circle cx="440" cy="296" r="6" fill="#2a6f6b"/>
    <text x="318" y="300" font-size="14">Amelia Island</text>
    <circle cx="470" cy="372" r="7" fill="#1f3340"/>
    <text x="340" y="378" font-size="16">St. Augustine</text>
  </g>
  <g font-family="system-ui, sans-serif" font-size="12" fill="#3d5a66">
    <text x="24" y="376">Day one · 460 mi</text>
    <text x="24" y="392">Day two · 240 mi</text>
  </g>
  <text x="560" y="200" font-family="Georgia, serif" font-style="italic" font-size="15" fill="#2a6f6b" transform="rotate(-80 560 200)">Atlantic Ocean</text>
</svg>
`;

const WAYPOINTS = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Patrick" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>Florida drive</name></metadata>
  <wpt lat="34.1954" lon="-79.7626"><name>Florence, SC</name><desc>Lunch stop</desc></wpt>
  <wpt lat="32.0758" lon="-81.0912"><name>Perry Lane Hotel</name><desc>Overnight</desc></wpt>
  <wpt lat="32.0809" lon="-81.0912"><name>Savannah riverfront</name><desc>Dinner walk</desc></wpt>
  <wpt lat="30.6697" lon="-81.4626"><name>Amelia Island</name><desc>Coastal route on A1A</desc></wpt>
  <wpt lat="29.8946" lon="-81.3145"><name>St. Augustine</name><desc>Arrival</desc></wpt>
</gpx>
`;

const ROUTER_JIG = [
  "0",
  "SECTION",
  "2",
  "ENTITIES",
  ...[
    [0, 0, 12, 0],
    [12, 0, 12, 8],
    [12, 8, 0, 8],
    [0, 8, 0, 0],
    [3, 2, 9, 2],
    [9, 2, 9, 6],
    [9, 6, 3, 6],
    [3, 6, 3, 2],
  ].flatMap(([x1, y1, x2, y2]) => [
    "0",
    "LINE",
    "8",
    "0",
    "10",
    `${x1}.0`,
    "20",
    `${y1}.0`,
    "11",
    `${x2}.0`,
    "21",
    `${y2}.0`,
  ]),
  "0",
  "ENDSEC",
  "0",
  "EOF",
  "",
].join("\n");

const WARRANTY_TEXT = [
  "Carrier Infinity 24 heat pump, installed March 2021 by Blue Ridge Comfort.",
  "Parts warranty: 10 years with registration (registered April 2021).",
  "Labor warranty: 2 years from install, through Blue Ridge Comfort.",
  "Annual maintenance is required to keep the parts warranty. Last service: October.",
];

async function warrantyDocx(): Promise<Blob> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  const paragraphs = ["HVAC warranty", ...WARRANTY_TEXT]
    .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
    .join("");
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}</w:body></w:document>`,
  );
  return zip.generateAsync({
    type: "blob",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
}

const SHOP_LAYOUT = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 340">
  <rect width="520" height="340" fill="#f6f3ee"/>
  <rect x="20" y="20" width="480" height="300" fill="none" stroke="#3b3a36" stroke-width="4"/>
  <g fill="#d9bf94" stroke="#7a5236" stroke-width="1.5">
    <rect x="40" y="40" width="200" height="60"/>
    <rect x="200" y="160" width="140" height="70"/>
    <rect x="400" y="40" width="80" height="80"/>
    <rect x="40" y="240" width="120" height="60"/>
  </g>
  <circle cx="440" cy="260" r="30" fill="#a7b89a" stroke="#4b5d43" stroke-width="1.5"/>
  <g font-family="system-ui, sans-serif" font-size="13" fill="#3b3a36" text-anchor="middle">
    <text x="140" y="75">Workbench</text>
    <text x="270" y="200">Table saw</text>
    <text x="440" y="85">Lumber rack</text>
    <text x="100" y="275">Router table</text>
    <text x="440" y="265">Dust collector</text>
  </g>
  <path d="M440 230V160H340" fill="none" stroke="#4b5d43" stroke-width="3" stroke-dasharray="6 5"/>
  <text x="30" y="335" font-family="system-ui, sans-serif" font-size="11" fill="#6b675f">Garage shop, 20 x 14 ft</text>
</svg>
`;

const OVERVIEW_SKETCH = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 280">
  <rect width="480" height="280" fill="#f1f4f8"/>
  <g fill="#fff" stroke="#6b7a90" stroke-width="1.5">
    <rect x="30" y="100" width="110" height="70" rx="10"/>
    <rect x="185" y="100" width="110" height="70" rx="10"/>
    <rect x="340" y="100" width="110" height="70" rx="10"/>
  </g>
  <g stroke="#6b7a90" stroke-width="2" marker-end="url(#arrow)">
    <path d="M140 135H180M295 135H335"/>
  </g>
  <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#6b7a90"/></marker></defs>
  <g font-family="system-ui, sans-serif" font-size="14" fill="#2c3644" text-anchor="middle">
    <text x="85" y="140">Ask</text>
    <text x="240" y="140">Make together</text>
    <text x="395" y="140">Keep and reuse</text>
  </g>
</svg>
`;

function familySamples(): readonly Sample[] {
  return [
    {
      title: "Drive itinerary",
      folder: "Travel / Florida trip",
      summary: "Two-day drive south with a Savannah riverfront dinner and the coastal route.",
      daysAgo: 2,
      author: "Fee",
      change: "Added Amelia Island and the Forsyth Park stop",
      content: markdown(ITINERARY),
      history: [
        {
          author: "Patrick",
          daysAgo: 7,
          summary: "Split the drive into two days with a night in Savannah",
          content: markdown(ITINERARY_V2),
        },
        {
          author: "Patrick",
          daysAgo: 14,
          summary: "First draft",
          content: markdown(ITINERARY_V1),
        },
      ],
    },
    {
      title: "Trip Companion",
      folder: "Travel / Florida trip",
      summary: "Interactive stop switcher, drive time and fuel calculator, and dinner picks.",
      daysAgo: 3,
      content: site("trip-companion", TRIP_COMPANION_FILES),
    },
    {
      title: "Packing checklist",
      folder: "Travel / Florida trip",
      summary: "What goes in the car and the overnight bag.",
      daysAgo: 3,
      content: markdown(PACKING),
    },
    {
      title: "Hotels",
      folder: "Travel / Florida trip",
      summary: "Savannah shortlist comparing Perry Lane, The Alida, and Midtown.",
      daysAgo: 4,
      content: markdown(HOTELS),
    },
    {
      title: "Trip budget.csv",
      folder: "Travel / Florida trip",
      summary: "Estimated costs for two, by category.",
      daysAgo: 4,
      content: csv(TRIP_BUDGET),
    },
    {
      title: "Hotel confirmation - Perry Lane.pdf",
      folder: "Travel / Florida trip",
      summary: "Booking confirmation, one night, king room with parking.",
      daysAgo: 5,
      author: "Fee",
      change: "Uploaded",
      content: pdf("Perry Lane Hotel confirmation", [
        {
          heading: "Reservation confirmed",
          lines: [
            "Perry Lane Hotel, a Luxury Collection Hotel",
            "256 East Perry Street, Savannah, Georgia 31401",
            "",
            "Confirmation number: 84213067",
            "Guest: Fee Moore",
            "Arrival: Saturday, 3:00 PM",
            "Departure: Sunday, 11:00 AM",
            "Room: Deluxe King, city view",
            "Guests: 2 adults",
          ],
        },
        {
          heading: "Charges",
          lines: [
            "Room rate, 1 night: $289.00",
            "Destination fee: $25.00",
            "Taxes: $45.12",
            "Valet parking, overnight: $38.00",
            "",
            "Estimated total: $397.12",
            "",
            "Payment is taken at check-in. The card on file holds the first night.",
          ],
        },
        {
          heading: "Policies",
          lines: [
            "Cancel free of charge until 48 hours before arrival.",
            "Later cancellations are charged one night.",
            "Pets up to 40 lb are welcome for a $100 fee.",
            "The rooftop bar opens at 4 PM; hotel guests skip the line.",
          ],
        },
      ]),
    },
    {
      title: "Savannah route map.svg",
      folder: "Travel / Florida trip",
      summary: "Route from home through Savannah to St. Augustine.",
      daysAgo: 5,
      content: svg(ROUTE_MAP),
    },
    {
      title: "Florida waypoints.gpx",
      folder: "Travel / Florida trip",
      summary: "Stops for the car's navigation, exported from the route.",
      daysAgo: 6,
      content: textFile(
        "application/gpx+xml",
        "GPS waypoints for the five stops. Open in a maps app or load into the car.",
        WAYPOINTS,
      ),
    },
    {
      title: "Lake house shortlist",
      folder: "Travel / Summer cabin",
      summary: "Three lake houses for the first week of July.",
      daysAgo: 12,
      content: markdown(`# Lake house shortlist

First week of July, sleeps six, dock required.

| House | Lake | Per night | Dock | Drive |
| --- | --- | --- | --- | --- |
| Pine Hollow | Lake Lure | $340 | Private | 2h 10m |
| The Boathouse | Lake James | $295 | Shared | 1h 45m |
| Cedar Point | Lake Keowee | $410 | Private, lift | 2h 30m |

## Thoughts

- **Pine Hollow** has the screened porch the kids loved last year.
- **The Boathouse** is cheapest, but the shared dock fills up on weekends.
- **Cedar Point** has a boat lift, so the rental can stay in the water.
`),
    },
    {
      title: "Boat rental quotes.csv",
      folder: "Travel / Summer cabin",
      summary: "Pontoon and kayak quotes from three marinas.",
      daysAgo: 13,
      content: csv(`Marina,Boat,Days,Price,Deposit
Lake Lure Marina,Pontoon 22 ft,3,$975,$300
Lake Lure Marina,Kayak x2,3,$180,$50
Mountain Harbor,Pontoon 24 ft,3,"$1,140",$400
Mountain Harbor,Paddleboard,3,$120,$50
Keowee Rentals,Pontoon 20 ft,3,$870,$250
`),
    },
    {
      title: "Cabin packing list",
      folder: "Travel / Summer cabin",
      summary: "Lake gear, groceries, and the things we always forget.",
      daysAgo: 14,
      content: markdown(`# Cabin packing list

## Lake

- [ ] Life jackets for the kids
- [ ] Sunscreen and bug spray
- [ ] Towels, the old ones
- [ ] Fishing poles and tackle box

## Kitchen

- [ ] Coffee and the pour-over
- [ ] Cast iron pan
- [ ] Marshmallows and skewers

## Always forgotten

- [ ] Phone chargers
- [ ] Board games
`),
    },
    {
      title: "Driving directions.pdf",
      folder: "Travel / Summer cabin",
      summary: "Printed directions for the last stretch without signal.",
      daysAgo: 15,
      content: pdf("Driving directions to Pine Hollow", [
        {
          heading: "To Pine Hollow, Lake Lure",
          lines: [
            "Total: 128 miles, about 2 hours 10 minutes.",
            "",
            "1. Take I-40 West for 74 miles.",
            "2. Exit 85 onto US-221 South toward Marion.",
            "3. After 18 miles, turn left onto NC-9 South.",
            "4. Continue 11 miles to Lake Lure.",
          ],
        },
        {
          heading: "Last stretch (no signal)",
          lines: [
            "5. Pass the marina on your right and the fire station on your left.",
            "6. Turn right onto Buffalo Creek Road just after the white church.",
            "7. Go 2.4 miles. The gravel drive is at the green mailbox, number 412.",
            "8. Gate code: 2468. Park by the shed, not on the grass.",
          ],
        },
      ]),
    },
    {
      title: "Weekend away",
      folder: "Travel / Weekend ideas",
      summary: "A few easy weekends within three hours.",
      daysAgo: 22,
      content: markdown(`# Weekend away

A few ideas for a weekend without the kids.

1. **Asheville.** Walk the River Arts District, dinner downtown, Biltmore if it rains.
2. **Charleston.** Old town on foot, a café on the square, an afternoon at the beach.
3. **Hot Springs.** Cabin with a soaking tub, the Appalachian Trail out the back door.

Leave Friday afternoon so the drive is done before dark.
`),
    },
    {
      title: "Blue Ridge trails",
      folder: "Travel / Weekend ideas",
      summary: "Day hikes off the parkway, sorted by effort.",
      daysAgo: 24,
      content: markdown(`# Blue Ridge trails

| Trail | Miles | Climb | Why |
| --- | --- | --- | --- |
| Craggy Gardens | 1.4 | Easy | Rhododendron tunnels in June |
| Graveyard Fields | 3.2 | Moderate | Two waterfalls and blueberries |
| Black Balsam Knob | 4.5 | Moderate | Open balds, huge views |
| Mount Mitchell | 11.2 | Hard | Highest peak in the East |

Start early on weekends; the Graveyard Fields lot fills by 9.
`),
    },
    {
      title: "Kitchen Layout Planner",
      folder: "Household / Renovation",
      summary: "Interactive island width, cabinet finish, and budget calculator.",
      daysAgo: 9,
      content: site("kitchen-layout", KITCHEN_PLANNER_FILES),
    },
    {
      title: "Home projects",
      folder: "Household / Renovation",
      summary: "What we are fixing this winter, in order.",
      daysAgo: 10,
      content: markdown(`# Home projects

This winter, in the order we want to do them.

## Next up

1. **Kitchen.** Replace the cabinet handles and the faucet. Planner is in this folder.
2. **Hall bath.** Re-caulk the tub and swap the vanity light.
3. **Garden.** Pick out herbs for spring and build the raised bed.

## Waiting on

- Contractor estimate for the island (received, see the PDF).
- Paint samples for the dining room: Sage, Fog, and Linen.
`),
    },
    {
      title: "Cabinet hardware comparison.csv",
      folder: "Household / Renovation",
      summary: "Pulls and knobs compared by finish and price per piece.",
      daysAgo: 11,
      content: csv(`Style,Finish,Size,Price each,Pieces,Subtotal
Bar pull,Brushed brass,5 in,$11.50,18,$207.00
Bar pull,Matte black,5 in,$9.25,18,$166.50
Cup pull,Aged bronze,3 in,$13.75,8,$110.00
Round knob,Brushed brass,1.25 in,$6.40,10,$64.00
Edge pull,Satin nickel,4 in,$8.10,8,$64.80
`),
    },
    {
      title: "Contractor estimate.pdf",
      folder: "Household / Renovation",
      summary: "Island, cabinets, and install from Hill Country Builders.",
      daysAgo: 16,
      author: "Fee",
      change: "Uploaded",
      content: pdf("Hill Country Builders estimate", [
        {
          heading: "Estimate #2291",
          lines: [
            "Hill Country Builders",
            "Prepared for: Fee and Patrick Moore",
            "Scope: kitchen island and cabinet refresh",
            "",
            "Valid for 30 days.",
          ],
        },
        {
          heading: "Line items",
          lines: [
            "Demolition and haul-away: $1,200",
            "Island base, 60 in, white oak: $3,480",
            "Quartz top, 3 cm, eased edge: $2,650",
            "Cabinet doors, refinish 22 ft: $4,100",
            "Electrical, two outlets in island: $780",
            "Install and finish carpentry: $3,800",
            "",
            "Total: $16,010",
          ],
        },
      ]),
    },
    {
      title: "Before we leave",
      folder: "Household / Maintenance",
      summary: "House checklist before any trip longer than two nights.",
      daysAgo: 8,
      content: markdown(`# Before we leave

## Inside

- [ ] Water the plants
- [ ] Set the thermostat to 80
- [ ] Unplug the coffee maker
- [ ] Take out the trash

## Outside

- [ ] Lock the back door and the shed
- [ ] Pause the mail
- [ ] Ask the Hendersons to watch the porch
`),
    },
    {
      title: "Seasonal maintenance schedule",
      folder: "Household / Maintenance",
      summary: "What to check each season and who to call.",
      daysAgo: 30,
      content: markdown(`# Seasonal maintenance schedule

| Season | Task | Who |
| --- | --- | --- |
| Spring | Service the heat pump | Blue Ridge Comfort |
| Spring | Clean the gutters | Patrick |
| Summer | Reseal the deck | Patrick and Fee |
| Fall | Replace HVAC filter | Patrick |
| Fall | Flush the water heater | Patrick |
| Winter | Check the smoke alarms | Fee |

The heat pump service keeps the parts warranty valid. See the warranty file.
`),
    },
    {
      title: "HVAC warranty.docx",
      folder: "Household / Maintenance",
      summary: "Heat pump parts and labor warranty from the installer.",
      daysAgo: 45,
      author: "Fee",
      change: "Uploaded",
      content: {
        kind: "file",
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        description: WARRANTY_TEXT.join(" "),
        size: null,
        load: warrantyDocx,
      },
    },
    {
      title: "Deductions checklist",
      folder: "Finance / 2026 Taxes",
      summary: "Documents to gather before the appointment.",
      daysAgo: 18,
      content: markdown(`# Deductions checklist

Appointment with Dana on February 12.

- [x] Mortgage interest statement (1098)
- [ ] Property tax statement
- [ ] Charitable receipts, see the CSV
- [ ] Childcare receipts
- [ ] HSA contributions
- [ ] Home office measurements
`),
    },
    {
      title: "Charitable receipts 2026.csv",
      folder: "Finance / 2026 Taxes",
      summary: "Donations by date and organization.",
      daysAgo: 19,
      content: csv(`Date,Organization,Method,Amount
2026-01-14,Food Bank of the Carolinas,Card,$150.00
2026-03-02,Public radio,Card,$120.00
2026-05-20,School fun run,Check,$75.00
2026-08-09,Habitat for Humanity,Card,$250.00
2026-11-28,Animal shelter,Goods,$90.00
2026-12-15,Food Bank of the Carolinas,Card,$200.00
`),
    },
    {
      title: "Property tax statement.pdf",
      folder: "Finance / 2026 Taxes",
      summary: "County statement for 2026 with payment record.",
      daysAgo: 20,
      author: "Fee",
      change: "Uploaded",
      content: pdf("County property tax statement 2026", [
        {
          heading: "2026 Property tax statement",
          lines: [
            "Parcel: 0921-44-1873",
            "Assessed value: $412,600",
            "",
            "County: $2,186.78",
            "City: $1,402.84",
            "Fire district: $206.30",
            "",
            "Total due: $3,795.92",
            "Paid in full on November 30. Receipt 55120.",
          ],
        },
      ]),
    },
    {
      title: "Q4 household spend.csv",
      folder: "Finance / Budgets",
      summary: "October through December spending by category.",
      daysAgo: 6,
      content: csv(`Category,October,November,December
Groceries,$812,$790,$945
Dining out,$214,$188,$320
Utilities,$238,$251,$289
Kids activities,$160,$160,$95
Gifts,$40,$85,$610
Gas,$172,$158,$201
`),
    },
    {
      title: "Subscriptions audit",
      folder: "Finance / Budgets",
      summary: "Every subscription, what it costs, and what to cancel.",
      daysAgo: 21,
      content: markdown(`# Subscriptions audit

| Service | Monthly | Keep? |
| --- | --- | --- |
| Streaming bundle | $22.99 | Keep |
| Music family plan | $16.99 | Keep |
| Cloud storage 2 TB | $9.99 | Keep |
| Meal kit | $71.94 | Cancel |
| Fitness app | $14.99 | Pause until spring |
| News | $8.00 | Keep |

Cancelling the meal kit and pausing fitness saves **$86.93 a month**.
`),
    },
    {
      title: "Annual checkups & notes",
      folder: "Health",
      summary: "Appointments for the year and what each doctor said.",
      daysAgo: 25,
      content: markdown(`# Annual checkups & notes

## Scheduled

- **Fee:** physical in March, dentist in April.
- **Patrick:** physical in May, eye exam in June.
- **Kids:** well visits in August before school.

## Notes from last year

- Dr. Shah wants Patrick's blood pressure rechecked in six months.
- The pediatrician said the peanut allergy plan still stands; the action card is in this folder.
`),
    },
    {
      title: "Allergy action card.pdf",
      folder: "Health",
      summary: "One-page peanut allergy plan for school and sitters.",
      daysAgo: 40,
      content: pdf("Allergy action card", [
        {
          heading: "Peanut allergy action plan",
          lines: [
            "Child: Mia Moore     Weight: 52 lb",
            "Allergy: peanuts and tree nuts",
            "",
            "Mild symptoms (itchy mouth, a few hives):",
            "  Give 10 ml antihistamine. Stay with her and watch closely.",
            "",
            "Severe symptoms (trouble breathing, swelling, repeated vomiting):",
            "  1. Inject epinephrine in the outer thigh right away.",
            "  2. Call 911.",
            "  3. Call Fee: (828) 555-0142, then Patrick: (828) 555-0187.",
          ],
        },
      ]),
    },
    {
      title: "Family recipes",
      folder: "Kitchen",
      summary: "Favorites the kids actually eat.",
      daysAgo: 35,
      content: markdown(`# Family recipes

## Sunday pancakes

Buttermilk and blueberries. Rest the batter ten minutes; it makes them fluffier.

## Lemon pasta

Spaghetti, butter, lemon zest, parmesan, and a handful of fresh herbs.

## Grandma's chili

Two kinds of beans, cinnamon, and a square of dark chocolate at the end.
`),
    },
    {
      title: "Weeknight meal rotation",
      folder: "Kitchen",
      summary: "Two weeks of dinners under 40 minutes.",
      daysAgo: 7,
      content: markdown(`# Weeknight meal rotation

| Day | Week A | Week B |
| --- | --- | --- |
| Monday | Lemon pasta | Sheet pan chicken |
| Tuesday | Tacos | Fried rice |
| Wednesday | Grain bowls | Chili |
| Thursday | Salmon and rice | Breakfast for dinner |
| Friday | Pizza night | Pizza night |

Shopping happens Sunday; the list follows the rotation.
`),
    },
  ];
}

function workshopSamples(): readonly Sample[] {
  return [
    {
      title: "Workbench joinery plan",
      folder: "Bench build",
      summary: "Drawbore mortise and tenon base with a laminated top.",
      daysAgo: 3,
      content: markdown(`# Workbench joinery plan

A Roubo-style bench, 60 x 22 in, in white oak.

## Base

- Legs are 3.5 in square, laminated from two 8/4 boards.
- Long stretchers join the legs with **drawbored mortise and tenons**.
- Short stretchers are bridle joints so the base can come apart.

## Top

- [ ] Mill four slats to 2.75 in
- [ ] Glue up in two halves to fit the planer
- [ ] Flatten with the router sled
- [ ] Cut the dog holes on 4 in centers
`),
    },
    {
      title: "Cut list optimizer",
      folder: "Bench build",
      summary: "Packs the bench parts onto boards and shows the offcuts.",
      daysAgo: 4,
      content: site("cut-list", CUT_LIST_FILES),
    },
    {
      title: "Lumber price sheet.csv",
      folder: "Bench build",
      summary: "Board foot prices from two yards.",
      daysAgo: 6,
      content: csv(`Species,Thickness,Yard,Price per bf,Board feet,Cost
White oak,8/4,Hardwood Supply,$9.80,42,$411.60
White oak,8/4,Mill Direct,$8.95,42,$375.90
Hard maple,8/4,Hardwood Supply,$7.40,42,$310.80
Ash,8/4,Mill Direct,$6.15,42,$258.30
`),
    },
    {
      title: "Shop layout.svg",
      folder: "Shop",
      summary: "Garage shop plan with the dust collection run.",
      daysAgo: 20,
      content: svg(SHOP_LAYOUT),
    },
    {
      title: "Dust collector manual.pdf",
      folder: "Shop",
      summary: "Setup and filter care for the 1.5 HP collector.",
      daysAgo: 60,
      content: pdf("Dust collector manual", [
        {
          heading: "Setup",
          lines: [
            "1. Mount the motor on the base with the four supplied bolts.",
            "2. Attach the impeller housing and tighten the clamp ring.",
            "3. Fit the filter canister and the collection bag.",
            "4. Plug into a dedicated 20 A circuit.",
          ],
        },
        {
          heading: "Filter care",
          lines: [
            "Turn the paddle handle ten times after every session.",
            "Empty the bag when it is two thirds full.",
            "Blow out the canister with compressed air every three months.",
          ],
        },
      ]),
    },
    {
      title: "Router jig template.dxf",
      folder: "Shop",
      summary: "Mortising jig outline for the CNC, in inches.",
      daysAgo: 9,
      content: textFile(
        "image/vnd.dxf",
        "A 12 x 8 in mortising jig with a 6 x 4 in window. Open in a CAD or CNC program.",
        ROUTER_JIG,
      ),
    },
  ];
}

function starterSamples(): readonly Sample[] {
  return [
    {
      title: "Start here",
      folder: "",
      summary: "What this library is for.",
      daysAgo: 1,
      content: markdown(`# Start here

This is the project's library: the things you and your agents make together.

- Notes, plans, and checklists you want to come back to.
- Tables and files your agent produced.
- Small interactive pages, kept as one thing.

Attach something to a thread to keep it close to that conversation.
`),
    },
    {
      title: "Project checklist",
      folder: "Planning",
      summary: "A first checklist to get going.",
      daysAgo: 2,
      content: markdown(`# Project checklist

- [ ] Write down the goal in one sentence
- [ ] List what is already decided
- [ ] Name the first thing to make
`),
    },
    {
      title: "Decisions log.csv",
      folder: "Planning",
      summary: "What was decided, when, and why.",
      daysAgo: 4,
      content: csv(`Date,Decision,Why
2026-12-01,Start with a small prototype,Learn before building more
2026-12-08,Keep notes in the library,Easy to find later
2026-12-15,Review every Friday,Keeps the plan honest
`),
    },
    {
      title: "Overview sketch.svg",
      folder: "",
      summary: "How work moves from asking to keeping.",
      daysAgo: 5,
      content: svg(OVERVIEW_SKETCH),
    },
  ];
}

type Collection = "family" | "workshop" | "starter";

function collectionFor(projectName: string): Collection {
  const name = projectName.trim().toLowerCase();
  if (name === "family") return "family";
  if (name === "workshop") return "workshop";
  return "starter";
}

const SAMPLES: Readonly<Record<Collection, () => readonly Sample[]>> = {
  family: familySamples,
  workshop: workshopSamples,
  starter: starterSamples,
};

export function sampleLibrary(projectName: string, nowMs: number): readonly Artifact[] {
  return SAMPLES[collectionFor(projectName)]().map((sample) => toArtifact(sample, nowMs));
}

const SAMPLE_AGENT_THREAD = /patrick|florida/i;

/** Family threads with Patrick, where the sample plays his side of the chat. */
export function isSampleAgentThread(projectName: string, threadTitle: string): boolean {
  return collectionFor(projectName) === "family" && SAMPLE_AGENT_THREAD.test(threadTitle);
}

/** The artifacts a thread starts with, from words in its title. */
export function seededAttachments(projectName: string, threadTitle: string): readonly string[] {
  const titles = (() => {
    switch (collectionFor(projectName)) {
      case "workshop":
        return ["Workbench joinery plan", "Cut list optimizer"];
      case "starter":
        return [];
      case "family":
        if (SAMPLE_AGENT_THREAD.test(threadTitle))
          return ["Drive itinerary", "Trip Companion", "Packing checklist"];
        if (/savannah|hotel/i.test(threadTitle)) return ["Hotels", "Trip budget.csv"];
        if (/kitchen|renovation/i.test(threadTitle))
          return ["Kitchen Layout Planner", "Home projects"];
        return [];
    }
  })();
  return titles.map(slug);
}

/** Threads the sample says exist elsewhere in the project, so sharing shows. */
export function samplePeerThreads(projectName: string): readonly string[] {
  switch (collectionFor(projectName)) {
    case "family":
      return ["Savannah hotel options", "Florida weather check", "Kitchen renovation ideas"];
    case "workshop":
      return ["Bench build log"];
    case "starter":
      return [];
  }
}
