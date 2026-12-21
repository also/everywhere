// Merge video-db databases into a new one.
//
//   node tools video-db-merge --out merged.sqlite a.sqlite b.sqlite...
//
// The output is created with the current schema (openDb) and must not exist.
// Inputs are opened read-only and taken in the order they were imported
// (earliest first_seen_at first), so the result looks like one import run
// over all of them:
// - files are matched by file ID. A file in several inputs keeps the first
//   one's first_path and meta, the earliest mtime and birthtime, as the
//   import does for duplicate content. Any other difference in its row
//   (meta apart from stat and read counts) is reported.
// - every location is kept.
// - cameras are matched by key and recordings by link key; recordings without
//   one (paired by name) are kept as they are. A recording found in several
//   inputs keeps the first one's ID.
// - recordings that end up with members from more than one input are run
//   through the import's own recording checks (checkRecording,
//   checkNeighbours), and pair keys shared across inputs are reported.
// Anything that can't be merged mechanically is reported, not resolved. The
// exit code is 2 if anything was reported.
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { MemberRow, openDb, transaction } from './videodb/db';
import { PROFILES, parseCameraName } from './videodb/profiles';
import { checkNeighbours, checkRecording } from './video-db';

type Args = { _: (string | number)[]; out?: string };
type Row = Record<string, unknown>;

// columns that legitimately differ between copies of one file: where and when
// it was seen. mtime_minus_end_s is derived from the first copy's mtime.
const PER_COPY = new Set([
  'first_name',
  'first_path',
  'first_seen_at',
  'mtime',
  'birthtime',
  'mtime_minus_end_s',
  'camera_name',
  'meta',
]);

const minIso = (a: unknown, b: unknown) =>
  !a ? b : !b ? a : (a as string) < (b as string) ? a : b;

export default async function (argv: Args) {
  const out = argv.out;
  const inputs = argv._.map(String).filter(Boolean);
  if (!out || inputs.length < 2)
    throw new Error(
      'usage: video-db-merge --out merged.sqlite a.sqlite b.sqlite...'
    );
  if (fs.existsSync(out)) throw new Error(`${out} already exists`);

  const sources = inputs
    .map((p) => {
      const db = new DatabaseSync(path.resolve(p), { readOnly: true });
      const { first } = db
        .prepare('SELECT min(first_seen_at) AS first FROM file')
        .get() as { first: string };
      return { path: p, db, first };
    })
    .sort((a, b) => (a.first < b.first ? -1 : 1));

  const db = openDb(out, { create: true });
  console.log(`out: ${out}`);
  const fileColumns = (
    db.prepare('PRAGMA table_info(file)').all() as { name: string }[]
  ).map((c) => c.name);

  const reports: string[] = [];
  const report = (s: string) => {
    reports.push(s);
    console.log(`  ! ${s}`);
  };
  // file ID → the inputs it came from
  const origin = new Map<string, string[]>();
  // recording ID → the inputs its members came from
  const recOrigin = new Map<string, Set<string>>();

  const q = {
    file: db.prepare('SELECT * FROM file WHERE id = ?'),
    insertFile: db.prepare(
      `INSERT INTO file (${fileColumns.join(', ')}) VALUES (${fileColumns.map((c) => '$' + c).join(', ')})`
    ),
    updateFirstSeen: db.prepare(
      'UPDATE file SET mtime = ?, birthtime = ?, camera_name = ? WHERE id = ?'
    ),
    location: db.prepare('SELECT file_id FROM file_location WHERE path = ?'),
    insertLocation: db.prepare(
      'INSERT INTO file_location (path, file_id, mtime, birthtime, seen_at) VALUES ($path, $file_id, $mtime, $birthtime, $seen_at)'
    ),
    camera: db.prepare('SELECT * FROM camera WHERE key = ?'),
    insertCamera: db.prepare(
      'INSERT INTO camera (key, profile, first_file_id) VALUES ($key, $profile, $first_file_id)'
    ),
    recByKey: db.prepare('SELECT * FROM recording WHERE link_key = ?'),
    recById: db.prepare('SELECT * FROM recording WHERE id = ?'),
    insertRecording: db.prepare(
      'INSERT INTO recording (id, link_key, camera_key) VALUES ($id, $link_key, $camera_key)'
    ),
    member: db.prepare('SELECT * FROM recording_member WHERE file_id = ?'),
    insertMember: db.prepare(`
      INSERT INTO recording_member (file_id, recording_id, role, chapter_index, file_number, evidence)
      VALUES ($file_id, $recording_id, $role, $chapter_index, $file_number, $evidence)`),
    insertRelation: db.prepare(
      'INSERT OR IGNORE INTO file_relation (file_id, related_id, kind) VALUES ($file_id, $related_id, $kind)'
    ),
  };

  for (const src of sources) {
    const s = src.db;
    console.log(`\ninput: ${src.path} (first seen ${src.first})`);
    const srcColumns = new Set(
      (s.prepare('PRAGMA table_info(file)').all() as { name: string }[]).map(
        (c) => c.name
      )
    );
    const missing = fileColumns.filter((c) => !srcColumns.has(c));
    if (missing.length)
      report(`${src.path}: file lacks columns ${missing.join(', ')}`);
    const extra = [...srcColumns].filter((c) => !fileColumns.includes(c));
    if (extra.length)
      report(`${src.path}: file has extra columns ${extra.join(', ')}`);
    const select = fileColumns
      .map((c) => (srcColumns.has(c) ? c : `NULL AS ${c}`))
      .join(', ');
    const counts = {
      files: 0,
      sharedFiles: 0,
      locations: 0,
      cameras: 0,
      sharedCameras: 0,
      recordings: 0,
      sharedRecordings: 0,
      members: 0,
      relations: 0,
    };
    const recMap = new Map<string, string>();

    transaction(db, () => {
      for (const f of s
        .prepare(`SELECT ${select} FROM file ORDER BY first_seen_at`)
        .all() as Row[]) {
        const id = f.id as string;
        origin.set(id, [...(origin.get(id) ?? []), src.path]);
        const existing = q.file.get(id) as Row | undefined;
        if (!existing) {
          q.insertFile.run(f as never);
          counts.files++;
          continue;
        }
        counts.sharedFiles++;
        for (const c of fileColumns) {
          if (PER_COPY.has(c) || existing[c] === f[c]) continue;
          report(
            `file ${id} ${c} differs: ${JSON.stringify(existing[c])} (${existing.first_path}) vs ${JSON.stringify(f[c])} (${f.first_path})`
          );
        }
        // meta: the same scan, apart from the copy's own stat and how many
        // reads the scan took
        const strip = (m: unknown) => {
          const { stat: _stat, ...rest } = JSON.parse(m as string);
          if (rest.scan) {
            delete rest.scan.bytesRead;
            delete rest.scan.reads;
          }
          return JSON.stringify(rest);
        };
        if (strip(existing.meta) !== strip(f.meta))
          report(
            `file ${id} meta differs beyond stat: ${existing.first_path} vs ${f.first_path}`
          );
        q.updateFirstSeen.run(
          minIso(existing.mtime, f.mtime) as string,
          minIso(existing.birthtime, f.birthtime) as string,
          (existing.camera_name ?? f.camera_name ?? null) as string,
          id
        );
      }

      for (const l of s
        .prepare('SELECT * FROM file_location ORDER BY seen_at')
        .all() as Row[]) {
        const known = q.location.get(l.path as string) as
          { file_id: string } | undefined;
        if (known) {
          report(
            `location ${l.path} already present (file ${known.file_id}; this input says ${l.file_id})`
          );
          continue;
        }
        q.insertLocation.run(l as never);
        counts.locations++;
      }

      for (const c of s.prepare('SELECT * FROM camera').all() as Row[]) {
        const existing = q.camera.get(c.key as string) as Row | undefined;
        if (!existing) {
          q.insertCamera.run(c as never);
          counts.cameras++;
        } else {
          counts.sharedCameras++;
          if (existing.profile !== c.profile)
            report(
              `camera ${c.key} profile differs: ${existing.profile} vs ${c.profile}`
            );
        }
      }

      for (const r of s
        .prepare('SELECT * FROM recording ORDER BY id')
        .all() as Row[]) {
        const existing = r.link_key
          ? (q.recByKey.get(r.link_key as string) as Row | undefined)
          : undefined;
        if (existing) {
          counts.sharedRecordings++;
          recMap.set(r.id as string, existing.id as string);
          if (existing.camera_key !== r.camera_key)
            report(
              `recording ${r.link_key} camera differs: ${existing.camera_key} vs ${r.camera_key}`
            );
          continue;
        }
        if (q.recById.get(r.id as string)) {
          report(`recording ID ${r.id} already used by another recording`);
          continue;
        }
        q.insertRecording.run(r as never);
        recMap.set(r.id as string, r.id as string);
        counts.recordings++;
      }

      for (const m of s
        .prepare('SELECT * FROM recording_member')
        .all() as Row[]) {
        const recordingId = recMap.get(m.recording_id as string);
        if (!recordingId) {
          report(
            `member ${m.file_id}: recording ${m.recording_id} wasn't merged`
          );
          continue;
        }
        if (!recOrigin.has(recordingId)) recOrigin.set(recordingId, new Set());
        recOrigin.get(recordingId)!.add(src.path);
        const mapped: Row = { ...m, recording_id: recordingId };
        const existing = q.member.get(m.file_id as string) as Row | undefined;
        if (existing) {
          for (const c of [
            'recording_id',
            'role',
            'chapter_index',
            'file_number',
            'evidence',
          ]) {
            if (existing[c] !== mapped[c])
              report(
                `member ${m.file_id} ${c} differs: ${existing[c]} vs ${mapped[c]}`
              );
          }
          continue;
        }
        q.insertMember.run(mapped as never);
        counts.members++;
      }

      for (const r of s.prepare('SELECT * FROM file_relation').all() as Row[]) {
        counts.relations += Number(q.insertRelation.run(r as never).changes);
      }
    });
    console.log(
      `  files ${counts.files} new, ${counts.sharedFiles} already merged; locations ${counts.locations}; ` +
        `cameras ${counts.cameras} new, ${counts.sharedCameras} already merged; ` +
        `recordings ${counts.recordings} new, ${counts.sharedRecordings} already merged; ` +
        `members ${counts.members}; relations ${counts.relations}`
    );
  }

  // the import's recording checks, for every link-key recording: a recording
  // now built from several inputs, or a neighbouring chapter that came from
  // another input
  console.log('\nchecks across inputs:');
  const mixed = [...recOrigin].filter(([, s]) => s.size > 1);
  console.log(
    `  ${mixed.length} recordings with members from more than one input`
  );
  const linked = (
    db.prepare('SELECT id FROM recording WHERE link_key IS NOT NULL').all() as {
      id: string;
    }[]
  ).map((r) => r.id);
  console.log(`  checking ${linked.length} link-key recordings`);
  for (const p of checkMembers(db, linked)) report(p);

  // a chapter and its proxy (or sidecar) from different inputs: the import
  // would have related them
  const pairs = db
    .prepare(
      'SELECT pair_key, group_concat(id) AS ids FROM file WHERE pair_key IS NOT NULL GROUP BY pair_key HAVING count(*) > 1'
    )
    .all() as { pair_key: string; ids: string }[];
  const related = db.prepare(
    'SELECT 1 FROM file_relation WHERE (file_id = ? AND related_id = ?) OR (file_id = ? AND related_id = ?)'
  );
  let crossPairs = 0;
  for (const { pair_key, ids } of pairs) {
    const list = ids.split(',');
    const from = (id: string) => origin.get(id)!.join('+');
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const [a, b] = [list[i], list[j]];
        if (origin.get(a)!.some((o) => origin.get(b)!.includes(o))) continue;
        crossPairs++;
        if (!related.get(a, b, b, a))
          report(
            `pair key ${pair_key}: ${a} (${from(a)}) and ${b} (${from(b)}) are not related`
          );
      }
    }
  }
  console.log(
    `  ${crossPairs} pair-key matches between files from different inputs`
  );

  const integrity = db.prepare('PRAGMA integrity_check').all();
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  console.log(
    `\nintegrity_check: ${JSON.stringify(integrity)}; foreign_key_check: ${fk.length} rows`
  );
  if (fk.length)
    report(`foreign key problems: ${JSON.stringify(fk.slice(0, 5))}`);
  for (const t of [
    'file',
    'file_location',
    'camera',
    'recording',
    'recording_member',
    'file_relation',
  ]) {
    const { n } = db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as {
      n: number;
    };
    console.log(`  ${t}: ${n}`);
  }
  db.close();
  for (const s of sources) s.db.close();

  console.log(`\n${reports.length} reported`);
  if (reports.length) process.exitCode = 2;
}

// Run checkRecording and checkNeighbours, as the import does, for every
// member of the given link-key recordings against the rest of the database,
// with the current profiles. Problems come back deduplicated.
export function checkMembers(
  db: DatabaseSync,
  recordingIds: string[]
): string[] {
  const recording = db.prepare(
    'SELECT id, link_key, camera_key FROM recording WHERE id = ?'
  );
  const members = db.prepare(`
    SELECT m.file_id, m.role, m.chapter_index, m.file_number, f.first_path, f.first_name, f.profile,
      f.camera_key, f.camera_start, f.duration_s, f.start_utc
    FROM recording_member m JOIN file f ON f.id = m.file_id WHERE m.recording_id = ?`);
  const neighbours = db.prepare(`
    SELECT m.recording_id, m.chapter_index, f.first_path, f.camera_start, f.duration_s, f.start_utc
    FROM recording_member m JOIN file f ON f.id = m.file_id
    WHERE f.camera_key = ? AND m.file_number = ? AND m.role = ? AND m.chapter_index IN (?, ?)`);
  const problems = new Set<string>();
  for (const id of recordingIds) {
    const rec = recording.get(id) as {
      id: string;
      link_key: string | null;
      camera_key: string;
    };
    if (!rec.link_key) continue;
    const all = members.all(id) as (MemberRow & {
      first_name: string;
      profile: string;
      camera_key: string;
    })[];
    for (const self of all) {
      const profile = PROFILES.find((p) => p.id === self.profile);
      const rule = profile?.files[path.extname(self.first_name).toLowerCase()];
      // chapter and file number as stored: for some cameras (Insta360) they
      // come from inside the file, not its name
      const parsed = parseCameraName(self.first_name);
      const name = parsed && {
        ...parsed,
        chapter: self.chapter_index,
        fileNumber: self.file_number,
      };
      if (!profile || !rule || !name) {
        problems.add(
          `${self.first_path}: no current profile, rule or name (${self.profile})`
        );
        continue;
      }
      const others = all.filter((m) => m.file_id !== self.file_id);
      for (const p of [
        ...checkRecording(
          rec,
          others,
          self.camera_key,
          profile,
          rule,
          name,
          self
        ),
        ...checkNeighbours(
          neighbours,
          rec.id,
          self.camera_key,
          profile,
          rule,
          name,
          self
        ),
      ])
        problems.add(`${self.first_path}: ${p}`);
    }
  }
  return [...problems];
}
