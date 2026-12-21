// Insta360 metadata: the trailer at the end of .insv and .lrv files.
//
// The layout comes from ExifTool's ProcessInsta360 (QuickTimeStream.pl) and
// from X6 files. The file is an MP4 (ftyp, free, mdat, moov, an XMP uuid)
// followed by zero padding up to a 4 KiB boundary and an 'inst' box that holds
// the trailer. The trailer ends with a 78-byte footer:
//
//   0   u16 id, u32 length of the last record (id 0: the directory table)
//   38  u32 trailer length (from the trailer's start to the end of the file)
//   42  u32 trailer version
//   46  32-byte magic "8db42d694ccc418790edff439fe026bf"
//
// The directory table lists every record as 10-byte entries (u16 id, u32 size,
// u32 offset from the trailer's start), little endian. Each record is followed
// by its own 6-byte footer (u16 id, u32 size) whose id is the ExifTool one
// (0x101, 0x700, ...); the table's ids are those shifted right by 8.
//
// Records used here:
//   0x101  camera info, protobuf (field numbers below)
//   0x700  GPS: 53-byte rows (u32 unix time, u32 ?, u16 ms, 'A'/'V', f64 lat,
//          'N'/'S', f64 lon, 'E'/'W', f64 speed, f64 track, f64 altitude)
import { FileReader, ScanError } from './mp4-scan';

const MAGIC = '8db42d694ccc418790edff439fe026bf';
const FOOTER = 78;
// the 'inst' box header and 10 bytes before the trailer proper
const INST_HEADER = 18;
const INFO = 0x101;
const GPS = 0x700;
const GPS_ROW = 53;
// the info record is ~1.5 KB; GPS ~1 MB for a 30-minute chapter
const MAX_INFO = 64 * 1024;
const MAX_GPS = 16 * 1024 * 1024;

export type Insta360Record = { id: number; size: number; offset: number };

export type Insta360Gps = {
  rows: number;
  // rows with a fix ('A'); the others are 'V' (void)
  valid: number;
  // the first and last rows, any fix
  first: string | null;
  last: string | null;
  // the first valid row at or after the file's start (info.startUtc): the
  // rows of a later segment begin ~30s before it starts
  atStart: { utc: string; lat: number; lon: number; alt: number } | null;
};

export type Insta360Info = {
  // 0x101 field 1, 2, 3
  serial: string | null;
  model: string | null;
  firmware: string | null;
  // field 7: local wall time as YYYYMMDDhhmmss, no zone (the filename's time)
  localStart: string | null;
  // field 36: the camera's UTC start in ms (finer than mvhd)
  startUtc: string | null;
  // field 93: duration in ms
  durationMs: number | null;
  // field 40: frames
  frames: number | null;
  // field 24: a camera counter in µs (uptime?); a chapter's and its proxy's
  // agree, and it advances by the duration between segments
  counterUs: number | null;
  // field 26: the recording this file belongs to. 3: the camera path of the
  // recording's first segment (a VID file); 2: 2 × (segment − 1), plus 1 in a
  // proxy (LRV)
  segment: { first: string; code: number } | null;
};

export type Insta360Trailer = {
  version: number;
  length: number;
  // where the 'inst' box starts: the end of the MP4 boxes and their padding
  instOffset: number;
  // ExifTool ids, in table order
  records: number[];
  info: Insta360Info | null;
  gps: Insta360Gps | null;
};

function varint(b: Buffer, p: number): [number, number] {
  let v = 0;
  let mul = 1;
  for (;;) {
    if (p >= b.length) throw new ScanError('Insta360 info: varint overruns');
    const c = b[p++];
    v += (c & 0x7f) * mul;
    mul *= 128;
    if (c < 0x80) return [v, p];
  }
}

// one level of protobuf: field number → value (number, string or bytes); the
// first occurrence wins
function protobuf(b: Buffer): Map<number, number | Buffer> {
  const out = new Map<number, number | Buffer>();
  let p = 0;
  while (p < b.length) {
    const [key, q] = varint(b, p);
    p = q;
    const field = Math.floor(key / 8);
    const wire = key & 7;
    let v: number | Buffer;
    if (wire === 0) {
      [v, p] = varint(b, p);
    } else if (wire === 1) {
      v = b.subarray(p, p + 8);
      p += 8;
    } else if (wire === 5) {
      v = b.subarray(p, p + 4);
      p += 4;
    } else if (wire === 2) {
      const [n, q2] = varint(b, p);
      v = b.subarray(q2, q2 + n);
      p = q2 + n;
    } else {
      throw new ScanError(`Insta360 info: wire type ${wire}`);
    }
    if (p > b.length) throw new ScanError('Insta360 info: field overruns');
    if (!out.has(field)) out.set(field, v);
  }
  return out;
}

const str = (v: number | Buffer | undefined) =>
  Buffer.isBuffer(v) ? v.toString('utf8') : null;
const num = (v: number | Buffer | undefined) =>
  typeof v === 'number' ? v : null;

function parseInfo(b: Buffer): Insta360Info {
  const f = protobuf(b);
  const seg = f.get(26);
  let segment: Insta360Info['segment'] = null;
  if (Buffer.isBuffer(seg)) {
    const s = protobuf(seg);
    const first = str(s.get(3));
    if (first !== null) segment = { first, code: num(s.get(2)) ?? 0 };
  }
  const local = num(f.get(7));
  const ms = num(f.get(36));
  return {
    serial: str(f.get(1)),
    model: str(f.get(2)),
    firmware: str(f.get(3)),
    localStart: local === null ? null : String(local),
    startUtc: ms === null ? null : new Date(ms).toISOString(),
    durationMs: num(f.get(93)),
    frames: num(f.get(40)),
    counterUs: num(f.get(24)),
    segment,
  };
}

function parseGps(b: Buffer, startUtc: string | null): Insta360Gps {
  const rows = Math.floor(b.length / GPS_ROW);
  const startMs = startUtc ? Date.parse(startUtc) : -Infinity;
  const gps: Insta360Gps = {
    rows,
    valid: 0,
    first: null,
    last: null,
    atStart: null,
  };
  for (let i = 0; i < rows; i++) {
    const o = i * GPS_ROW;
    const ms = b.readUInt32LE(o) * 1000 + b.readUInt16LE(o + 8);
    const utc = new Date(ms).toISOString();
    if (i === 0) gps.first = utc;
    gps.last = utc;
    if (b[o + 10] !== 0x41) continue; // 'A'
    gps.valid++;
    if (!gps.atStart && ms >= startMs) {
      const ns = String.fromCharCode(b[o + 19]);
      const ew = String.fromCharCode(b[o + 28]);
      const lat = Math.abs(b.readDoubleLE(o + 11));
      const lon = Math.abs(b.readDoubleLE(o + 20));
      gps.atStart = {
        utc,
        lat: ns === 'S' ? -lat : lat,
        lon: ew === 'E' ? lon : -lon,
        alt: b.readDoubleLE(o + 45),
      };
    }
  }
  return gps;
}

// null when the file has no Insta360 footer
export function readInsta360Trailer(r: FileReader): Insta360Trailer | null {
  if (r.size < FOOTER) return null;
  const foot = r.read(r.size - FOOTER, FOOTER);
  if (foot.toString('latin1', FOOTER - 32) !== MAGIC) return null;
  const length = foot.readUInt32LE(38);
  const version = foot.readUInt32LE(42);
  const start = r.size - length;
  const instOffset = start - INST_HEADER;
  if (length > r.size || instOffset < 0)
    throw new ScanError(`Insta360 trailer length ${length} is too large`);
  const inst = r.read(instOffset, 8);
  if (
    inst.toString('latin1', 4, 8) !== 'inst' ||
    inst.readUInt32BE(0) !== r.size - instOffset
  ) {
    throw new ScanError(
      `Insta360 trailer not in an 'inst' box (${inst.toString('hex')} at ${instOffset})`
    );
  }
  const tableId = foot.readUInt16LE(0);
  const tableSize = foot.readUInt32LE(2);
  if (tableId !== 0 || !tableSize)
    throw new ScanError(
      `Insta360 trailer ends with record 0x${tableId.toString(16)}, not a directory table`
    );
  const table = r.read(r.size - FOOTER - tableSize, tableSize);
  const entries: Insta360Record[] = [];
  for (let o = 0; o + 10 <= table.length; o += 10) {
    const id = table.readUInt16LE(o);
    const size = table.readUInt32LE(o + 2);
    const offset = table.readUInt32LE(o + 6);
    if (!id && !size) continue;
    if (offset + size + 6 > length)
      throw new ScanError(`Insta360 record ${id} overruns the trailer`);
    entries.push({ id, size, offset });
  }

  const trailer: Insta360Trailer = {
    version,
    length,
    instOffset,
    records: [],
    info: null,
    gps: null,
  };
  let gpsEntry: Insta360Record | undefined;
  for (const e of entries) {
    // the record's own footer carries the ExifTool id
    const rf = r.read(start + e.offset + e.size, 6);
    const id = rf.readUInt16LE(0);
    if (rf.readUInt32LE(2) !== e.size)
      throw new ScanError(
        `Insta360 record 0x${id.toString(16)}: footer size ${rf.readUInt32LE(2)} != table size ${e.size}`
      );
    trailer.records.push(id);
    if (id === INFO) {
      if (e.size > MAX_INFO)
        throw new ScanError(`Insta360 info record is ${e.size} bytes`);
      trailer.info = parseInfo(r.read(start + e.offset, e.size));
    } else if (id === GPS) {
      gpsEntry = e;
    }
  }
  if (gpsEntry) {
    if (gpsEntry.size > MAX_GPS)
      throw new ScanError(`Insta360 GPS record is ${gpsEntry.size} bytes`);
    trailer.gps = parseGps(
      r.read(start + gpsEntry.offset, gpsEntry.size),
      trailer.info?.startUtc ?? null
    );
  }
  return trailer;
}

// "20261206135314" → "2026-12-06T13:53:14"
export function insta360LocalIso(s: string | null): string | null {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(s ?? '');
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : null;
}
