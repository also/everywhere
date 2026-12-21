// Re-check stored files against the current profiles and accepted.ts,
// read-only, from the scan kept in each file's meta (no file is opened).
//
//   node tools video-db-recheck --db merged.sqlite [--from other.sqlite]
//
// --from limits the check to the file IDs in another database (e.g. one of
// the inputs of a merge). Reports, grouped by reason, what the current code
// would stop on or store differently: the per-file checks (checkFile, GPS9 vs
// GPSU, proxy durations), stale accepted problems, and the profile, kind,
// role, camera, link key, pair key and clock values. Recording checks are
// covered by video-db-merge.
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { Scan, gpsuFileStart } from './videodb/mp4-scan';
import {
  PROFILES,
  cameraKeyValue,
  checkFile,
  findProfile,
  linkKeyOf,
  mvhdClock,
  mvhdTime,
  parseCameraName,
  resolveName,
} from './videodb/profiles';
import { ACCEPTED } from './videodb/accepted';

type Args = { db?: string; from?: string };

type Row = {
  id: string;
  first_name: string;
  first_path: string;
  kind: string;
  profile: string | null;
  camera_key: string | null;
  pair_key: string | null;
  camera_clock: string | null;
  camera_start: string | null;
  start_utc: string | null;
  clock_offset_s: number | null;
  clock_valid: number | null;
  duration_s: number | null;
  meta: string;
  role: string | null;
  chapter_index: number | null;
  evidence: string | null;
  link_key: string | null;
};

// the import's tolerances (video-db.ts)
const GPS_SOURCES_S = 2;
const PROXY_DURATION_S = 0.5;

export default async function (argv: Args) {
  if (!argv.db)
    throw new Error('usage: video-db-recheck --db path [--from other.sqlite]');
  const db = new DatabaseSync(argv.db, { readOnly: true });
  let only: Set<string> | null = null;
  if (argv.from) {
    const from = new DatabaseSync(argv.from, { readOnly: true });
    only = new Set(
      (from.prepare('SELECT id FROM file').all() as { id: string }[]).map(
        (r) => r.id
      )
    );
    from.close();
  }

  const rows = (
    db
      .prepare(
        `
        SELECT f.id, f.first_name, f.first_path, f.kind, f.profile, f.camera_key, f.pair_key,
          f.camera_clock, f.camera_start, f.start_utc, f.clock_offset_s, f.clock_valid, f.duration_s, f.meta,
          m.role, m.chapter_index, m.evidence, r.link_key
        FROM file f
        LEFT JOIN recording_member m ON m.file_id = f.id
        LEFT JOIN recording r ON r.id = m.recording_id
        ORDER BY f.first_path`
      )
      .all() as Row[]
  ).filter((r) => !only || only.has(r.id));
  // a chapter's proxy or a proxy's chapter, whichever was imported first
  const counterparts = db.prepare(`
    SELECT f.first_path, f.duration_s, f.kind, json_extract(f.meta, '$.recovered') AS recovered
    FROM file_relation x JOIN file f ON f.id = CASE WHEN x.file_id = $id THEN x.related_id ELSE x.file_id END
    WHERE $id IN (x.file_id, x.related_id) AND x.kind = 'proxy_of'
      AND f.first_seen_at < (SELECT first_seen_at FROM file WHERE id = $id)`);

  // reason → example paths
  const groups = new Map<string, string[]>();
  const add = (reason: string, p: string) => {
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason)!.push(p);
  };
  const flagged = new Set<string>();
  let noUdtaMeta = 0;

  for (const row of rows) {
    const meta = JSON.parse(row.meta);
    const scan = meta.scan as Scan | undefined;
    const ext = path.extname(row.first_name).toLowerCase();
    let name = parseCameraName(row.first_name);
    const at = (reason: string) => {
      add(reason, row.first_path);
      flagged.add(row.id);
    };
    if (!scan) {
      at(`${row.kind}: no scan in meta (not re-checked)`);
      continue;
    }
    // scans from before DJI support have no udtaMeta. Only djiWriter reads
    // it, and a file with Garmin info or a GoPro FIRM never takes the DJI
    // path, so an empty one gives the same result for those.
    if (!scan.udtaMeta) {
      noUdtaMeta++;
      scan.udtaMeta = {};
    }
    if (row.profile?.startsWith('dji-')) {
      at('DJI: needs its SRT sidecar to re-check (not re-checked)');
      continue;
    }

    if (row.kind === 'incomplete') {
      const { profile } = findProfile(scan, {});
      if ((profile?.id ?? null) !== row.profile)
        at(`incomplete: profile ${row.profile} → ${profile?.id ?? null}`);
      const key = profile ? cameraKeyValue(profile, scan) : null;
      if (key !== row.camera_key)
        at(`incomplete: camera key changes (${row.profile})`);
      continue;
    }

    const { profile, rule, problems } = checkFile(scan, ext, name, {});
    name = resolveName(profile, scan, name);
    // GPS9 and GPSU should agree where a camera writes both
    const gps9Start = scan.gps?.gps9Lock?.fileStartUtc;
    const gpsuStart = scan.gps && gpsuFileStart(scan.gps);
    if (gps9Start && gpsuStart) {
      const diff = (Date.parse(gps9Start) - Date.parse(gpsuStart)) / 1000;
      if (Math.abs(diff) > GPS_SOURCES_S)
        problems.push(`GPS9 start and GPSU start differ by ${diff}s`);
    }
    // the import checks a chapter's and its proxy's durations when the second
    // of the two arrives
    if (profile && rule) {
      for (const c of counterparts.all({ id: row.id }) as {
        first_path: string;
        duration_s: number;
        kind: string;
        recovered: number | null;
      }[]) {
        const other = rule.role === 'proxy' ? 'chapter' : 'proxy';
        if (
          !meta.recovered &&
          !c.recovered &&
          Math.abs(c.duration_s - row.duration_s!) >
            (profile.proxyDurationS ?? PROXY_DURATION_S)
        )
          problems.push(
            `duration ${row.duration_s}s differs from ${other} ${c.duration_s}s (${c.first_path})`
          );
      }
    }
    const accepted = problems.filter((p) =>
      ACCEPTED.some((a) => a.fileId === row.id && p.includes(a.match))
    );
    for (const p of problems.filter((p) => !accepted.includes(p)))
      at(`would stop [${row.profile}]: ${normalise(p)}`);
    for (const p of (meta.acceptedProblems ?? []) as string[]) {
      if (!ACCEPTED.some((a) => a.fileId === row.id && p.includes(a.match)))
        at(
          `accepted at import, not in accepted.ts now [${row.profile}]: ${normalise(p)}`
        );
    }
    if (!profile || !rule) continue;

    // what the import would store now
    if (profile.id !== row.profile)
      at(`profile ${row.profile} → ${profile.id}`);
    if (rule.kind !== row.kind)
      at(`kind ${row.kind} → ${rule.kind} [${profile.id}]`);
    if (row.role && rule.role !== row.role)
      at(`role ${row.role} → ${rule.role} [${profile.id}]`);
    const cameraKey = cameraKeyValue(profile, scan);
    if (cameraKey !== row.camera_key) at(`camera key changes [${profile.id}]`);
    if (!name) continue;
    let linkKey: string | null = null;
    let pairKey: string;
    if (profile.linkKey) {
      linkKey = linkKeyOf(profile, scan);
      pairKey = `${linkKey}#${name.chapter}`;
    } else if (profile.pairBy === 'directory') {
      pairKey = `${path.dirname(row.first_path)}/${name.cameraName}`;
    } else {
      pairKey = `${cameraKey}:${name.cameraName}:${scan.mvhd?.created ?? null}`;
    }
    if (linkKey !== row.link_key)
      at(`link key ${row.link_key ? 'changes' : 'appears'} [${profile.id}]`);
    if (pairKey !== row.pair_key) at(`pair key changes [${profile.id}]`);
    const evidence = profile.linkKey ? profile.linkKey.toLowerCase() : null;
    if (evidence && row.evidence !== evidence)
      at(`evidence ${row.evidence} → ${evidence} [${profile.id}]`);
    if (mvhdClock(profile) !== row.camera_clock)
      at(
        `camera_clock ${row.camera_clock} → ${mvhdClock(profile)} [${profile.id}]`
      );
    const ownStart = mvhdTime(profile) === 'chapter' || name.chapter === 1;
    if (!ownStart && row.clock_offset_s !== null)
      at(
        `clock_offset_s would be null (mvhd is the recording's start) [${profile.id}]`
      );
    if (
      ownStart &&
      row.clock_offset_s === null &&
      row.start_utc &&
      row.camera_start
    )
      at(
        `clock_offset_s would be set (mvhd is the chapter's own start) [${profile.id}]`
      );
    const reset = (profile.resetDates ?? []).some((d) =>
      row.camera_start?.startsWith(d)
    );
    if (reset && row.clock_valid !== 0)
      at(
        `clock_valid ${row.clock_valid} → 0 (reset date ${row.camera_start?.slice(0, 10)}) [${profile.id}]`
      );
  }

  console.log(
    `${rows.length} files checked, ${flagged.size} with findings; ${noUdtaMeta} scans without udtaMeta (read as empty)\n`
  );
  for (const [reason, paths] of [...groups].sort(
    (a, b) => b[1].length - a[1].length
  )) {
    console.log(`${paths.length}  ${reason}`);
    for (const p of paths.slice(0, 3)) console.log(`      ${p}`);
  }
  console.log(
    `\nprofiles now: ${PROFILES.length}; accepted entries: ${ACCEPTED.length}`
  );
}

// group problems that differ only in numbers and paths
function normalise(p: string) {
  return p
    .replace(/\(\/Volumes\/[^)]*\)/g, '(…)')
    .replace(/\d+(\.\d+)?s\b/g, '#s');
}
