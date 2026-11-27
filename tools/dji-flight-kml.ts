// Convert decoded DJI flight records to KML tracks with time and orientation.
//
//   node tools dji-flight-kml [--out-dir dir] <decoded.json>...
//
// Input is dji-log-parser's normalized JSON (`dji-log --output X.json X.txt`).
// Its own --kml export is a plain LineString with no times or orientation, and
// keeps the frames recorded before a GPS fix and home point (altitude 0).
//
// Each KML has:
// - a gx:Track for the whole flight: <when> (UTC), gx:coord, gx:angles
//   (aircraft heading, pitch as tilt, roll), and per-point data in
//   gx:SimpleArrayData (height above takeoff, gimbal angles, speeds, GPS
//   satellites, whether the camera was recording)
// - a gx:Track for each recording stretch (camera.isVideo)
// - the takeoff point, and the aircraft and serials in ExtendedData
//
// Altitude is altitudeMode absolute: DJI's osd.altitude, which is the takeoff
// point's altitude plus the barometric height above takeoff. DJI doesn't
// document the takeoff altitude's reference; it's most likely above sea level,
// which is what KML's absolute mode means.
import fs from 'fs';
import path from 'path';

type Frame = {
  custom: { dateTime: string };
  osd: {
    latitude: number;
    longitude: number;
    height: number;
    altitude: number;
    xSpeed: number;
    ySpeed: number;
    zSpeed: number;
    pitch: number;
    roll: number;
    yaw: number;
    gpsNum: number;
    gpsLevel: number;
  };
  gimbal: { pitch: number; roll: number; yaw: number };
  camera: { isPhoto: boolean; isVideo: boolean };
  home: {
    latitude: number;
    longitude: number;
    altitude: number;
    isHomeRecord: boolean;
  };
};

type Decoded = {
  version: number;
  details: Record<string, unknown>;
  frames: Frame[];
};

type Args = { _: (string | number)[]; 'out-dir'?: string };

const esc = (s: unknown) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const num = (n: number, digits: number) =>
  Number.isFinite(n) ? n.toFixed(digits) : '0';

// DJI yaw is -180..180, clockwise from north; KML heading is 0..360
const heading = (yaw: number) => (((yaw % 360) + 360) % 360).toFixed(1);

// frames worth plotting: a real time, a position, and a home point
function usable(frames: Frame[]) {
  const out: Frame[] = [];
  let last = 0;
  for (const f of frames) {
    const t = Date.parse(f.custom?.dateTime);
    if (!(t > Date.UTC(2000, 0, 1))) continue; // 1970 before the clock is set
    if (!f.osd?.latitude && !f.osd?.longitude) continue;
    if (!f.home?.isHomeRecord) continue; // altitude is 0 until then
    if (t <= last) continue; // gx:Track needs increasing times
    last = t;
    out.push(f);
  }
  return out;
}

// per-point values carried alongside each gx:Track
const FIELDS: [
  name: string,
  type: string,
  label: string,
  get: (f: Frame) => string,
][] = [
  ['height', 'float', 'Height above takeoff (m)', (f) => num(f.osd.height, 1)],
  [
    'hSpeed',
    'float',
    'Horizontal speed (m/s)',
    (f) => num(Math.hypot(f.osd.xSpeed, f.osd.ySpeed), 1),
  ],
  ['vSpeed', 'float', 'Vertical speed (m/s)', (f) => num(f.osd.zSpeed, 1)],
  [
    'gimbalPitch',
    'float',
    'Gimbal pitch (deg)',
    (f) => num(f.gimbal?.pitch, 1),
  ],
  [
    'gimbalYaw',
    'float',
    'Gimbal heading (deg)',
    (f) => heading(f.gimbal?.yaw ?? 0),
  ],
  ['gpsNum', 'int', 'GPS satellites', (f) => String(f.osd.gpsNum ?? 0)],
  [
    'recording',
    'bool',
    'Recording video',
    (f) => (f.camera?.isVideo ? '1' : '0'),
  ],
];

function track(frames: Frame[], indent: string) {
  const i2 = indent + '  ';
  const lines = [
    `${indent}<gx:Track>`,
    `${i2}<altitudeMode>absolute</altitudeMode>`,
  ];
  for (const f of frames)
    lines.push(
      `${i2}<when>${new Date(f.custom.dateTime).toISOString()}</when>`
    );
  for (const f of frames) {
    lines.push(
      `${i2}<gx:coord>${num(f.osd.longitude, 7)} ${num(f.osd.latitude, 7)} ${num(f.osd.altitude, 2)}</gx:coord>`
    );
  }
  for (const f of frames) {
    lines.push(
      `${i2}<gx:angles>${heading(f.osd.yaw)} ${num(f.osd.pitch, 1)} ${num(f.osd.roll, 1)}</gx:angles>`
    );
  }
  lines.push(`${i2}<ExtendedData>`, `${i2}  <SchemaData schemaUrl="#frame">`);
  for (const [name, , , get] of FIELDS) {
    lines.push(`${i2}    <gx:SimpleArrayData name="${name}">`);
    for (const f of frames)
      lines.push(`${i2}      <gx:value>${get(f)}</gx:value>`);
    lines.push(`${i2}    </gx:SimpleArrayData>`);
  }
  lines.push(
    `${i2}  </SchemaData>`,
    `${i2}</ExtendedData>`,
    `${indent}</gx:Track>`
  );
  return lines.join('\n');
}

// consecutive stretches with the camera recording
function recordings(frames: Frame[]) {
  const out: Frame[][] = [];
  let cur: Frame[] | null = null;
  for (const f of frames) {
    if (f.camera?.isVideo) (cur ??= []).push(f);
    else if (cur) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return out.filter((r) => r.length > 1);
}

const seconds = (frames: Frame[]) =>
  (Date.parse(frames[frames.length - 1].custom.dateTime) -
    Date.parse(frames[0].custom.dateTime)) /
  1000;

export function toKml(decoded: Decoded, title: string) {
  const frames = usable(decoded.frames);
  if (frames.length < 2) throw new Error('fewer than two usable frames');
  const d = decoded.details;
  const home = frames[0].home;
  const recs = recordings(frames);

  const data: [string, unknown][] = [
    ['aircraftName', d.aircraftName],
    ['aircraftSn', d.aircraftSn],
    ['cameraSn', d.cameraSn],
    ['rcSn', d.rcSn],
    ['appVersion', `${d.appPlatform ?? ''} ${d.appVersion ?? ''}`.trim()],
    ['logVersion', decoded.version],
    ['start', frames[0].custom.dateTime],
    ['end', frames[frames.length - 1].custom.dateTime],
    [
      'takeoffAltitude',
      `${num(home.altitude, 2)} m (DJI home altitude; reference undocumented, most likely above sea level)`,
    ],
    ['maxHeight', `${d.maxHeight} m above takeoff`],
    // DJI's totalDistance is already in km
    ['totalDistance', `${num(Number(d.totalDistance), 2)} km`],
    ['framesKept', `${frames.length} of ${decoded.frames.length}`],
  ];

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
<Document>
  <name>${esc(title)}</name>
  <Schema id="frame">
${FIELDS.map(([name, type, label]) => `    <gx:SimpleArrayField name="${name}" type="${type}"><displayName>${esc(label)}</displayName></gx:SimpleArrayField>`).join('\n')}
  </Schema>
  <Style id="flight"><LineStyle><color>ffff8c00</color><width>3</width></LineStyle><IconStyle><Icon><href>http://maps.google.com/mapfiles/kml/shapes/airports.png</href></Icon></IconStyle></Style>
  <Style id="recording"><LineStyle><color>ff0000ff</color><width>5</width></LineStyle></Style>
  <ExtendedData>
${data.map(([k, v]) => `    <Data name="${k}"><value>${esc(v)}</value></Data>`).join('\n')}
  </ExtendedData>
  <Placemark>
    <name>Takeoff</name>
    <Point><coordinates>${num(home.longitude, 7)},${num(home.latitude, 7)},${num(home.altitude, 2)}</coordinates></Point>
  </Placemark>
  <Placemark>
    <name>Flight (${Math.round(seconds(frames) / 60)} min)</name>
    <styleUrl>#flight</styleUrl>
${track(frames, '    ')}
  </Placemark>
  <Folder>
    <name>Recordings (${recs.length})</name>
${recs
  .map(
    (r, i) => `    <Placemark>
      <name>Recording ${i + 1} (${num(seconds(r), 1)} s)</name>
      <styleUrl>#recording</styleUrl>
${track(r, '      ')}
    </Placemark>`
  )
  .join('\n')}
  </Folder>
</Document>
</kml>
`;
}

export default function (argv: Args) {
  const files = argv._.map(String).filter(Boolean);
  if (!files.length) {
    throw new Error('usage: dji-flight-kml [--out-dir dir] <decoded.json>...');
  }
  for (const file of files) {
    const decoded: Decoded = JSON.parse(fs.readFileSync(file, 'utf8'));
    const title = path.basename(file, '.json');
    const outDir = argv['out-dir'] ?? path.dirname(file);
    const out = path.join(outDir, `${title}.kml`);
    try {
      fs.writeFileSync(out, toKml(decoded, title));
      console.log(`wrote ${out}`);
    } catch (e) {
      console.log(`skipped ${file}: ${(e as Error).message}`);
    }
  }
}
