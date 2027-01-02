//! Export only reviewed static previews to a paired workspace. Session ZIPs
//! additionally contain feedback, evidence and source changes and stay private.
use crate::logs::process::LoggedCommand;
use crate::render_pool::RenderPool;
use crate::status::{CaseStatus, EventStatus, RevisionStatus};
use crate::{
    model::{Case, Event, Revision, Task, arg, id},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{BufWriter, Read, Seek, SeekFrom, Write},
    os::unix::fs::{FileExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

// Python's standard library handles deflate and CRC. Inspect the complete
// directory before opening any output files. Never restore links, devices,
// permission bits other than session executability, or archive-owned paths
// outside a new staging directory.
const ZIP: &str = r#"
from pathlib import Path
import hashlib, json, stat, sys, unicodedata, zipfile

op, folder, archive = sys.argv[1:]
root = Path(folder)
session = op.startswith('session')
limit = 512 * 1024**2
hashes, seen, excluded = {}, set(), set()
size = 0

def check(name, length):
    global size
    size += length
    parts = name.split('/')
    key = unicodedata.normalize('NFC', name).casefold()
    if (len(parts) > 64 or len(name) > 2048 or any(p in ('', '.', '..') for p in parts)
        or any(ord(c) < 32 or c in '\\:' for c in name) or key in seen):
        raise ValueError('Unsafe or duplicate ZIP path ' + repr(name))
    seen.add(key)
    if len(seen) > 20000 or size > limit or length > 128 * 1024**2:
        raise ValueError('ZIP exceeds file count or size limits')

def transfer(name, src, dest):
    digest = hashlib.sha256()
    while data := src.read(65536):
        digest.update(data)
        dest.write(data)
    if session and name != 'checksums.json':
        hashes[name] = digest.hexdigest()

if op.endswith('unpack'):
    if Path(archive).stat().st_size > limit:
        raise ValueError('ZIP exceeds 512 MiB')
    with zipfile.ZipFile(archive) as z:
        for i in z.infolist():
            check(i.filename[:-1] if i.is_dir() else i.filename, i.file_size)
            if (i.orig_filename != i.filename or i.flag_bits & 1
                or i.compress_type not in (zipfile.ZIP_DEFLATED, zipfile.ZIP_STORED)
                or stat.S_IFMT(i.external_attr >> 16) not in (0, stat.S_IFREG, stat.S_IFDIR)):
                raise ValueError('Unsupported ZIP entry ' + repr(i.filename))
        root.mkdir()
        for i in z.infolist():
            if i.is_dir(): continue
            file = root / i.filename
            if not session:
                # The original ZIP stays intact, but never publish repository
                # metadata or environment files on a preview origin.
                private = [s for s in i.filename.split('/') if s in ('.git','.env','node_modules') or s.startswith('.env.')]
                if private:
                    excluded.add(private[0])
                    continue
                if '__MACOSX' in file.parts or file.name == '.DS_Store': continue
            file.parent.mkdir(parents=True, exist_ok=True)
            with z.open(i) as src, file.open('xb') as dest:
                transfer(i.filename, src, dest)
            if session and i.external_attr >> 16 & 0o111:
                file.chmod(0o700)
    if session and json.loads((root / 'checksums.json').read_bytes()) != hashes:
        raise ValueError('Session checksum mismatch')
    if not session and excluded:
        print(json.dumps([name + ' was excluded from the preview.' for name in sorted(excluded)]))
else:
    with zipfile.ZipFile(archive, 'x', compression=zipfile.ZIP_DEFLATED) as z:
        for path in sorted(root.rglob('*')):
            if path.is_symlink(): raise ValueError('Links are unsupported in static bundles')
            if path.is_dir(): continue
            name = path.relative_to(root).as_posix()
            check(name, path.stat().st_size)
            info = zipfile.ZipInfo.from_file(path, name)
            info.compress_type = zipfile.ZIP_DEFLATED
            with path.open('rb') as src, z.open(info, 'w') as dest:
                transfer(name, src, dest)
        if session: z.writestr('checksums.json', json.dumps(hashes))
"#;

const ZIP_LIMIT: u64 = 512 * 1024 * 1024;
const ZIP_FILE_LIMIT: u64 = 128 * 1024 * 1024;
const ZIP_MAX_ENTRIES: usize = 20_000;
const ZIP_MAX_DEPTH: usize = 64;
const ZIP_MAX_NAME_LEN: usize = 2048;
const ZIP_DOS_TIME: u16 = 0x0000;
const ZIP_DOS_DATE: u16 = 0x0021; // 1980-01-01
const ZIP_SMALL_FILE_LIMIT: u64 = 4 * 1024 * 1024;
const ZIP_INMEM_ARCHIVE_LIMIT: u64 = 64 * 1024 * 1024;

// Standard IEEE 802.3 CRC-32 slice-by-8 lookup table (reflected polynomial 0xEDB88320).
const CRC32_TABLE: [[u32; 256]; 8] = {
    let mut t = [[0u32; 256]; 8];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        t[0][i] = c;
        i += 1;
    }
    let mut s = 1;
    while s < 8 {
        let mut i = 0;
        while i < 256 {
            let prev = t[s - 1][i];
            t[s][i] = (prev >> 8) ^ t[0][(prev & 0xFF) as usize];
            i += 1;
        }
        s += 1;
    }
    t
};

fn crc32_update(mut crc: u32, data: &[u8]) -> u32 {
    crc = !crc;
    let [t0, t1, t2, t3, t4, t5, t6, t7] = &CRC32_TABLE;
    let (chunks, rem) = data.as_chunks::<8>();
    for &[b0, b1, b2, b3, b4, b5, b6, b7] in chunks {
        crc = t7[((crc as u8) ^ b0) as usize]
            ^ t6[(((crc >> 8) as u8) ^ b1) as usize]
            ^ t5[(((crc >> 16) as u8) ^ b2) as usize]
            ^ t4[(((crc >> 24) as u8) ^ b3) as usize]
            ^ t3[b4 as usize]
            ^ t2[b5 as usize]
            ^ t1[b6 as usize]
            ^ t0[b7 as usize];
    }
    for &b in rem {
        crc = t0[((crc as u8) ^ b) as usize] ^ (crc >> 8);
    }
    !crc
}

fn crc32(data: &[u8]) -> u32 {
    crc32_update(0, data)
}

fn check_zip_path(
    name: &str,
    length: u64,
    total_size: &mut u64,
    seen: &mut HashSet<String>,
) -> Result<()> {
    *total_size = total_size.saturating_add(length);
    let parts: Vec<&str> = name.split('/').collect();
    let key = name.to_ascii_lowercase();
    if parts.len() > ZIP_MAX_DEPTH
        || name.len() > ZIP_MAX_NAME_LEN
        || parts.iter().any(|p| matches!(*p, "" | "." | ".."))
        || name.bytes().any(|b| b < 32 || b == b'\\' || b == b':')
        || seen.contains(&key)
    {
        bail!("Unsafe or duplicate ZIP path '{name}'");
    }
    seen.insert(key);
    if seen.len() > ZIP_MAX_ENTRIES || *total_size > ZIP_LIMIT || length > ZIP_FILE_LIMIT {
        bail!("ZIP exceeds file count or size limits");
    }
    Ok(())
}

enum PackSource {
    File { path: PathBuf, dev: u64, ino: u64 },
    Bytes(Vec<u8>),
}

struct PackEntry {
    source: PackSource,
    name: String,
    size: u64,
    mode: u32,
}

struct CdRecord {
    name: String,
    crc: u32,
    size: u32,
    external_attr: u32,
    local_offset: u32,
}

fn walk_zip_pack_dir_prefixed(
    root: &Path,
    dir: &Path,
    prefix: &str,
    check_source_path: bool,
    entries: &mut Vec<PackEntry>,
) -> Result<Option<()>> {
    let mut children: Vec<_> = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    children.sort_by_key(|e| e.file_name());
    for entry in children {
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        let ft = meta.file_type();
        if ft.is_symlink() {
            bail!("Links are unsupported in static bundles");
        }
        let rel = path.strip_prefix(root)?;
        if check_source_path {
            source::check_path(rel)?;
        }
        let Some(rel_str) = rel.to_str() else {
            return Ok(None);
        };
        if !rel_str.is_ascii() {
            return Ok(None);
        }
        if ft.is_dir() {
            if walk_zip_pack_dir_prefixed(root, &path, prefix, check_source_path, entries)?
                .is_none()
            {
                return Ok(None);
            }
        } else if ft.is_file() {
            let name = if prefix.is_empty() {
                rel_str.to_owned()
            } else {
                format!("{prefix}/{rel_str}")
            };
            entries.push(PackEntry {
                source: PackSource::File {
                    path,
                    dev: meta.dev(),
                    ino: meta.ino(),
                },
                name,
                size: meta.len(),
                mode: (meta.mode() & 0xFFFF) | 0o100000,
            });
        } else {
            return Ok(None);
        }
    }
    Ok(Some(()))
}

fn walk_zip_pack_dir(root: &Path, dir: &Path, entries: &mut Vec<PackEntry>) -> Result<Option<()>> {
    walk_zip_pack_dir_prefixed(root, dir, "", false, entries)
}

fn write_local_header<W: Write>(
    writer: &mut W,
    name: &[u8],
    crc: u32,
    size: u32,
) -> std::io::Result<()> {
    let mut hdr = [0u8; 30];
    hdr[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
    hdr[4..6].copy_from_slice(&20u16.to_le_bytes()); // version needed: 2.0
    hdr[6..8].copy_from_slice(&0u16.to_le_bytes()); // flags
    hdr[8..10].copy_from_slice(&0u16.to_le_bytes()); // method: ZIP_STORED
    hdr[10..12].copy_from_slice(&ZIP_DOS_TIME.to_le_bytes());
    hdr[12..14].copy_from_slice(&ZIP_DOS_DATE.to_le_bytes());
    hdr[14..18].copy_from_slice(&crc.to_le_bytes());
    hdr[18..22].copy_from_slice(&size.to_le_bytes());
    hdr[22..26].copy_from_slice(&size.to_le_bytes());
    hdr[26..28].copy_from_slice(&(name.len() as u16).to_le_bytes());
    hdr[28..30].copy_from_slice(&0u16.to_le_bytes()); // extra len
    writer.write_all(&hdr)?;
    writer.write_all(name)
}

fn write_cd_and_eocd<W: Write>(
    writer: &mut W,
    records: &[CdRecord],
    cd_offset: u32,
) -> std::io::Result<()> {
    let mut cd_size: u64 = 0;
    for rec in records {
        let name = rec.name.as_bytes();
        let mut hdr = [0u8; 46];
        hdr[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
        hdr[4..6].copy_from_slice(&((3u16 << 8) | 20u16).to_le_bytes()); // UNIX, 2.0
        hdr[6..8].copy_from_slice(&20u16.to_le_bytes()); // version needed: 2.0
        hdr[8..10].copy_from_slice(&0u16.to_le_bytes()); // flags
        hdr[10..12].copy_from_slice(&0u16.to_le_bytes()); // method: ZIP_STORED
        hdr[12..14].copy_from_slice(&ZIP_DOS_TIME.to_le_bytes());
        hdr[14..16].copy_from_slice(&ZIP_DOS_DATE.to_le_bytes());
        hdr[16..20].copy_from_slice(&rec.crc.to_le_bytes());
        hdr[20..24].copy_from_slice(&rec.size.to_le_bytes());
        hdr[24..28].copy_from_slice(&rec.size.to_le_bytes());
        hdr[28..30].copy_from_slice(&(name.len() as u16).to_le_bytes());
        hdr[30..32].copy_from_slice(&0u16.to_le_bytes()); // extra len
        hdr[32..34].copy_from_slice(&0u16.to_le_bytes()); // comment len
        hdr[34..36].copy_from_slice(&0u16.to_le_bytes()); // disk start
        hdr[36..38].copy_from_slice(&0u16.to_le_bytes()); // internal attr
        hdr[38..42].copy_from_slice(&rec.external_attr.to_le_bytes());
        hdr[42..46].copy_from_slice(&rec.local_offset.to_le_bytes());
        writer.write_all(&hdr)?;
        writer.write_all(name)?;
        cd_size += 46 + name.len() as u64;
    }
    let count = records.len() as u16;
    let mut eocd = [0u8; 22];
    eocd[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
    eocd[4..6].copy_from_slice(&0u16.to_le_bytes());
    eocd[6..8].copy_from_slice(&0u16.to_le_bytes());
    eocd[8..10].copy_from_slice(&count.to_le_bytes());
    eocd[10..12].copy_from_slice(&count.to_le_bytes());
    eocd[12..16].copy_from_slice(&(cd_size as u32).to_le_bytes());
    eocd[16..20].copy_from_slice(&cd_offset.to_le_bytes());
    eocd[20..22].copy_from_slice(&0u16.to_le_bytes());
    writer.write_all(&eocd)
}

fn zip_pack_native(dir: &Path, archive: &Path, session: bool) -> Result<Option<()>> {
    let mut entries = Vec::new();
    if walk_zip_pack_dir(dir, dir, &mut entries)?.is_none() {
        return Ok(None);
    }
    // Sort by path components matching Python's `sorted(root.rglob('*'))`.
    entries.sort_by(|a, b| a.name.split('/').cmp(b.name.split('/')));
    let mut total_size = 0u64;
    let mut seen = HashSet::with_capacity(entries.len());
    for entry in &entries {
        check_zip_path(&entry.name, entry.size, &mut total_size, &mut seen)?;
    }

    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(archive)?;
    let write_res = zip_pack_write(file, &entries, session);
    if write_res.is_err() {
        let _ = fs::remove_file(archive);
    }
    write_res?;
    Ok(Some(()))
}

type EntryDigest = (u32, Option<String>);

const ZIP_PACK_BYTES_CACHE_LIMIT: u64 = 16 * 1024 * 1024;

fn zip_pack_write(file: File, entries: &[PackEntry], session: bool) -> Result<()> {
    let mut writer = BufWriter::with_capacity(512 * 1024, file);
    let mut records = Vec::with_capacity(entries.len() + usize::from(session));
    let mut hashes: HashMap<String, String> = HashMap::new();
    // Multi-revision session exports share identical preview/vendor files across
    // revisions via hardlinks or direct source paths. Deduplicating both reads
    // (bounded by ZIP_PACK_BYTES_CACHE_LIMIT) and CRC-32/SHA-256 by (dev, ino, size)
    // preserves exact ZIP payloads and checksums while reading & hashing each unique
    // inode only once.
    let mut digest_cache: HashMap<(u64, u64, u64), EntryDigest> = HashMap::new();
    let mut bytes_cache: HashMap<(u64, u64, u64), Arc<Vec<u8>>> = HashMap::new();
    let mut bytes_cache_used: u64 = 0;
    let mut offset: u64 = 0;
    let mut written_data: u64 = 0;
    let mut reusable_buf = Vec::new();
    let mut stream_buf = [0u8; 65536];

    let use_parallel = entries.len() >= 4;
    let mut idx = 0;
    while idx < entries.len() {
        if use_parallel && entries[idx].size <= ZIP_SMALL_FILE_LIMIT {
            // Collect a bounded batch (<= 64 files and <= 16 MiB) of small files
            // so reading, CRC-32, and SHA-256 run in parallel without unbounded RAM.
            let batch_start = idx;
            let mut batch_bytes = 0u64;
            while idx < entries.len()
                && idx - batch_start < 64
                && entries[idx].size <= ZIP_SMALL_FILE_LIMIT
                && (idx == batch_start || batch_bytes + entries[idx].size <= 16 * 1024 * 1024)
            {
                batch_bytes += entries[idx].size;
                idx += 1;
            }
            let batch = &entries[batch_start..idx];
            // Check which entries already have cached bytes/digests or duplicate an
            // earlier file in the same batch so each unique inode is read & hashed once.
            enum BatchJob<'a> {
                Inline {
                    entry: &'a PackEntry,
                    data: &'a [u8],
                },
                CachedBytes {
                    data: Arc<Vec<u8>>,
                    cached_digest: Option<EntryDigest>,
                    compute_digest: bool,
                    need_digest: bool,
                },
                ReadUnique {
                    entry: &'a PackEntry,
                    cached_digest: Option<EntryDigest>,
                },
                ReuseBatchInode {
                    first_idx: usize,
                },
            }
            let mut first_in_batch: HashMap<(u64, u64, u64), usize> =
                HashMap::with_capacity(batch.len());
            let mut batch_jobs: Vec<BatchJob<'_>> = Vec::with_capacity(batch.len());
            let mut work_indices: Vec<usize> = Vec::with_capacity(batch.len());
            for (bi, e) in batch.iter().enumerate() {
                let need_digest = session && e.name != "checksums.json";
                match &e.source {
                    PackSource::Bytes(data) => {
                        batch_jobs.push(BatchJob::Inline { entry: e, data });
                        work_indices.push(bi);
                    }
                    PackSource::File { dev, ino, .. } => {
                        let key = (*dev, *ino, e.size);
                        let cached_digest = digest_cache
                            .get(&key)
                            .filter(|(_, d)| !need_digest || d.is_some())
                            .cloned();
                        if let Some(data) = bytes_cache.get(&key) {
                            let compute_digest = cached_digest.is_none();
                            batch_jobs.push(BatchJob::CachedBytes {
                                data: Arc::clone(data),
                                cached_digest,
                                compute_digest,
                                need_digest,
                            });
                            if compute_digest {
                                work_indices.push(bi);
                            }
                        } else if let Some(&first_idx) = first_in_batch.get(&key) {
                            batch_jobs.push(BatchJob::ReuseBatchInode { first_idx });
                        } else {
                            first_in_batch.insert(key, bi);
                            batch_jobs.push(BatchJob::ReadUnique {
                                entry: e,
                                cached_digest,
                            });
                            work_indices.push(bi);
                        }
                    }
                }
            }
            type SmallEntryPayload = (Option<Arc<Vec<u8>>>, Option<EntryDigest>);
            let mut ordered: Vec<Option<SmallEntryPayload>> =
                (0..batch.len()).map(|_| None).collect();
            let run_job = |bi: usize| -> Result<SmallEntryPayload> {
                match &batch_jobs[bi] {
                    BatchJob::Inline { entry, data } => {
                        let crc = crc32(data);
                        let digest =
                            (session && entry.name != "checksums.json").then(|| hash(data));
                        Ok((None, Some((crc, digest))))
                    }
                    BatchJob::CachedBytes {
                        data,
                        cached_digest,
                        compute_digest,
                        need_digest,
                    } => {
                        if let Some(d) = cached_digest {
                            Ok((Some(Arc::clone(data)), Some(d.clone())))
                        } else if *compute_digest {
                            let crc = crc32(data);
                            let digest = need_digest.then(|| hash(data));
                            Ok((Some(Arc::clone(data)), Some((crc, digest))))
                        } else {
                            Ok((Some(Arc::clone(data)), None))
                        }
                    }
                    BatchJob::ReadUnique {
                        entry,
                        cached_digest,
                    } => {
                        let (data, digest) = read_and_maybe_digest_small(
                            entry,
                            session,
                            cached_digest.as_ref(),
                            true,
                        )?;
                        Ok((Some(Arc::new(data)), digest))
                    }
                    BatchJob::ReuseBatchInode { .. } => Ok((None, None)),
                }
            };
            let workers = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1)
                .clamp(1, 8)
                .min(work_indices.len());
            if workers > 1 && work_indices.len() >= 4 {
                let next = AtomicUsize::new(0);
                let failed = AtomicBool::new(false);
                type WorkerBatchResult = Result<Vec<(usize, SmallEntryPayload)>>;
                let run_worker = || -> WorkerBatchResult {
                    let mut local = Vec::new();
                    loop {
                        if failed.load(Ordering::Relaxed) {
                            break;
                        }
                        let wi = next.fetch_add(1, Ordering::Relaxed);
                        let Some(&bi) = work_indices.get(wi) else {
                            break;
                        };
                        match run_job(bi) {
                            Ok(val) => local.push((bi, val)),
                            Err(err) => {
                                failed.store(true, Ordering::Relaxed);
                                return Err(err);
                            }
                        }
                    }
                    Ok(local)
                };
                let (caller_res, worker_results): (WorkerBatchResult, Vec<WorkerBatchResult>) =
                    std::thread::scope(|scope| {
                        let handles: Vec<_> =
                            (1..workers).map(|_| scope.spawn(run_worker)).collect();
                        let caller = run_worker();
                        let rest = handles
                            .into_iter()
                            .map(|h| h.join().expect("zip pack worker panicked"))
                            .collect();
                        (caller, rest)
                    });
                for (bi, val) in caller_res? {
                    ordered[bi] = Some(val);
                }
                for res in worker_results {
                    for (bi, val) in res? {
                        ordered[bi] = Some(val);
                    }
                }
            } else {
                for &bi in &work_indices {
                    ordered[bi] = Some(run_job(bi)?);
                }
            }
            type ResolvedBatchEntry<'a> =
                (Option<Arc<Vec<u8>>>, Option<&'a [u8]>, Option<EntryDigest>);
            for (bi, entry) in batch.iter().enumerate() {
                let need_digest = session && entry.name != "checksums.json";
                let (data_arc, inline_bytes, computed): ResolvedBatchEntry<'_> =
                    match &batch_jobs[bi] {
                        BatchJob::Inline { data, .. } => {
                            let (_, dig) = ordered[bi].as_ref().unwrap();
                            (None, Some(*data), dig.clone())
                        }
                        BatchJob::CachedBytes {
                            data,
                            cached_digest,
                            ..
                        } => {
                            let dig = ordered[bi]
                                .as_ref()
                                .and_then(|(_, d)| d.clone())
                                .or_else(|| cached_digest.clone());
                            (Some(Arc::clone(data)), None, dig)
                        }
                        BatchJob::ReadUnique { .. } => {
                            let (arc, dig) = ordered[bi].as_ref().unwrap();
                            (arc.clone(), None, dig.clone())
                        }
                        BatchJob::ReuseBatchInode { first_idx } => {
                            let (arc, dig) = ordered[*first_idx].as_ref().unwrap();
                            (arc.clone(), None, dig.clone())
                        }
                    };
                let data: &[u8] = if let Some(b) = inline_bytes {
                    b
                } else {
                    data_arc.as_deref().unwrap()
                };
                let actual_len = data.len() as u64;
                written_data = written_data.saturating_add(actual_len);
                ensure!(
                    actual_len <= ZIP_FILE_LIMIT && written_data <= ZIP_LIMIT,
                    "ZIP exceeds file count or size limits"
                );
                let inode_key = match &entry.source {
                    PackSource::File { dev, ino, .. } => Some((*dev, *ino, entry.size)),
                    PackSource::Bytes(_) => None,
                };
                let (crc, digest) = if let Some((c, d)) = computed
                    && (!need_digest || d.is_some())
                {
                    if let Some(key) = inode_key
                        && actual_len == entry.size
                    {
                        digest_cache.insert(key, (c, d.clone()));
                        if let Some(arc) = &data_arc
                            && !bytes_cache.contains_key(&key)
                            && bytes_cache_used + actual_len <= ZIP_PACK_BYTES_CACHE_LIMIT
                        {
                            bytes_cache_used += actual_len;
                            bytes_cache.insert(key, Arc::clone(arc));
                        }
                    }
                    (c, d)
                } else if let Some(key) = inode_key
                    && actual_len == entry.size
                    && let Some((c, d)) = digest_cache.get(&key)
                    && (!need_digest || d.is_some())
                {
                    (*c, d.clone())
                } else {
                    let c = crc32(data);
                    let d = need_digest.then(|| hash(data));
                    if let Some(key) = inode_key
                        && actual_len == entry.size
                    {
                        digest_cache.insert(key, (c, d.clone()));
                        if let Some(arc) = &data_arc
                            && !bytes_cache.contains_key(&key)
                            && bytes_cache_used + actual_len <= ZIP_PACK_BYTES_CACHE_LIMIT
                        {
                            bytes_cache_used += actual_len;
                            bytes_cache.insert(key, Arc::clone(arc));
                        }
                    }
                    (c, d)
                };
                let local_offset = u32::try_from(offset).context("ZIP exceeds 4 GiB")?;
                write_local_header(&mut writer, entry.name.as_bytes(), crc, actual_len as u32)?;
                writer.write_all(data)?;
                offset += 30 + entry.name.len() as u64 + actual_len;
                records.push(CdRecord {
                    name: entry.name.clone(),
                    crc,
                    size: actual_len as u32,
                    external_attr: entry.mode << 16,
                    local_offset,
                });
                if need_digest && let Some(hex_digest) = digest {
                    hashes.insert(entry.name.clone(), hex_digest);
                }
            }
        } else {
            let entry = &entries[idx];
            idx += 1;
            let local_offset = u32::try_from(offset).context("ZIP exceeds 4 GiB")?;
            let need_digest = session && entry.name != "checksums.json";
            match &entry.source {
                PackSource::Bytes(data) => {
                    let actual_len = data.len() as u64;
                    written_data = written_data.saturating_add(actual_len);
                    ensure!(
                        actual_len <= ZIP_FILE_LIMIT && written_data <= ZIP_LIMIT,
                        "ZIP exceeds file count or size limits"
                    );
                    let crc = crc32(data);
                    if need_digest {
                        hashes.insert(entry.name.clone(), hash(data));
                    }
                    write_local_header(&mut writer, entry.name.as_bytes(), crc, actual_len as u32)?;
                    writer.write_all(data)?;
                    offset += 30 + entry.name.len() as u64 + actual_len;
                    records.push(CdRecord {
                        name: entry.name.clone(),
                        crc,
                        size: actual_len as u32,
                        external_attr: entry.mode << 16,
                        local_offset,
                    });
                }
                PackSource::File { path, dev, ino } if entry.size <= ZIP_SMALL_FILE_LIMIT => {
                    let key = (*dev, *ino, entry.size);
                    let cached_arc = bytes_cache.get(&key).cloned();
                    let data: &[u8] = if let Some(ref arc) = cached_arc {
                        arc.as_slice()
                    } else {
                        reusable_buf.clear();
                        File::open(path)?.read_to_end(&mut reusable_buf)?;
                        &reusable_buf
                    };
                    let actual_len = data.len() as u64;
                    written_data = written_data.saturating_add(actual_len);
                    ensure!(
                        actual_len <= ZIP_FILE_LIMIT && written_data <= ZIP_LIMIT,
                        "ZIP exceeds file count or size limits"
                    );
                    let (crc, digest) = if actual_len == entry.size
                        && let Some((c, d)) = digest_cache.get(&key)
                        && (!need_digest || d.is_some())
                    {
                        (*c, d.clone())
                    } else {
                        let c = crc32(data);
                        let d = need_digest.then(|| hash(data));
                        if actual_len == entry.size {
                            digest_cache.insert(key, (c, d.clone()));
                        }
                        (c, d)
                    };
                    if need_digest && let Some(hex_digest) = digest {
                        hashes.insert(entry.name.clone(), hex_digest);
                    }
                    write_local_header(&mut writer, entry.name.as_bytes(), crc, actual_len as u32)?;
                    writer.write_all(data)?;
                    offset += 30 + entry.name.len() as u64 + actual_len;
                    records.push(CdRecord {
                        name: entry.name.clone(),
                        crc,
                        size: actual_len as u32,
                        external_attr: entry.mode << 16,
                        local_offset,
                    });
                }
                PackSource::File { path, dev, ino } => {
                    // Stream large files in 64 KiB chunks and patch the Local File Header CRC/sizes.
                    let key = (*dev, *ino, entry.size);
                    let cached = digest_cache
                        .get(&key)
                        .filter(|(_, d)| !need_digest || d.is_some())
                        .cloned();
                    let had_cached = cached.is_some();
                    write_local_header(&mut writer, entry.name.as_bytes(), 0, 0)?;
                    let mut src = File::open(path)?;
                    let mut crc = 0u32;
                    let mut hasher = (cached.is_none() && need_digest).then(Sha256::new);
                    let mut actual_len = 0u64;
                    loop {
                        let n = src.read(&mut stream_buf)?;
                        if n == 0 {
                            break;
                        }
                        let chunk = &stream_buf[..n];
                        actual_len = actual_len.saturating_add(n as u64);
                        written_data = written_data.saturating_add(n as u64);
                        ensure!(
                            actual_len <= ZIP_FILE_LIMIT && written_data <= ZIP_LIMIT,
                            "ZIP exceeds file count or size limits"
                        );
                        if cached.is_none() {
                            crc = crc32_update(crc, chunk);
                            if let Some(h) = hasher.as_mut() {
                                h.update(chunk);
                            }
                        }
                        writer.write_all(chunk)?;
                    }
                    let (crc, digest) =
                        if let Some((c, d)) = cached.filter(|_| actual_len == entry.size) {
                            (c, d)
                        } else if !had_cached {
                            let d = hasher.map(|h| format!("{:x}", h.finalize()));
                            if actual_len == entry.size {
                                digest_cache.insert(key, (crc, d.clone()));
                            }
                            (crc, d)
                        } else {
                            // File size changed while streaming against a cached digest; recompute from disk.
                            let mut recompute_src = File::open(path)?;
                            let mut rc = 0u32;
                            let mut rh = need_digest.then(Sha256::new);
                            let mut remaining = actual_len;
                            while remaining > 0 {
                                let want = remaining.min(stream_buf.len() as u64) as usize;
                                recompute_src.read_exact(&mut stream_buf[..want])?;
                                let chunk = &stream_buf[..want];
                                rc = crc32_update(rc, chunk);
                                if let Some(h) = rh.as_mut() {
                                    h.update(chunk);
                                }
                                remaining -= want as u64;
                            }
                            (rc, rh.map(|h| format!("{:x}", h.finalize())))
                        };
                    let end_offset = offset + 30 + entry.name.len() as u64 + actual_len;
                    writer.flush()?;
                    let raw_file = writer.get_mut();
                    raw_file.seek(SeekFrom::Start(offset + 14))?;
                    let mut patch = [0u8; 12];
                    patch[0..4].copy_from_slice(&crc.to_le_bytes());
                    patch[4..8].copy_from_slice(&(actual_len as u32).to_le_bytes());
                    patch[8..12].copy_from_slice(&(actual_len as u32).to_le_bytes());
                    raw_file.write_all(&patch)?;
                    raw_file.seek(SeekFrom::Start(end_offset))?;
                    offset = end_offset;
                    if need_digest && let Some(hex_digest) = digest {
                        hashes.insert(entry.name.clone(), hex_digest);
                    }
                    records.push(CdRecord {
                        name: entry.name.clone(),
                        crc,
                        size: actual_len as u32,
                        external_attr: entry.mode << 16,
                        local_offset,
                    });
                }
            }
        }
    }

    if session {
        let json_bytes = serde_json::to_vec(&hashes)?;
        let crc = crc32(&json_bytes);
        let size = u32::try_from(json_bytes.len()).context("checksums.json too large")?;
        let local_offset = u32::try_from(offset).context("ZIP exceeds 4 GiB")?;
        write_local_header(&mut writer, b"checksums.json", crc, size)?;
        writer.write_all(&json_bytes)?;
        offset += 30 + "checksums.json".len() as u64 + u64::from(size);
        records.push(CdRecord {
            name: "checksums.json".into(),
            crc,
            size,
            external_attr: 0o100644u32 << 16,
            local_offset,
        });
    }

    let cd_offset = u32::try_from(offset).context("ZIP exceeds 4 GiB")?;
    write_cd_and_eocd(&mut writer, &records, cd_offset)?;
    writer.flush()?;
    Ok(())
}

fn read_and_maybe_digest_small(
    entry: &PackEntry,
    session: bool,
    cached: Option<&EntryDigest>,
    compute: bool,
) -> Result<(Vec<u8>, Option<EntryDigest>)> {
    let PackSource::File { path, .. } = &entry.source else {
        unreachable!("read_and_maybe_digest_small called for inline bytes");
    };
    let data = fs::read(path)?;
    if let Some((crc, digest)) = cached
        && data.len() as u64 == entry.size
    {
        return Ok((data, Some((*crc, digest.clone()))));
    }
    if !compute && data.len() as u64 == entry.size {
        return Ok((data, None));
    }
    let crc = crc32(&data);
    let digest = (session && entry.name != "checksums.json").then(|| hash(&data));
    Ok((data, Some((crc, digest))))
}

struct UnpackEntry {
    name: String,
    is_dir: bool,
    crc: u32,
    size: u32,
    external_attr: u32,
    local_offset: u32,
}

fn read_u16_le(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

fn find_eocd(tail: &[u8], tail_start: u64) -> Option<(u64, u16, u32, u32)> {
    if tail.len() < 22 {
        return None;
    }
    let max_pos = tail.len() - 22;
    for pos in (0..=max_pos).rev() {
        if &tail[pos..pos + 4] == b"PK\x05\x06" {
            let comment_len = usize::from(read_u16_le(tail, pos + 20));
            if pos + 22 + comment_len == tail.len() {
                // Fall back to Python for ZIP64 archives.
                if pos >= 20 && &tail[pos - 20..pos - 16] == b"PK\x06\x07" {
                    return None;
                }
                let disk_num = read_u16_le(tail, pos + 4);
                let cd_disk = read_u16_le(tail, pos + 6);
                let disk_entries = read_u16_le(tail, pos + 8);
                let total_entries = read_u16_le(tail, pos + 10);
                let cd_size = read_u32_le(tail, pos + 12);
                let cd_offset = read_u32_le(tail, pos + 16);
                if disk_num != 0
                    || cd_disk != 0
                    || disk_entries != total_entries
                    || total_entries == 0xFFFF
                    || cd_size == 0xFFFF_FFFF
                    || cd_offset == 0xFFFF_FFFF
                {
                    return None;
                }
                let eocd_offset = tail_start + pos as u64;
                if u64::from(cd_offset) + u64::from(cd_size) > eocd_offset {
                    return None;
                }
                return Some((eocd_offset, total_entries, cd_size, cd_offset));
            }
        }
    }
    None
}

fn zip_unpack_native(dir: &Path, archive: &Path, session: bool) -> Result<Option<Vec<String>>> {
    let meta = fs::metadata(archive)?;
    ensure!(meta.len() <= ZIP_LIMIT, "ZIP exceeds 512 MiB");
    let archive_len = meta.len();
    if archive_len < 22 {
        return Ok(None);
    }

    let inmem = if archive_len <= ZIP_INMEM_ARCHIVE_LIMIT {
        Some(fs::read(archive)?)
    } else {
        None
    };
    let file_handle = if inmem.is_none() {
        Some(File::open(archive)?)
    } else {
        None
    };

    let tail_len = archive_len.min(22 + 65535) as usize;
    let tail_start = archive_len - tail_len as u64;
    let tail_owned;
    let tail: &[u8] = if let Some(buf) = inmem.as_deref() {
        &buf[tail_start as usize..]
    } else {
        let mut t = vec![0u8; tail_len];
        file_handle
            .as_ref()
            .unwrap()
            .read_exact_at(&mut t, tail_start)?;
        tail_owned = t;
        &tail_owned
    };

    let Some((_eocd_offset, total_entries, cd_size, cd_offset)) = find_eocd(tail, tail_start)
    else {
        return Ok(None);
    };

    let cd_owned;
    let cd: &[u8] = if let Some(buf) = inmem.as_deref() {
        &buf[cd_offset as usize..(cd_offset as usize + cd_size as usize)]
    } else {
        let mut c = vec![0u8; cd_size as usize];
        file_handle
            .as_ref()
            .unwrap()
            .read_exact_at(&mut c, u64::from(cd_offset))?;
        cd_owned = c;
        &cd_owned
    };

    // Preflight EVERY Central Directory entry BEFORE creating `dir`!
    let mut entries = Vec::with_capacity(usize::from(total_entries));
    let mut seen = HashSet::with_capacity(usize::from(total_entries));
    let mut total_size = 0u64;
    let mut pos = 0usize;
    let mut needs_python = false;
    for _ in 0..total_entries {
        if pos + 46 > cd.len() || &cd[pos..pos + 4] != b"PK\x01\x02" {
            return Ok(None);
        }
        let flags = read_u16_le(cd, pos + 8);
        let method = read_u16_le(cd, pos + 10);
        let crc = read_u32_le(cd, pos + 16);
        let comp_size = read_u32_le(cd, pos + 20);
        let uncomp_size = read_u32_le(cd, pos + 24);
        let name_len = usize::from(read_u16_le(cd, pos + 28));
        let extra_len = usize::from(read_u16_le(cd, pos + 30));
        let comment_len = usize::from(read_u16_le(cd, pos + 32));
        let external_attr = read_u32_le(cd, pos + 38);
        let local_offset = read_u32_le(cd, pos + 42);
        if pos + 46 + name_len + extra_len + comment_len > cd.len() {
            return Ok(None);
        }
        let raw_name = &cd[pos + 46..pos + 46 + name_len];
        pos += 46 + name_len + extra_len + comment_len;

        if comp_size == 0xFFFF_FFFF || uncomp_size == 0xFFFF_FFFF || local_offset == 0xFFFF_FFFF {
            return Ok(None);
        }
        if !raw_name.is_ascii() {
            return Ok(None);
        }
        let name = std::str::from_utf8(raw_name).unwrap();
        // Match Python's `orig_filename != filename` check on embedded NUL bytes.
        if let Some(nul) = name.find('\0') {
            let truncated = &name[..nul];
            let check_name = truncated.strip_suffix('/').unwrap_or(truncated);
            check_zip_path(
                check_name,
                u64::from(uncomp_size),
                &mut total_size,
                &mut seen,
            )?;
            bail!("Unsupported ZIP entry '{truncated}'");
        }
        let is_dir = name.ends_with('/');
        let check_name = if is_dir {
            &name[..name.len() - 1]
        } else {
            name
        };
        check_zip_path(
            check_name,
            u64::from(uncomp_size),
            &mut total_size,
            &mut seen,
        )?;

        let file_type = (external_attr >> 16) & 0o170000;
        if (flags & 1) != 0
            || !matches!(method, 0 | 8)
            || !matches!(file_type, 0 | 0o100000 | 0o040000)
        {
            bail!("Unsupported ZIP entry '{name}'");
        }
        if method == 8 || (flags & 0x08) != 0 || comp_size != uncomp_size {
            needs_python = true;
        }
        entries.push(UnpackEntry {
            name: name.to_owned(),
            is_dir,
            crc,
            size: uncomp_size,
            external_attr,
            local_offset,
        });
    }
    if pos != cd.len() || needs_python {
        return Ok(None);
    }

    // All entries are validated, pure-ASCII, and ZIP_STORED. Create `dir` and extract.
    fs::create_dir(dir)?;
    let mut created_dirs: HashSet<PathBuf> = HashSet::new();
    let mut hashes: HashMap<String, String> = HashMap::new();
    let mut excluded: BTreeSet<String> = BTreeSet::new();

    if let Some(buf) = inmem.as_deref() {
        let mut plan: Vec<(&UnpackEntry, usize, usize, PathBuf)> =
            Vec::with_capacity(entries.len());
        for entry in &entries {
            if entry.is_dir {
                continue;
            }
            if !session {
                let parts: Vec<&str> = entry.name.split('/').collect();
                if let Some(private) = parts.iter().find(|&&s| {
                    matches!(s, ".git" | ".env" | "node_modules") || s.starts_with(".env.")
                }) {
                    excluded.insert((*private).to_owned());
                    continue;
                }
                if parts.contains(&"__MACOSX") || parts.last() == Some(&".DS_Store") {
                    continue;
                }
            }
            let lfh_off = u64::from(entry.local_offset);
            ensure!(lfh_off + 30 <= archive_len, "Corrupt ZIP local file header");
            let lfh = &buf[lfh_off as usize..lfh_off as usize + 30];
            ensure!(&lfh[0..4] == b"PK\x03\x04", "Corrupt ZIP local file header");
            let lfh_name_len = usize::from(read_u16_le(lfh, 26));
            let lfh_extra_len = usize::from(read_u16_le(lfh, 28));
            let data_off = lfh_off + 30 + lfh_name_len as u64 + lfh_extra_len as u64;
            let data_end = data_off + u64::from(entry.size);
            ensure!(data_end <= archive_len, "Corrupt ZIP entry bounds");
            let lfh_name = &buf[lfh_off as usize + 30..lfh_off as usize + 30 + lfh_name_len];
            ensure!(
                lfh_name == entry.name.as_bytes(),
                "ZIP local header filename mismatch"
            );
            let dest_path = dir.join(&entry.name);
            if let Some(parent) = dest_path.parent()
                && parent != dir
                && created_dirs.insert(parent.to_path_buf())
            {
                fs::create_dir_all(parent)?;
            }
            plan.push((entry, data_off as usize, data_end as usize, dest_path));
        }

        let extract_one = |(entry, data_off, data_end, dest_path): &(
            &UnpackEntry,
            usize,
            usize,
            PathBuf,
        )|
         -> Result<Option<(String, String)>> {
            let payload = &buf[*data_off..*data_end];
            ensure!(
                crc32(payload) == entry.crc,
                "Bad CRC-32 for file '{}'",
                entry.name
            );
            let mut dest = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(dest_path)?;
            dest.write_all(payload)?;
            drop(dest);
            if session && ((entry.external_attr >> 16) & 0o111) != 0 {
                fs::set_permissions(dest_path, fs::Permissions::from_mode(0o700))?;
            }
            if session && entry.name != "checksums.json" {
                Ok(Some((entry.name.clone(), hash(payload))))
            } else {
                Ok(None)
            }
        };

        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .clamp(1, 8)
            .min(plan.len());
        if workers > 1 && plan.len() >= 8 {
            let next = AtomicUsize::new(0);
            let failed = AtomicBool::new(false);
            type UnpackChunkResult = Result<Vec<(String, String)>>;
            let chunk_results: Vec<UnpackChunkResult> = std::thread::scope(|scope| {
                let handles: Vec<_> = (0..workers)
                    .map(|_| {
                        let next = &next;
                        let failed = &failed;
                        let plan = &plan;
                        let extract_one = &extract_one;
                        scope.spawn(move || {
                            let mut local = Vec::new();
                            loop {
                                if failed.load(Ordering::Relaxed) {
                                    break;
                                }
                                let i = next.fetch_add(1, Ordering::Relaxed);
                                let Some(item) = plan.get(i) else {
                                    break;
                                };
                                match extract_one(item) {
                                    Ok(Some(pair)) => local.push(pair),
                                    Ok(None) => {}
                                    Err(err) => {
                                        failed.store(true, Ordering::Relaxed);
                                        return Err(err);
                                    }
                                }
                            }
                            Ok(local)
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|h| h.join().expect("zip unpack worker panicked"))
                    .collect()
            });
            for chunk in chunk_results {
                for (name, digest) in chunk? {
                    hashes.insert(name, digest);
                }
            }
        } else {
            for item in &plan {
                if let Some((name, digest)) = extract_one(item)? {
                    hashes.insert(name, digest);
                }
            }
        }
    } else {
        let fh = file_handle.as_ref().unwrap();
        let mut stream_buf = [0u8; 65536];
        for entry in &entries {
            if entry.is_dir {
                continue;
            }
            if !session {
                let parts: Vec<&str> = entry.name.split('/').collect();
                if let Some(private) = parts.iter().find(|&&s| {
                    matches!(s, ".git" | ".env" | "node_modules") || s.starts_with(".env.")
                }) {
                    excluded.insert((*private).to_owned());
                    continue;
                }
                if parts.contains(&"__MACOSX") || parts.last() == Some(&".DS_Store") {
                    continue;
                }
            }
            let lfh_off = u64::from(entry.local_offset);
            ensure!(lfh_off + 30 <= archive_len, "Corrupt ZIP local file header");
            let mut lfh = [0u8; 30];
            fh.read_exact_at(&mut lfh, lfh_off)?;
            ensure!(&lfh[0..4] == b"PK\x03\x04", "Corrupt ZIP local file header");
            let lfh_name_len = usize::from(read_u16_le(&lfh, 26));
            let lfh_extra_len = usize::from(read_u16_le(&lfh, 28));
            let data_off = lfh_off + 30 + lfh_name_len as u64 + lfh_extra_len as u64;
            let data_end = data_off + u64::from(entry.size);
            ensure!(data_end <= archive_len, "Corrupt ZIP entry bounds");

            let mut lfh_name = vec![0u8; lfh_name_len];
            fh.read_exact_at(&mut lfh_name, lfh_off + 30)?;
            ensure!(
                lfh_name == entry.name.as_bytes(),
                "ZIP local header filename mismatch"
            );

            let dest_path = dir.join(&entry.name);
            if let Some(parent) = dest_path.parent()
                && parent != dir
                && created_dirs.insert(parent.to_path_buf())
            {
                fs::create_dir_all(parent)?;
            }
            let mut dest = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&dest_path)?;
            let mut rem = u64::from(entry.size);
            let mut cursor = data_off;
            let mut crc = 0u32;
            let mut hasher = (session && entry.name != "checksums.json").then(Sha256::new);
            while rem > 0 {
                let n = rem.min(stream_buf.len() as u64) as usize;
                fh.read_exact_at(&mut stream_buf[..n], cursor)?;
                let chunk = &stream_buf[..n];
                crc = crc32_update(crc, chunk);
                if let Some(h) = hasher.as_mut() {
                    h.update(chunk);
                }
                dest.write_all(chunk)?;
                cursor += n as u64;
                rem -= n as u64;
            }
            ensure!(crc == entry.crc, "Bad CRC-32 for file '{}'", entry.name);
            if let Some(h) = hasher {
                hashes.insert(entry.name.clone(), format!("{:x}", h.finalize()));
            }
            drop(dest);
            if session && ((entry.external_attr >> 16) & 0o111) != 0 {
                fs::set_permissions(&dest_path, fs::Permissions::from_mode(0o700))?;
            }
        }
    }

    if session {
        let raw = fs::read(dir.join("checksums.json")).context("Session checksum mismatch")?;
        let expected: HashMap<String, String> =
            serde_json::from_slice(&raw).context("Session checksum mismatch")?;
        ensure!(expected == hashes, "Session checksum mismatch");
    }

    Ok(Some(
        excluded
            .into_iter()
            .map(|name| format!("{name} was excluded from the preview."))
            .collect(),
    ))
}

fn run(action: &str, command: &mut Command) -> Result<Vec<u8>> {
    let output = command.logged_output(action)?;
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output.stdout)
}

fn zip(op: &str, dir: &Path, file: &Path) -> Result<Vec<String>> {
    let session = op.starts_with("session");
    if op.ends_with("unpack") {
        if let Some(warnings) = zip_unpack_native(dir, file, session)? {
            return Ok(warnings);
        }
    } else if zip_pack_native(dir, file, session)?.is_some() {
        return Ok(vec![]);
    }
    let output = run(
        "zip",
        Command::new("python3")
            .args(["-I", "-c", ZIP, op])
            .arg(dir)
            .arg(file),
    )
    .context("Processing ZIP with Python 3")?;
    if output.is_empty() {
        Ok(vec![])
    } else {
        Ok(serde_json::from_slice(&output)?)
    }
}

fn render_with_pool(pool: Option<&RenderPool>, request: &Value) -> Result<Value> {
    if let Some(pool) = pool {
        return pool.portable(request);
    }
    render(request)
}

fn render(request: &Value) -> Result<Value> {
    let file = tempfile::NamedTempFile::new()?;
    fs::write(file.path(), serde_json::to_vec(request)?)?;
    let mut command = Command::new("node");
    command.env_clear();
    for key in ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let data = run(
        "portable",
        command
            .arg("--experimental-strip-types")
            .arg(crate::runtime::worker("scripts/portable.ts"))
            .arg(file.path()),
    )?;
    Ok(serde_json::from_slice(&data)?)
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|c| c.is_ascii_hexdigit())
}

fn site(store: &Store, revision: &Revision) -> Result<PathBuf> {
    let key = revision
        .attempt
        .as_deref()
        .filter(|key| hex(key, 32))
        .context("Missing preview")?;
    let dir = store.home.join("jobs").join(key).join("site");
    ensure!(
        dir.is_dir() && dir.canonicalize()? == dir,
        "Preview site unavailable"
    );
    Ok(dir)
}

fn route(path: &str) -> Result<&str> {
    ensure!(
        path.starts_with('/')
            && !path.starts_with("//")
            && !path.contains('\\')
            && !path.chars().any(char::is_control),
        "Expected a local preview route"
    );
    Ok(path)
}

fn ids<'a>(input: &'a Value, key: &str) -> Result<Vec<&'a str>> {
    let Some(value) = input.get(key) else {
        return Ok(vec![]);
    };
    value
        .as_array()
        .context("Expected selected IDs")?
        .iter()
        .map(|v| v.as_str().context("Expected a selection ID"))
        .collect()
}

fn tiles(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Vec<Value>> {
    let mut revisions = ids(input, "revisionIds")?;
    let cases = ids(input, "caseIds")?;
    if revisions.is_empty() && cases.is_empty() {
        let default = task.locked_id.as_deref().or_else(|| {
            task.revisions
                .iter()
                .rev()
                .find(|r| r.status == RevisionStatus::Ready && !r.superseded)
                .map(|r| r.id.as_str())
        });
        revisions.push(default.context("Select a reviewed preview")?);
    }
    ensure!(
        revisions.len() + cases.len() <= 100,
        "Select up to 100 previews"
    );
    // An inspector selection owns its story and controls. A caller can
    // explicitly choose another step, or pass null for the default preview.
    let selection = task.view_settings.get("selection").filter(|s| {
        s.is_object() && input.get("step").is_none() && task.options.get("archive").is_none()
    });
    let step = input
        .get("step")
        .or_else(|| selection.is_none().then(|| &task.view_settings["step"]))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let mut result = vec![];
    let mut add = |r: &Revision, case: Option<&Case>, path: &str| -> Result<()> {
        ensure!(
            r.status == RevisionStatus::Ready && (private || task.baseline || r.label != "Current"),
            "Select reviewed previews only"
        );
        let dim = |key: &str, value: Option<u32>, default: u64| -> Result<u64> {
            let number = value
                .map(Value::from)
                .or_else(|| input.get(key).cloned())
                .or_else(|| task.view_settings.get(key).cloned())
                .unwrap_or_else(|| json!(default));
            number
                .as_u64()
                .filter(|n| (1..=8192).contains(n))
                .context("Expected viewport dimensions from 1 to 8192")
        };
        let width = dim("width", case.and_then(|c| c.width), 390)?;
        let height = dim("height", case.and_then(|c| c.height), 640)?;
        ensure!(width * height <= 32_000_000, "Viewport too large");
        let theme = case
            .and_then(|c| c.theme.as_deref())
            .or_else(|| input["theme"].as_str())
            .or_else(|| task.view_settings["theme"].as_str())
            .unwrap_or("system");
        ensure!(
            matches!(theme, "system" | "light" | "dark"),
            "Invalid theme"
        );
        let mut label = match case.map(|c| &c.title).or(r.title.as_ref()) {
            Some(title) if title != &r.label => format!("{} · {title}", r.label),
            _ => r.label.clone(),
        };
        if let Some(c) = case
            && c.status != CaseStatus::Ready
        {
            label.push_str(&format!(" · {}", c.status));
        }
        let mut tile = json!({"label":label,"width":width,"height":height,"theme":theme,
            "site":site(store,r)?,"route":route(path)?, "explorer":r.explorer,
            "state":case.is_some()});
        let key = case.map_or(r.id.as_str(), |c| c.id.as_str());
        let mut steps = case.map(|c| c.steps.clone()).unwrap_or_default();
        if let Some(actions) = input["actionsById"].get(key) {
            steps.extend_from_slice(actions.as_array().context("Expected tile actions")?);
        }
        ensure!(
            steps.len() <= 40,
            "Too many interactions to replay for {label}"
        );
        tile["steps"] = json!(steps);
        if let Some(s) = selection.filter(|_| case.is_none()) {
            if (s["explorer"] == "app") == (task.view == "screen") {
                tile["selection"] = s.clone();
                tile["catalog"] = json!(r.catalog);
                tile["checkSelection"] = json!(r.label == "Current");
                tile["restore"] =
                    json!(r.label == "Current" || task.view_settings["sync"] != false);
            }
        } else if let Some(step) = step.filter(|_| case.is_none()) {
            tile["label"] = json!(format!("{label} · {step}"));
        }
        result.push(tile);
        Ok(())
    };
    for key in revisions {
        let r = task.revision(key)?;
        let path = if let Some(name) = step {
            let field = if task.view == "screen" {
                "screenPath"
            } else {
                "path"
            };
            r.catalog
                .iter()
                .find(|row| row["id"] == name)
                .and_then(|row| row[field].as_str())
                .with_context(|| {
                    format!(
                        "No matching step {name} in the {} view of {}",
                        task.view, r.label
                    )
                })?
        } else {
            r.route(&task.view, None)
                .context("No preview for this view")?
        };
        add(r, None, path)?;
    }
    if !cases.is_empty() {
        let view = crate::view::full(store, task, true)?;
        for key in cases {
            let c = task
                .cases
                .iter()
                .find(|c| c.id == key)
                .context("Unknown case in task")?;
            ensure!(
                c.status != CaseStatus::Missing,
                "No preview for {}. Supply its missing example first.",
                c.title
            );
            let r = task.revision(c.revision_id.as_deref().context("No revision for case")?)?;
            let origin = store.preview_url(r.attempt.as_deref().context("No case preview")?, "");
            let path = view["cases"]
                .as_array()
                .and_then(|rows| rows.iter().find(|row| row["id"] == key))
                .and_then(|row| row["url"].as_str())
                .and_then(|url| url.strip_prefix(&origin))
                .context("No matching case preview")?;
            add(r, Some(c), path)?;
        }
    }
    Ok(result)
}

fn project_source(store: &Store, task: &Task, input: &Value, output: &Path) -> Result<Value> {
    ensure!(
        task.standalone && task.options.get("archive").is_none(),
        "Project source export is available only for standalone designs"
    );
    let key = task
        .locked_id
        .as_deref()
        .context("Lock a standalone design first")?;
    let revision = task.revision(key)?;
    ensure!(
        ids(input, "revisionIds")? == [key]
            && ids(input, "caseIds")?.is_empty()
            && revision.status == RevisionStatus::Ready
            && !revision.superseded
            && revision.label != "Current"
            && revision.review.is_some(),
        "Select the exact reviewed, locked direction for source export"
    );
    // This immutable source snapshot predates dependency installation and
    // builds. Do not copy the draft, generated site, session or user profile.
    let snapshot = store.snapshot(task, revision);
    ensure!(
        snapshot.is_dir() && snapshot.canonicalize()? == snapshot,
        "Project source unavailable"
    );
    zip("pack", &snapshot, output)?;
    Ok(json!([
        "Includes the locked project source. Review the project files before sharing."
    ]))
}

pub fn export_artifact_with_pool(
    store: &Store,
    pool: &RenderPool,
    task: &Task,
    input: &Value,
    private: bool,
) -> Result<Value> {
    export_artifact_inner(store, Some(pool), task, input, private)
}

fn export_artifact_inner(
    store: &Store,
    pool: Option<&RenderPool>,
    task: &Task,
    input: &Value,
    private: bool,
) -> Result<Value> {
    let format = arg(input, "format")?;
    let filename = match format {
        "png" => "design.png",
        "pdf" => "design.pdf",
        "html" => "prototype.zip",
        "source" => "project.zip",
        _ => bail!("Choose png, pdf, html or source"),
    };
    let dir = tempfile::tempdir_in(&store.home)?;
    let output = dir.path().join(filename);
    let warnings = if format == "source" {
        project_source(store, task, input, &output)?
    } else if format == "html" {
        let mut selected = tiles(store, task, input, private)?;
        ensure!(
            selected.len() == 1,
            "Choose one preview for an interactive prototype"
        );
        let copy = tempfile::tempdir_in(&store.home)?;
        let root = copy.path().join("site");
        let src_site = Path::new(arg(&selected[0], "site")?);
        if stage_html_site(src_site, &root).is_err() {
            let _ = fs::remove_dir_all(&root);
            source::copy_tree(src_site, &root)?;
        }
        selected[0]["site"] = json!(root);
        let warnings = render_with_pool(pool, &json!({"format":format,"tiles":selected}))?;
        zip("pack", &root, &output)?;
        warnings
    } else {
        let selected = tiles(store, task, input, private)?;
        render_with_pool(
            pool,
            &json!({"format":format,"tiles":selected,"output":output}),
        )?
    };
    let key = id();
    let downloads = store.home.join("downloads");
    fs::create_dir_all(&downloads)?;
    fs::rename(dir.path(), downloads.join(&key))?;
    let mut result = json!({"filename":filename, "downloadUrl":format!("/downloads/{key}/{filename}"),
        "warnings":warnings});
    if private {
        result["path"] = json!(downloads.join(key).join(filename));
    }
    Ok(result)
}

// This schema intentionally has no service IDs, grants, listeners, commands,
// checkout paths, delivery plans, reservations or running operations. Stable
// IDs inside the task keep feedback, case histories and review references valid.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Session {
    version: u32,
    name: String,
    feature: String,
    story: String,
    standalone: bool,
    baseline: bool,
    head: String,
    base_hash: Option<String>,
    options: Value,
    execution: String,
    view: String,
    view_settings: Value,
    locked_id: Option<String>,
    part_locks: Vec<Value>,
    lock_history: Vec<Value>,
    #[serde(default)]
    materials: Vec<Value>,
    cases: Vec<Case>,
    revisions: Vec<Revision>,
    events: Vec<Event>,
}

fn options(value: &Value) -> Value {
    let mut result = json!({});
    for key in [
        "framework",
        "library",
        "starter",
        "explorer",
        "package",
        "fullProject",
        "component",
        "exportName",
        "theme",
        "args",
        "variant",
        "screen",
        "useApp",
    ] {
        if let Some(v) = value.get(key) {
            result[key] = v.clone()
        }
    }
    if value["publicResearch"] == false {
        result["publicResearch"] = json!(false);
    }
    if value["delivery"] == "review-only" {
        result["delivery"] = json!("review-only");
    }
    result
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn dir_has_non_dir(dir: &Path) -> Result<bool> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let meta = fs::symlink_metadata(entry.path())?;
        if meta.is_dir() {
            if dir_has_non_dir(&entry.path())? {
                return Ok(true);
            }
        } else {
            return Ok(true);
        }
    }
    Ok(false)
}

fn files_differ(a: &Path, b: &Path) -> Result<bool> {
    let mut fa = File::open(a)?;
    let mut fb = File::open(b)?;
    let mut ba = [0u8; 65536];
    let mut bb = [0u8; 65536];
    loop {
        let na = fa.read(&mut ba)?;
        let nb = fb.read(&mut bb)?;
        if na != nb || ba[..na] != bb[..nb] {
            return Ok(true);
        }
        if na == 0 {
            return Ok(false);
        }
    }
}

/// Fast pure-Rust equivalent of `git diff --quiet --no-index`: returns `true` iff
/// any file/symlink differs in presence, type, owner-execute bit, or bytes.
/// Empty directories on only one side are ignored, matching Git and `source::diff`.
fn trees_differ(base: &Path, candidate: &Path) -> Result<bool> {
    let mut names = BTreeSet::new();
    for dir in [base, candidate] {
        if dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            for entry in fs::read_dir(dir)? {
                names.insert(entry?.file_name());
            }
        }
    }
    for name in names {
        let a_path = base.join(&name);
        let b_path = candidate.join(&name);
        let a = fs::symlink_metadata(&a_path).ok();
        let b = fs::symlink_metadata(&b_path).ok();
        match (a, b) {
            (Some(ma), Some(mb)) => {
                if ma.is_dir() && mb.is_dir() {
                    if trees_differ(&a_path, &b_path)? {
                        return Ok(true);
                    }
                } else if ma.is_dir() || mb.is_dir() {
                    return Ok(true);
                } else if ma.is_symlink() && mb.is_symlink() {
                    if fs::read_link(&a_path)? != fs::read_link(&b_path)? {
                        return Ok(true);
                    }
                } else if ma.is_file() && mb.is_file() {
                    if ma.dev() == mb.dev() && ma.ino() == mb.ino() {
                        continue;
                    }
                    if ma.len() != mb.len()
                        || (ma.mode() & 0o100) != (mb.mode() & 0o100)
                        || files_differ(&a_path, &b_path)?
                    {
                        return Ok(true);
                    }
                } else {
                    return Ok(true);
                }
            }
            (Some(m), None) => {
                if !m.is_dir() || dir_has_non_dir(&a_path)? {
                    return Ok(true);
                }
            }
            (None, Some(m)) => {
                if !m.is_dir() || dir_has_non_dir(&b_path)? {
                    return Ok(true);
                }
            }
            (None, None) => {}
        }
    }
    Ok(false)
}

fn parallel_try_each_bounded<T: Sync>(
    items: &[T],
    min_parallel: usize,
    max_workers: usize,
    f: impl Fn(&T) -> Result<()> + Sync,
) -> Result<()> {
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .clamp(1, max_workers)
        .min(items.len());
    if workers <= 1 || items.len() < min_parallel {
        for item in items {
            f(item)?;
        }
        return Ok(());
    }
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let run_worker = || -> Result<()> {
        loop {
            if failed.load(Ordering::Relaxed) {
                break;
            }
            let idx = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = items.get(idx) else {
                break;
            };
            if let Err(err) = f(item) {
                failed.store(true, Ordering::Relaxed);
                return Err(err);
            }
        }
        Ok(())
    };
    let (caller_res, results): (Result<()>, Vec<Result<()>>) = std::thread::scope(|scope| {
        let handles: Vec<_> = (1..workers).map(|_| scope.spawn(run_worker)).collect();
        let caller = run_worker();
        let rest = handles
            .into_iter()
            .map(|h| h.join().expect("portable worker panicked"))
            .collect();
        (caller, rest)
    });
    caller_res?;
    for res in results {
        res?;
    }
    Ok(())
}

fn link_checked_tree(from: &Path, to: &Path) -> Result<()> {
    fn walk(from: &Path, to: &Path, rel: &Path) -> Result<()> {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            let name = entry.file_name();
            let next_rel = rel.join(&name);
            source::check_path(&next_rel)?;
            let src = entry.path();
            let dst = to.join(&name);
            let ft = entry.file_type()?;
            if ft.is_dir() {
                walk(&src, &dst, &next_rel)?;
            } else {
                ensure!(ft.is_file(), "Expected a regular file: {}", src.display());
                fs::hard_link(&src, &dst)?;
            }
        }
        Ok(())
    }
    ensure!(
        fs::symlink_metadata(from)?.is_dir(),
        "Expected a source directory: {}",
        from.display()
    );
    walk(from, to, Path::new(""))
}

/// Stage a built preview site for `artifact.export(format="html")`.
/// Copies `.html`/`.htm`/`.json` files independently (since `portable.ts` may
/// strip the preview bridge, inject theme/redirect scripts, or prune story
/// catalogs in place) and hardlinks immutable assets (`.js`, `.css`, fonts,
/// images) so zero asset bytes are duplicated and `portable.ts`'s inode-keyed
/// asset cache hits immediately.
fn stage_html_site(from: &Path, to: &Path) -> Result<()> {
    fn walk(from: &Path, to: &Path, rel: &Path) -> Result<()> {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            let name = entry.file_name();
            let next_rel = rel.join(&name);
            source::check_path(&next_rel)?;
            let src = entry.path();
            let dst = to.join(&name);
            let ft = entry.file_type()?;
            if ft.is_dir() {
                walk(&src, &dst, &next_rel)?;
            } else {
                ensure!(ft.is_file(), "Expected a regular file: {}", src.display());
                let editable = src.extension().and_then(|e| e.to_str()).is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("html")
                        || ext.eq_ignore_ascii_case("htm")
                        || ext.eq_ignore_ascii_case("json")
                });
                if editable || fs::hard_link(&src, &dst).is_err() {
                    source::independent_copy(&src, &dst)?;
                }
            }
        }
        Ok(())
    }
    ensure!(
        fs::symlink_metadata(from)?.is_dir(),
        "Expected a source directory: {}",
        from.display()
    );
    walk(from, to, Path::new(""))
}

fn validate_site_tree(dir: &Path, rel: &Path) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = rel.join(entry.file_name());
        source::check_path(&path)?;
        let ft = entry.file_type()?;
        if ft.is_dir() {
            validate_site_tree(&entry.path(), &path)?;
        } else {
            ensure!(
                ft.is_file(),
                "Expected a regular file: {}",
                entry.path().display()
            );
        }
    }
    Ok(())
}

fn move_site(from_site: &Path, to_site: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(from_site)?;
    ensure!(meta.is_dir(), "Missing preview site");
    validate_site_tree(from_site, Path::new(""))?;
    if fs::rename(from_site, to_site).is_err() {
        source::copy_tree(from_site, to_site)?;
    }
    Ok(())
}

fn validate_restored_tree(root: &Path) -> Result<()> {
    fn walk(root: &Path, dir: &Path, rel: &Path) -> Result<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = rel.join(entry.file_name());
            source::check_path(&path)?;
            let full = entry.path();
            let meta = fs::symlink_metadata(&full)?;
            if meta.is_dir() {
                walk(root, &full, &path)?;
            } else if meta.is_symlink() {
                let link = fs::read_link(&full)?;
                ensure!(
                    link.is_relative() && full.canonicalize()?.starts_with(root),
                    "Link escapes the checkout: {}",
                    path.display()
                );
            } else {
                ensure!(
                    meta.is_file(),
                    "Expected a regular file: {}",
                    full.display()
                );
            }
        }
        Ok(())
    }
    let canonical = root.canonicalize()?;
    walk(&canonical, &canonical, Path::new(""))
}

pub fn export_session(store: &Store, task: &Task) -> Result<Value> {
    ensure!(
        task.options.get("archive").is_none(),
        "Use the preserved archive to reopen recovered pages"
    );
    let scratch = tempfile::tempdir_in(&store.home)?;
    let base = store.snapshot(task, &task.revisions[0]);
    let base_hash = if task.standalone {
        None
    } else {
        Some(hash(&fs::read(store.manifest(task))?))
    };
    let mut data = Session {
        version: 1,
        name: task.name.clone(),
        feature: task.feature.clone(),
        story: task.story.clone(),
        standalone: task.standalone,
        baseline: task.baseline,
        head: task.head.clone(),
        base_hash,
        options: options(&task.options),
        execution: task.execution.clone(),
        view: if task.view.is_empty() {
            "component".into()
        } else {
            task.view.clone()
        },
        view_settings: if task.view_settings.is_object() {
            task.view_settings.clone()
        } else {
            json!({"sync":true})
        },
        locked_id: task.locked_id.clone(),
        part_locks: task.part_locks.clone(),
        lock_history: task.lock_history.clone(),
        materials: task.materials.clone(),
        cases: task.cases.clone(),
        revisions: task
            .revisions
            .iter()
            .filter(|r| r.role != "implementation")
            .cloned()
            .collect(),
        events: task
            .events
            .iter()
            .filter(|e| e.kind != "implement")
            .cloned()
            .collect(),
    };
    // A reference can be used by both the design and a private candidate.
    // Preserve the material and only the uses the receiving task can resolve.
    let retained: HashSet<_> = data.revisions.iter().map(|r| r.id.as_str()).collect();
    for material in &mut data.materials {
        if let Some(uses) = material["uses"].as_array_mut() {
            uses.retain(|entry| {
                entry["revisionId"]
                    .as_str()
                    .is_some_and(|id| retained.contains(id))
            });
        }
    }
    for event in &mut data.events {
        event.received_by = None;
        event.origin_status = None;
        if event.status == EventStatus::Received {
            event.status = EventStatus::Saved;
        }
    }
    let mut warnings = vec!["Private archive includes feedback, reference captures, images, static assets and source changes. Review before sharing.".to_owned()];
    if task.reconciliation.status().is_some() || task.reconciliation["supersededBy"].is_string() {
        data.options["delivery"] = json!("review-only");
        warnings.push("Delivery depends on another task. This copy is for review only.".into());
    }
    // Cross-project links, including borrowed examples, cannot acquire a live
    // binding to a task on the receiving installation. Retain the annotation.
    let mut detached = false;
    for item in data
        .part_locks
        .iter_mut()
        .chain(data.events.iter_mut().flat_map(|e| &mut e.references))
        .chain(data.revisions.iter_mut().flat_map(|r| &mut r.references))
    {
        let fields = item.as_object_mut().context("Invalid design reference")?;
        for key in ["imagePath", "patchPath", "source", "url"] {
            fields.remove(key);
        }
        if fields.remove("taskId").is_some_and(|key| key != task.id) {
            let revision = fields.remove("revisionId");
            let observation = fields.remove("observationId");
            fields.insert(
                "externalReference".into(),
                json!({"revisionId":revision, "observationId":observation}),
            );
            fields.insert("evidenceKind".into(), json!("unavailable"));
            detached = true;
        }
    }
    if detached {
        warnings.push("References to other tasks retain their annotations. Other tasks and their images stay on the original installation.".into());
    }
    if !task.standalone {
        warnings.push(format!(
            "Requires matching checkout {} and working files. Rebuilds require local dependencies.",
            task.head
        ));
    }
    enum ExportSource {
        Unchanged,
        ReusePatch(PathBuf),
        Sealed(PathBuf),
        CopyOrSeal {
            from: PathBuf,
            seal: bool,
            rev_id: String,
        },
    }
    struct ExportRevJob {
        index: usize,
        source_from: Option<ExportSource>,
        site_from: Option<PathBuf>,
    }
    let single_base = data
        .revisions
        .iter()
        .filter(|r| r.label == "Current")
        .count()
        == 1;
    let current_base_id = task.revisions[0].id.as_str();
    let mut rev_jobs = Vec::with_capacity(data.revisions.len());
    for (n, r) in data.revisions.iter().enumerate() {
        ensure!(
            r.status != RevisionStatus::Building,
            "Wait for builds to finish or cancel them before exporting"
        );
        let source_from = if n > 0 {
            let editable_or_unbuilt =
                r.editable() || (r.status == RevisionStatus::Superseded && r.preview.is_none());
            if editable_or_unbuilt {
                let mut from = store.working_copy(task, r);
                // A redirected slot may exist before its first reservation copies
                // the parent. Its source is still the parent's sealed snapshot.
                if r.status == RevisionStatus::Draft
                    && !from.try_exists()?
                    && let Some(parent) = &r.parent
                {
                    from = store.snapshot(task, task.revision(parent)?);
                }
                let seal = r.working_copy.as_ref().is_some_and(|c| c.scope.is_some())
                    && from == store.working_copy(task, r)
                    && from.is_dir();
                if !seal && from == base && base.is_dir() {
                    Some(ExportSource::Unchanged)
                } else {
                    Some(ExportSource::CopyOrSeal {
                        from,
                        seal,
                        rev_id: r.id.clone(),
                    })
                }
            } else {
                let from = store.snapshot(task, r);
                let same_base = r.base_id.as_deref() == Some(current_base_id)
                    || (r.base_id.is_none() && single_base);
                let saved_patch = from.with_file_name("changes.patch");
                if r.label != "Current"
                    && r.attempt.is_some()
                    && same_base
                    && from.symlink_metadata().is_ok_and(|m| m.is_dir())
                    && saved_patch
                        .symlink_metadata()
                        .is_ok_and(|m| m.is_file() && m.len() > 0)
                {
                    Some(ExportSource::ReusePatch(saved_patch))
                } else if from == base && base.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                    Some(ExportSource::Unchanged)
                } else if from.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                    Some(ExportSource::Sealed(from))
                } else {
                    Some(ExportSource::CopyOrSeal {
                        from,
                        seal: false,
                        rev_id: r.id.clone(),
                    })
                }
            }
        } else {
            None
        };
        let site_from = if r.preview.is_some() {
            Some(site(store, r)?)
        } else {
            None
        };
        rev_jobs.push(ExportRevJob {
            index: n,
            source_from,
            site_from,
        });
    }
    let mut seen_evidence: HashSet<String> = HashSet::new();
    let mut unique_evidence: Vec<(usize, usize, String)> = Vec::new();
    for (r_idx, r) in data.revisions.iter_mut().enumerate() {
        let mut previous = HashMap::new();
        for (o_idx, obs) in r.observations.iter_mut().enumerate() {
            // Older evidence stays historical. It must not be accepted for a
            // pending review of the most recent attempt after a retry.
            if Some(&obs.attempt) == r.attempt.as_ref() && r.preview.is_some() {
                obs.attempt.clear();
            } else {
                obs.attempt = previous
                    .entry(obs.attempt.clone())
                    .or_insert_with(id)
                    .clone();
            }
            if let Some(digest) = &obs.hash {
                ensure!(hex(digest, 64), "Invalid evidence hash");
                if seen_evidence.insert(digest.clone()) {
                    unique_evidence.push((r_idx, o_idx, digest.clone()));
                }
            }
        }
        r.attempt = None;
        r.working_copy = None;
        r.error = None;
    }

    // Fast zero-staging path: prepare any generated patches, walk sites/base/materials,
    // and validate evidence images in parallel, then pack directly into session.zip
    // without creating a staging directory of hardlinks. Falls back to the staging
    // directory + Python ZIP only if any archive filename is non-ASCII.
    let patches_dir = scratch.path().join("patches");
    let needs_patch_dir = rev_jobs.iter().any(|j| {
        matches!(
            j.source_from,
            Some(ExportSource::Sealed(_) | ExportSource::CopyOrSeal { .. })
        )
    });
    if needs_patch_dir {
        fs::create_dir(&patches_dir)?;
    }
    let materials_dir = (!task.materials.is_empty()).then(|| scratch.path().join("materials"));
    if let Some(dir) = &materials_dir {
        fs::create_dir(dir)?;
    }

    struct PreparedRev {
        patch_path: Option<PathBuf>,
        site_entries: Option<Vec<PackEntry>>,
        non_ascii_site: bool,
    }
    let rev_slots: Vec<std::sync::Mutex<Option<PreparedRev>>> = (0..rev_jobs.len())
        .map(|_| std::sync::Mutex::new(None))
        .collect();
    let evidence_slots: Vec<std::sync::Mutex<Option<PackEntry>>> = (0..unique_evidence.len())
        .map(|_| std::sync::Mutex::new(None))
        .collect();
    let evidence_indices: Vec<usize> = (0..unique_evidence.len()).collect();

    let (revs_res, ev_res, mat_res, base_res) = std::thread::scope(|scope| {
        let rev_h = scope.spawn(|| -> Result<()> {
            parallel_try_each_bounded(&rev_jobs, 2, 12, |job| {
                let patch_path = match &job.source_from {
                    None | Some(ExportSource::Unchanged) => None,
                    Some(ExportSource::ReusePatch(saved_patch)) => Some(saved_patch.clone()),
                    Some(ExportSource::Sealed(from)) => {
                        if trees_differ(&base, from)? {
                            let dst = patches_dir.join(format!("{}.patch", job.index));
                            source::diff(&base, from, &dst)?;
                            Some(dst)
                        } else {
                            None
                        }
                    }
                    Some(ExportSource::CopyOrSeal { from, seal, rev_id }) => {
                        // Capture an editable draft separately from its failed build. An
                        // untouched reservation needs only the base, with no patch.
                        let temp = tempfile::tempdir_in(&store.home)?;
                        let candidate = temp.path().join("source");
                        if *seal {
                            store.seal(task, task.revision(rev_id)?, &candidate)?;
                        } else {
                            source::copy_tree(from, &candidate)?;
                        }
                        if trees_differ(&base, &candidate)? {
                            let dst = patches_dir.join(format!("{}.patch", job.index));
                            source::diff(&base, &candidate, &dst)?;
                            Some(dst)
                        } else {
                            None
                        }
                    }
                };
                let (site_entries, non_ascii_site) = if let Some(site_src) = &job.site_from {
                    let mut list = Vec::new();
                    let prefix = format!("{}/site", job.index);
                    match walk_zip_pack_dir_prefixed(site_src, site_src, &prefix, false, &mut list)?
                    {
                        Some(()) => (Some(list), false),
                        None => (None, true),
                    }
                } else {
                    (None, false)
                };
                *rev_slots[job.index].lock().unwrap() = Some(PreparedRev {
                    patch_path,
                    site_entries,
                    non_ascii_site,
                });
                Ok(())
            })
        });
        let ev_h = scope.spawn(|| -> Result<()> {
            parallel_try_each_bounded(&evidence_indices, 2, 8, |&idx| {
                let (r_idx, o_idx, ref digest) = unique_evidence[idx];
                let obs = &data.revisions[r_idx].observations[o_idx];
                let path = store.image(task, obs)?;
                let meta = fs::symlink_metadata(&path)?;
                ensure!(
                    meta.is_file(),
                    "Expected an ordinary evidence image: {}",
                    path.display()
                );
                *evidence_slots[idx].lock().unwrap() = Some(PackEntry {
                    source: PackSource::File {
                        path,
                        dev: meta.dev(),
                        ino: meta.ino(),
                    },
                    name: format!("evidence/{digest}.png"),
                    size: meta.len(),
                    mode: (meta.mode() & 0xFFFF) | 0o100000,
                });
                Ok(())
            })
        });
        let mat_h = scope.spawn(|| -> Result<Option<Vec<PackEntry>>> {
            let Some(dir) = &materials_dir else {
                return Ok(Some(Vec::new()));
            };
            crate::references::export(store, task, dir)?;
            let mut entries = Vec::new();
            match walk_zip_pack_dir_prefixed(dir, dir, "evidence", false, &mut entries)? {
                Some(()) => Ok(Some(entries)),
                None => Ok(None),
            }
        });
        let base_h = scope.spawn(|| -> Result<Option<Vec<PackEntry>>> {
            if !task.standalone {
                return Ok(Some(Vec::new()));
            }
            ensure!(
                fs::symlink_metadata(&base)?.is_dir(),
                "Expected a source directory: {}",
                base.display()
            );
            let mut entries = Vec::new();
            match walk_zip_pack_dir_prefixed(&base, &base, "base", true, &mut entries)? {
                Some(()) => Ok(Some(entries)),
                None => Ok(None),
            }
        });
        (
            rev_h.join().unwrap(),
            ev_h.join().unwrap(),
            mat_h.join().unwrap(),
            base_h.join().unwrap(),
        )
    });
    revs_res?;
    ev_res?;
    let mat_entries = mat_res?;
    let base_entries = base_res?;

    let mut prepared_revs: Vec<PreparedRev> = rev_slots
        .into_iter()
        .map(|slot| slot.into_inner().unwrap().unwrap())
        .collect();
    let evidence_entries: Vec<PackEntry> = evidence_slots
        .into_iter()
        .map(|slot| slot.into_inner().unwrap().unwrap())
        .collect();

    let all_ascii = mat_entries.is_some()
        && base_entries.is_some()
        && !prepared_revs.iter().any(|r| r.non_ascii_site);

    let session_json_bytes = serde_json::to_vec_pretty(&data)?;
    let filename = "session.zip";
    let dest = store.home.join("exports").join(id());
    let file = scratch.path().join(filename);

    if all_ascii {
        let mut entries: Vec<PackEntry> = Vec::new();
        if let Some(base_list) = base_entries {
            entries.extend(base_list);
        }
        let mut seen_evidence_names: HashSet<String> = HashSet::new();
        if let Some(mat_list) = mat_entries {
            for entry in mat_list {
                seen_evidence_names.insert(entry.name.clone());
                entries.push(entry);
            }
        }
        for entry in evidence_entries {
            if seen_evidence_names.insert(entry.name.clone()) {
                entries.push(entry);
            }
        }
        for (n, rev) in prepared_revs.iter_mut().enumerate() {
            if let Some(patch_path) = rev.patch_path.take() {
                let meta = fs::symlink_metadata(&patch_path)?;
                ensure!(
                    meta.is_file(),
                    "Expected a regular patch file: {}",
                    patch_path.display()
                );
                entries.push(PackEntry {
                    source: PackSource::File {
                        path: patch_path,
                        dev: meta.dev(),
                        ino: meta.ino(),
                    },
                    name: format!("{n}/changes.patch"),
                    size: meta.len(),
                    mode: (meta.mode() & 0xFFFF) | 0o100000,
                });
            }
            if let Some(site_list) = rev.site_entries.take() {
                entries.extend(site_list);
            }
        }
        let json_len = session_json_bytes.len() as u64;
        entries.push(PackEntry {
            source: PackSource::Bytes(session_json_bytes),
            name: "session.json".into(),
            size: json_len,
            mode: 0o100644,
        });
        entries.sort_by(|a, b| a.name.split('/').cmp(b.name.split('/')));
        let mut total_size = 0u64;
        let mut seen = HashSet::with_capacity(entries.len());
        for entry in &entries {
            check_zip_path(&entry.name, entry.size, &mut total_size, &mut seen)?;
        }
        let out_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&file)?;
        let write_res = zip_pack_write(out_file, &entries, true);
        if write_res.is_err() {
            let _ = fs::remove_file(&file);
        }
        write_res?;
    } else {
        // Fallback staging directory for archives with non-ASCII filenames.
        let dir = scratch.path().join("session");
        let evidence = dir.join("evidence");
        fs::create_dir_all(&evidence)?;
        if let Some(mat_dir) = &materials_dir {
            for item in fs::read_dir(mat_dir)? {
                let item = item?;
                let dst = evidence.join(item.file_name());
                fs::hard_link(item.path(), &dst)
                    .or_else(|_| fs::copy(item.path(), &dst).map(|_| ()))?;
            }
        }
        if task.standalone {
            let base_dst = dir.join("base");
            if link_checked_tree(&base, &base_dst).is_err() {
                let _ = fs::remove_dir_all(&base_dst);
                source::copy_tree(&base, &base_dst)?;
            }
        }
        for (n, rev) in prepared_revs.iter().enumerate() {
            let folder = dir.join(n.to_string());
            fs::create_dir(&folder)?;
            if let Some(patch_path) = &rev.patch_path {
                let dst = folder.join("changes.patch");
                fs::hard_link(patch_path, &dst)
                    .or_else(|_| fs::copy(patch_path, &dst).map(|_| ()))?;
            }
            if let Some(site_src) = &rev_jobs[n].site_from {
                let site_dst = folder.join("site");
                if link_site(site_src, &site_dst).is_err() {
                    let _ = fs::remove_dir_all(&site_dst);
                    source::copy_tree(site_src, &site_dst)?;
                }
            }
        }
        for entry in &evidence_entries {
            if let PackSource::File { path, .. } = &entry.source {
                let dst = dir.join(&entry.name);
                if !dst.exists() {
                    fs::hard_link(path, &dst).or_else(|_| fs::copy(path, &dst).map(|_| ()))?;
                }
            }
        }
        fs::write(dir.join("session.json"), &session_json_bytes)?;
        zip("session-pack", &dir, &file)?;
    }

    fs::create_dir_all(&dest)?;
    let path = dest.join(filename);
    fs::rename(file, &path)?;
    Ok(json!({"path":path,"filename":filename,"warnings":warnings}))
}

fn check_references(task: &Task) -> Result<()> {
    let revision = |key: &str| task.revision(key);
    let reference = |rid: Option<&str>, oid: Option<&str>| -> Result<()> {
        let r = rid.map(revision).transpose()?;
        if let Some(key) = oid {
            ensure!(
                r.is_some_and(|r| r.observations.iter().any(|o| o.id == key)),
                "Observation outside the referenced revision"
            );
        }
        Ok(())
    };
    if let Some(key) = &task.locked_id {
        ensure!(
            revision(key)?.status == RevisionStatus::Ready,
            "Missing reviewed direction"
        );
    }
    let mut keys = HashSet::new();
    for c in &task.cases {
        ensure!(!c.id.is_empty() && keys.insert(&c.id), "Invalid case ID");
        reference(c.revision_id.as_deref(), c.observation_id.as_deref())?;
        // A combined design may retain historical revision IDs from another
        // task. These are provenance only. The live revision was checked above.
        ensure!(
            c.history.iter().all(|key| hex(key, 32)),
            "Invalid case history"
        );
    }
    for r in &task.revisions {
        for key in [&r.parent, &r.previous_id, &r.base_id]
            .into_iter()
            .flatten()
        {
            revision(key)?;
        }
        for key in [&r.review, &r.screen_review].into_iter().flatten() {
            reference(Some(&r.id), Some(key))?;
        }
    }
    for e in &task.events {
        ensure!(
            hex(&e.id, 32)
                && e.received_by.is_none()
                && matches!(e.status, EventStatus::Saved | EventStatus::Acted)
                && e.count.is_none_or(|n| (1..=26).contains(&n)),
            "Invalid feedback record"
        );
        reference(e.revision_id.as_deref(), e.observation_id.as_deref())?;
        for key in e.result_id.iter().chain(&e.result_ids) {
            revision(key)?;
        }
    }
    for item in task
        .part_locks
        .iter()
        .chain(task.events.iter().flat_map(|e| &e.references))
        .chain(task.revisions.iter().flat_map(|r| &r.references))
    {
        ensure!(
            item.is_object()
                && ["taskId", "imagePath", "patchPath", "source", "url"]
                    .iter()
                    .all(|key| item.get(key).is_none()),
            "Session reference cannot bind to external work"
        );
        reference(item["revisionId"].as_str(), item["observationId"].as_str())?;
    }
    Ok(())
}

// Only remove paths created by this import. Publish the task after the source,
// static sites, evidence and reference checks have all completed.
fn publish(
    store: &Store,
    mut task: Task,
    populate: impl FnOnce(&mut Task, &mut Vec<PathBuf>) -> Result<()>,
) -> Result<Task> {
    let root = store.root(&task);
    fs::create_dir(&root)?;
    let mut dirs = vec![root];
    if let Err(e) = populate(&mut task, &mut dirs).and_then(|_| store.insert(&task)) {
        for dir in dirs {
            let _ = fs::remove_dir_all(dir);
        }
        return Err(e);
    }
    Ok(task)
}

fn job(store: &Store, dirs: &mut Vec<PathBuf>) -> Result<(String, PathBuf)> {
    let key = id();
    let dir = store.home.join("jobs").join(&key);
    fs::create_dir(&dir)?;
    let site = dir.join("site");
    dirs.push(dir);
    Ok((key, site))
}

struct SimpleFilePatch {
    rel: PathBuf,
    expected_exec: bool,
    hunks: Vec<SimpleHunk>,
}

struct SimpleHunk {
    old_start: usize,
    old_count: usize,
    new_start: usize,
    new_count: usize,
    ops: Vec<HunkOp>,
}

enum HunkOp {
    Context(Vec<u8>),
    Remove(Vec<u8>),
    Add(Vec<u8>),
}

fn parse_hunk_range(spec: &str) -> Option<(usize, usize)> {
    if let Some((start, count)) = spec.split_once(',') {
        Some((start.parse().ok()?, count.parse().ok()?))
    } else {
        Some((spec.parse().ok()?, 1))
    }
}

/// Strictly parses canonical `git diff` unified patches that only modify existing
/// regular files in place without mode changes, renames, creations, deletions,
/// binary payloads, or C-quoted paths. Returns `None` for anything else so callers
/// fall back to `git apply`.
fn parse_simple_unified_patch(raw: &[u8]) -> Option<Vec<SimpleFilePatch>> {
    if raw.is_empty() || !raw.ends_with(b"\n") {
        return None;
    }
    let lines: Vec<&[u8]> = raw.split_inclusive(|&b| b == b'\n').collect();
    let mut i = 0usize;
    let mut files = Vec::new();
    let mut prev_rel: Option<String> = None;

    while i < lines.len() {
        let body = lines[i].strip_prefix(b"diff --git ")?.strip_suffix(b"\n")?;
        if body.len() % 2 == 0 {
            return None;
        }
        let mid = body.len() / 2;
        if body[mid] != b' ' {
            return None;
        }
        let left = body[..mid].strip_prefix(b"a/")?;
        let right = body[mid + 1..].strip_prefix(b"b/")?;
        if left != right || left.is_empty() {
            return None;
        }
        let rel_str = std::str::from_utf8(left).ok()?;
        if rel_str.starts_with('"') || rel_str.bytes().any(|b| b < 32 || b == b'\\') {
            return None;
        }
        if let Some(prev) = &prev_rel
            && rel_str <= prev.as_str()
        {
            return None;
        }
        let rel = PathBuf::from(rel_str);
        if source::check_path(&rel).is_err() {
            return None;
        }
        prev_rel = Some(rel_str.to_owned());
        i += 1;

        let idx_line = lines.get(i)?.strip_prefix(b"index ")?.strip_suffix(b"\n")?;
        let sp = idx_line.iter().position(|&b| b == b' ')?;
        let hashes_part = &idx_line[..sp];
        let mode_part = &idx_line[sp + 1..];
        let dots = hashes_part.windows(2).position(|w| w == b"..")?;
        let old_hex = &hashes_part[..dots];
        let new_hex = &hashes_part[dots + 2..];
        if old_hex.len() < 7
            || new_hex.len() < 7
            || !old_hex.iter().all(u8::is_ascii_hexdigit)
            || !new_hex.iter().all(u8::is_ascii_hexdigit)
        {
            return None;
        }
        let expected_exec = match mode_part {
            b"100644" => false,
            b"100755" => true,
            _ => return None,
        };
        i += 1;

        let minus = lines.get(i)?.strip_prefix(b"--- a/")?.strip_suffix(b"\n")?;
        if minus != left {
            return None;
        }
        i += 1;
        let plus = lines.get(i)?.strip_prefix(b"+++ b/")?.strip_suffix(b"\n")?;
        if plus != left {
            return None;
        }
        i += 1;

        let mut hunks = Vec::new();
        while i < lines.len() && lines[i].starts_with(b"@@ ") {
            let hdr = lines[i].strip_prefix(b"@@ ")?.strip_suffix(b"\n")?;
            let end_at = hdr.windows(3).position(|w| w == b" @@")?;
            let range_spec = std::str::from_utf8(&hdr[..end_at]).ok()?;
            let (old_spec, new_spec) = range_spec.split_once(' ')?;
            let (old_start, old_count) = parse_hunk_range(old_spec.strip_prefix('-')?)?;
            let (new_start, new_count) = parse_hunk_range(new_spec.strip_prefix('+')?)?;
            i += 1;

            let mut ops = Vec::new();
            let mut seen_old = 0usize;
            let mut seen_new = 0usize;
            while seen_old < old_count || seen_new < new_count {
                let line = *lines.get(i)?;
                let (&tag, rest) = line.split_first()?;
                i += 1;
                let mut content = rest.to_vec();
                if lines
                    .get(i)
                    .is_some_and(|l| *l == b"\\ No newline at end of file\n")
                {
                    if content.pop() != Some(b'\n') {
                        return None;
                    }
                    i += 1;
                }
                match tag {
                    b' ' => {
                        seen_old += 1;
                        seen_new += 1;
                        ops.push(HunkOp::Context(content));
                    }
                    b'-' => {
                        seen_old += 1;
                        ops.push(HunkOp::Remove(content));
                    }
                    b'+' => {
                        seen_new += 1;
                        ops.push(HunkOp::Add(content));
                    }
                    _ => return None,
                }
            }
            if seen_old != old_count || seen_new != new_count {
                return None;
            }
            hunks.push(SimpleHunk {
                old_start,
                old_count,
                new_start,
                new_count,
                ops,
            });
        }
        if hunks.is_empty() {
            return None;
        }
        files.push(SimpleFilePatch {
            rel,
            expected_exec,
            hunks,
        });
    }

    (!files.is_empty()).then_some(files)
}

fn apply_file_hunks(old_bytes: &[u8], hunks: &[SimpleHunk]) -> Option<Vec<u8>> {
    let old_lines: Vec<&[u8]> = old_bytes.split_inclusive(|&b| b == b'\n').collect();
    let mut out = Vec::with_capacity(old_bytes.len());
    let mut cursor = 0usize;
    let mut out_lines = 0usize;
    for hunk in hunks {
        let target_idx = if hunk.old_count == 0 {
            hunk.old_start
        } else {
            hunk.old_start.checked_sub(1)?
        };
        if target_idx < cursor || target_idx.checked_add(hunk.old_count)? > old_lines.len() {
            return None;
        }
        for line in &old_lines[cursor..target_idx] {
            out.extend_from_slice(line);
            out_lines += 1;
        }
        cursor = target_idx;
        let expected_new_start = if hunk.new_count == 0 {
            out_lines
        } else {
            out_lines + 1
        };
        if hunk.new_start != expected_new_start {
            return None;
        }
        for op in &hunk.ops {
            match op {
                HunkOp::Context(line) => {
                    if *old_lines.get(cursor)? != line.as_slice() {
                        return None;
                    }
                    out.extend_from_slice(line);
                    cursor += 1;
                    out_lines += 1;
                }
                HunkOp::Remove(line) => {
                    if *old_lines.get(cursor)? != line.as_slice() {
                        return None;
                    }
                    cursor += 1;
                }
                HunkOp::Add(line) => {
                    out.extend_from_slice(line);
                    out_lines += 1;
                }
            }
        }
    }
    for line in &old_lines[cursor..] {
        out.extend_from_slice(line);
    }
    Some(out)
}

fn try_apply_simple_patch_bytes(
    base_canon: &Path,
    raw: &[u8],
    to: &Path,
    hardlink_unchanged: bool,
) -> Result<bool> {
    let Some(file_patches) = parse_simple_unified_patch(raw) else {
        return Ok(false);
    };
    let mut replacements: HashMap<PathBuf, (Vec<u8>, fs::Permissions)> =
        HashMap::with_capacity(file_patches.len());
    for fp in file_patches {
        let src = base_canon.join(&fp.rel);
        let Ok(meta) = fs::symlink_metadata(&src) else {
            return Ok(false);
        };
        if !meta.is_file() || src.canonicalize().ok().as_deref() != Some(src.as_path()) {
            return Ok(false);
        }
        if ((meta.permissions().mode() & 0o100) != 0) != fp.expected_exec {
            return Ok(false);
        }
        let old_bytes = fs::read(&src)?;
        let Some(new_bytes) = apply_file_hunks(&old_bytes, &fp.hunks) else {
            return Ok(false);
        };
        if new_bytes == old_bytes {
            return Ok(false);
        }
        replacements.insert(fp.rel, (new_bytes, meta.permissions()));
    }

    let mut applied_count = 0usize;
    fn materialize(
        base_canon: &Path,
        dir: &Path,
        rel: &Path,
        to_dir: &Path,
        replacements: &HashMap<PathBuf, (Vec<u8>, fs::Permissions)>,
        hardlink_unchanged: bool,
        applied_count: &mut usize,
    ) -> Result<bool> {
        fs::create_dir(to_dir)?;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let next_rel = rel.join(&name);
            source::check_path(&next_rel)?;
            let src = entry.path();
            let dst = to_dir.join(&name);
            let meta = fs::symlink_metadata(&src)?;
            if meta.is_dir() {
                if !materialize(
                    base_canon,
                    &src,
                    &next_rel,
                    &dst,
                    replacements,
                    hardlink_unchanged,
                    applied_count,
                )? {
                    return Ok(false);
                }
            } else if meta.is_symlink() {
                let link = fs::read_link(&src)?;
                ensure!(
                    link.is_relative() && src.canonicalize()?.starts_with(base_canon),
                    "Link escapes the checkout: {}",
                    next_rel.display()
                );
                std::os::unix::fs::symlink(&link, &dst)?;
            } else if meta.is_file() {
                if let Some((new_bytes, perms)) = replacements.get(&next_rel) {
                    let mut out = OpenOptions::new().write(true).create_new(true).open(&dst)?;
                    out.write_all(new_bytes)?;
                    out.set_permissions(perms.clone())?;
                    *applied_count += 1;
                } else if !hardlink_unchanged || fs::hard_link(&src, &dst).is_err() {
                    source::independent_copy(&src, &dst)?;
                }
            } else {
                return Ok(false);
            }
        }
        Ok(true)
    }

    let ok = match materialize(
        base_canon,
        base_canon,
        Path::new(""),
        to,
        &replacements,
        hardlink_unchanged,
        &mut applied_count,
    ) {
        Ok(done) if done && applied_count == replacements.len() => true,
        Ok(_) => {
            let _ = fs::remove_dir_all(to);
            false
        }
        Err(err) => {
            let _ = fs::remove_dir_all(to);
            return Err(err);
        }
    };
    Ok(ok)
}

fn try_apply_simple_patch(
    base: &Path,
    patch: &Path,
    to: &Path,
    hardlink_unchanged: bool,
) -> Result<bool> {
    let raw = fs::read(patch)?;
    let base_canon = base.canonicalize()?;
    try_apply_simple_patch_bytes(&base_canon, &raw, to, hardlink_unchanged)
}

fn restore_source_bytes(
    base: &Path,
    base_canon: &Path,
    patch_bytes: Option<&[u8]>,
    to: &Path,
    hardlink_unchanged: bool,
) -> Result<bool> {
    let Some(raw) = patch_bytes else {
        source::copy_tree(base, to)?;
        return Ok(false);
    };
    if try_apply_simple_patch_bytes(base_canon, raw, to, hardlink_unchanged)? {
        return Ok(true);
    }
    // Never apply archive input in the user's checkout, even for validation.
    // Re-check the resulting tree using the normal capture restrictions.
    let temp = match to.parent() {
        Some(parent) => tempfile::tempdir_in(parent)?,
        None => tempfile::tempdir()?,
    };
    let patch_file = temp.path().join("changes.patch");
    fs::write(&patch_file, raw)?;
    let candidate = temp.path().join("candidate");
    source::copy_tree(base, &candidate)?;
    run(
        "apply",
        Command::new("git")
            .current_dir(&candidate)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env("GIT_CEILING_DIRECTORIES", temp.path())
            .args(["apply", "--binary", "--whitespace=nowarn", "--"])
            .arg(&patch_file),
    )
    .context("Cannot restore source changes against this base")?;
    validate_restored_tree(&candidate)?;
    if fs::rename(&candidate, to).is_err() {
        source::copy_tree(&candidate, to)?;
    }
    Ok(false)
}

fn restore_source(base: &Path, patch: &Path, to: &Path, hardlink_unchanged: bool) -> Result<bool> {
    if !patch.exists() {
        source::copy_tree(base, to)?;
        return Ok(false);
    }
    if try_apply_simple_patch(base, patch, to, hardlink_unchanged)? {
        return Ok(true);
    }
    // Never apply archive input in the user's checkout, even for validation.
    // Re-check the resulting tree using the normal capture restrictions.
    let temp = match to.parent() {
        Some(parent) => tempfile::tempdir_in(parent)?,
        None => tempfile::tempdir()?,
    };
    let candidate = temp.path().join("candidate");
    source::copy_tree(base, &candidate)?;
    run(
        "apply",
        Command::new("git")
            .current_dir(&candidate)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env("GIT_CEILING_DIRECTORIES", temp.path())
            .args(["apply", "--binary", "--whitespace=nowarn", "--"])
            .arg(patch),
    )
    .context("Cannot restore source changes against this base")?;
    validate_restored_tree(&candidate)?;
    if fs::rename(&candidate, to).is_err() {
        source::copy_tree(&candidate, to)?;
    }
    Ok(false)
}

fn build_imported_task(
    data: Session,
    input: &Value,
) -> Result<(Task, usize, String, Option<String>)> {
    ensure!(
        data.version == 1 && !data.revisions.is_empty() && data.view_settings.is_object(),
        "Unsupported or empty session"
    );
    ensure!(
        data.revisions.iter().all(|r| r.role != "implementation")
            && data.events.iter().all(|e| e.kind != "implement"),
        "Request a fresh implementation in the destination checkout"
    );
    let checkout = if data.standalone {
        PathBuf::new()
    } else {
        Path::new(arg(input, "checkout")?).canonicalize()?
    };
    let mut task = Task::new(
        &json!({
            "name":data.name, "feature":data.feature, "story":data.story, "view":data.view,
            "execution":data.execution, "baseline":data.baseline, "standalone":data.standalone,
            "host":input["host"], "sessionId":input["sessionId"], "marker":input["marker"],
            "policy":"verified", "options":options(&data.options)
        }),
        checkout,
        String::new(),
        String::new(),
    )?;
    task.decide("reviewer", true)?;
    task.revisions = data.revisions;
    task.events = data.events;
    task.cases = data.cases;
    task.locked_id = data.locked_id;
    task.lock_history = data.lock_history;
    task.materials = data.materials;
    task.part_locks = data.part_locks;
    task.view_settings = data.view_settings;
    // Refresh prepends a new Current and keeps each historical base. Only
    // this contiguous chain may own a <revision>/source baseline directory.
    let bases = task
        .revisions
        .iter()
        .take_while(|r| r.label == "Current")
        .count();
    ensure!(bases > 0, "Missing current base");
    let base_ids: HashSet<_> = task.revisions[..bases].iter().map(|r| &r.id).collect();
    let mut keys = HashSet::new();
    for (n, r) in task.revisions.iter().enumerate() {
        if n < bases {
            ensure!(
                r.superseded == (n > 0)
                    && r.previous_id.as_ref() == task.revisions[..bases].get(n + 1).map(|r| &r.id)
                    && r.base_id.is_none(),
                "Invalid baseline history"
            );
        }
        ensure!(
            hex(&r.id, 32)
                && keys.insert(&r.id)
                && (n < bases) == (r.label == "Current")
                && r.base_id.as_ref().is_none_or(|key| base_ids.contains(key))
                && r.attempt.is_none()
                && r.working_copy.is_none()
                && r.rejected_digest.as_ref().is_none_or(|d| hex(d, 64))
                && (r.editable()
                    || matches!(
                        r.status,
                        RevisionStatus::Ready
                            | RevisionStatus::Pending
                            | RevisionStatus::Superseded
                    )),
            "Invalid revision record"
        );
        for path in r.preview.iter().chain(&r.screen_preview) {
            route(path)?;
        }
        for row in r.catalog.iter() {
            route(arg(row, "path")?)?;
            if let Some(path) = row["screenPath"].as_str() {
                route(path)?;
            }
        }
        for obs in &r.observations {
            ensure!(
                hex(&obs.id, 32)
                    && keys.insert(&obs.id)
                    && obs.revision_id == r.id
                    && (obs.attempt.is_empty() || hex(&obs.attempt, 32))
                    && obs.hash.as_ref().is_none_or(|v| hex(v, 64)),
                "Invalid session observation"
            );
        }
    }
    check_references(&task)?;
    Ok((task, bases, data.head, data.base_hash))
}

struct ParsedInmemZipEntry {
    entry: UnpackEntry,
    data_off: usize,
    data_end: usize,
}

/// Validates EOCD, Central Directory, every security check, and every Local File
/// Header of an in-memory pure-ASCII ZIP_STORED archive. Returns `Ok(None)` if
/// the archive uses DEFLATE, non-ASCII names, ZIP64, or data descriptors so the
/// caller falls back cleanly to `zip("session-unpack", ...)`.
fn parse_inmem_stored_zip(buf: &[u8]) -> Result<Option<Vec<ParsedInmemZipEntry>>> {
    let archive_len = buf.len() as u64;
    ensure!(archive_len <= ZIP_LIMIT, "ZIP exceeds 512 MiB");
    if archive_len < 22 {
        return Ok(None);
    }
    let tail_len = archive_len.min(22 + 65535) as usize;
    let tail_start = archive_len - tail_len as u64;
    let tail = &buf[tail_start as usize..];
    let Some((_eocd_offset, total_entries, cd_size, cd_offset)) = find_eocd(tail, tail_start)
    else {
        return Ok(None);
    };
    let cd = &buf[cd_offset as usize..(cd_offset as usize + cd_size as usize)];

    let mut entries = Vec::with_capacity(usize::from(total_entries));
    let mut seen = HashSet::with_capacity(usize::from(total_entries));
    let mut total_size = 0u64;
    let mut pos = 0usize;
    let mut needs_python = false;
    for _ in 0..total_entries {
        if pos + 46 > cd.len() || &cd[pos..pos + 4] != b"PK\x01\x02" {
            return Ok(None);
        }
        let flags = read_u16_le(cd, pos + 8);
        let method = read_u16_le(cd, pos + 10);
        let crc = read_u32_le(cd, pos + 16);
        let comp_size = read_u32_le(cd, pos + 20);
        let uncomp_size = read_u32_le(cd, pos + 24);
        let name_len = usize::from(read_u16_le(cd, pos + 28));
        let extra_len = usize::from(read_u16_le(cd, pos + 30));
        let comment_len = usize::from(read_u16_le(cd, pos + 32));
        let external_attr = read_u32_le(cd, pos + 38);
        let local_offset = read_u32_le(cd, pos + 42);
        if pos + 46 + name_len + extra_len + comment_len > cd.len() {
            return Ok(None);
        }
        let raw_name = &cd[pos + 46..pos + 46 + name_len];
        pos += 46 + name_len + extra_len + comment_len;

        if comp_size == 0xFFFF_FFFF || uncomp_size == 0xFFFF_FFFF || local_offset == 0xFFFF_FFFF {
            return Ok(None);
        }
        if !raw_name.is_ascii() {
            return Ok(None);
        }
        let name = std::str::from_utf8(raw_name).unwrap();
        if let Some(nul) = name.find('\0') {
            let truncated = &name[..nul];
            let check_name = truncated.strip_suffix('/').unwrap_or(truncated);
            check_zip_path(
                check_name,
                u64::from(uncomp_size),
                &mut total_size,
                &mut seen,
            )?;
            bail!("Unsupported ZIP entry '{truncated}'");
        }
        let is_dir = name.ends_with('/');
        let check_name = if is_dir {
            &name[..name.len() - 1]
        } else {
            name
        };
        check_zip_path(
            check_name,
            u64::from(uncomp_size),
            &mut total_size,
            &mut seen,
        )?;
        let file_type = (external_attr >> 16) & 0o170000;
        if (flags & 1) != 0
            || !matches!(method, 0 | 8)
            || !matches!(file_type, 0 | 0o100000 | 0o040000)
        {
            bail!("Unsupported ZIP entry '{name}'");
        }
        if method == 8 || (flags & 0x08) != 0 || comp_size != uncomp_size {
            needs_python = true;
        }
        entries.push(UnpackEntry {
            name: name.to_owned(),
            is_dir,
            crc,
            size: uncomp_size,
            external_attr,
            local_offset,
        });
    }
    if pos != cd.len() || needs_python {
        return Ok(None);
    }

    let mut parsed = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry.is_dir {
            parsed.push(ParsedInmemZipEntry {
                entry,
                data_off: 0,
                data_end: 0,
            });
            continue;
        }
        let lfh_off = u64::from(entry.local_offset);
        ensure!(lfh_off + 30 <= archive_len, "Corrupt ZIP local file header");
        let lfh = &buf[lfh_off as usize..lfh_off as usize + 30];
        ensure!(&lfh[0..4] == b"PK\x03\x04", "Corrupt ZIP local file header");
        let lfh_name_len = usize::from(read_u16_le(lfh, 26));
        let lfh_extra_len = usize::from(read_u16_le(lfh, 28));
        let data_off = lfh_off + 30 + lfh_name_len as u64 + lfh_extra_len as u64;
        let data_end = data_off + u64::from(entry.size);
        ensure!(data_end <= archive_len, "Corrupt ZIP entry bounds");
        let lfh_name = &buf[lfh_off as usize + 30..lfh_off as usize + 30 + lfh_name_len];
        ensure!(
            lfh_name == entry.name.as_bytes(),
            "ZIP local header filename mismatch"
        );
        parsed.push(ParsedInmemZipEntry {
            entry,
            data_off: data_off as usize,
            data_end: data_end as usize,
        });
    }
    Ok(Some(parsed))
}

fn try_import_session_direct(store: &Store, input: &Value, path: &Path) -> Result<Option<Task>> {
    let meta = fs::metadata(path)?;
    ensure!(meta.len() <= ZIP_LIMIT, "ZIP exceeds 512 MiB");
    if meta.len() < 22 || meta.len() > ZIP_INMEM_ARCHIVE_LIMIT {
        return Ok(None);
    }
    let buf = fs::read(path)?;
    let Some(entries) = parse_inmem_stored_zip(&buf)? else {
        return Ok(None);
    };

    // Locate checksums.json and session.json in memory before creating any directories.
    let mut checksums_idx: Option<usize> = None;
    let mut session_idx: Option<usize> = None;
    for (idx, item) in entries.iter().enumerate() {
        if item.entry.is_dir {
            continue;
        }
        if item.entry.name == "checksums.json" {
            checksums_idx = Some(idx);
        } else if item.entry.name == "session.json" {
            session_idx = Some(idx);
        }
    }
    let checksums_entry = checksums_idx
        .map(|i| &entries[i])
        .context("Session checksum mismatch")?;
    let checksums_payload = &buf[checksums_entry.data_off..checksums_entry.data_end];
    ensure!(
        crc32(checksums_payload) == checksums_entry.entry.crc,
        "Bad CRC-32 for file 'checksums.json'"
    );
    let expected_hashes: HashMap<String, String> =
        serde_json::from_slice(checksums_payload).context("Session checksum mismatch")?;

    let session_entry = session_idx
        .map(|i| &entries[i])
        .context("Missing session.json")?;
    let session_payload = &buf[session_entry.data_off..session_entry.data_end];
    ensure!(
        crc32(session_payload) == session_entry.entry.crc,
        "Bad CRC-32 for file 'session.json'"
    );
    ensure!(
        expected_hashes.get("session.json").map(String::as_str)
            == Some(hash(session_payload).as_str()),
        "Session checksum mismatch"
    );

    let data: Session = serde_json::from_slice(session_payload)?;
    let (task, bases, data_head, data_base_hash) = build_imported_task(data, input)?;

    let task = publish(store, task, |task, dirs| {
        let root = store.root(task);
        let base = store.working_copy(task, &task.revisions[0]);
        fs::create_dir(base.parent().unwrap())?;

        enum RestoreKind {
            None,
            Copy {
                dir: PathBuf,
            },
            Snapshot {
                dir: PathBuf,
                original: Option<PathBuf>,
            },
        }
        struct DirectRevJob {
            rev_idx: usize,
            restore: RestoreKind,
        }

        let rev_count = task.revisions.len();
        let mut site_targets: Vec<Option<PathBuf>> = vec![None; rev_count];
        let mut has_site: Vec<bool> = vec![false; rev_count];
        let mut base_jobs = Vec::with_capacity(bases);
        let mut candidate_jobs = Vec::with_capacity(rev_count.saturating_sub(bases));
        let mut unique_evidence: HashSet<String> = HashSet::new();

        for (n, r) in task.revisions.iter_mut().enumerate() {
            if r.preview.is_some() {
                let (key, site) = job(store, dirs)?;
                r.attempt = Some(key);
                site_targets[n] = Some(site);
            } else {
                ensure!(
                    r.editable() || r.status == RevisionStatus::Superseded,
                    "Missing static preview"
                );
            }
            let restore = if n > 0 {
                if n < bases || r.editable() || r.attempt.is_none() {
                    RestoreKind::Copy {
                        dir: root.join(&r.id),
                    }
                } else {
                    let snapshot = root.join(r.attempt.as_ref().context("Missing imported build")?);
                    let original = r.base_id.as_ref().map(|id| root.join(id).join("source"));
                    RestoreKind::Snapshot {
                        dir: snapshot,
                        original,
                    }
                }
            } else {
                RestoreKind::None
            };
            let mut previous = HashMap::new();
            for obs in &mut r.observations {
                obs.attempt = if obs.attempt.is_empty() {
                    r.attempt.clone().context("Evidence without a build")?
                } else {
                    previous
                        .entry(obs.attempt.clone())
                        .or_insert_with(id)
                        .clone()
                };
                if let Some(digest) = &obs.hash {
                    unique_evidence.insert(digest.clone());
                }
            }
            let item = DirectRevJob {
                rev_idx: n,
                restore,
            };
            if n < bases {
                base_jobs.push(item);
            } else {
                candidate_jobs.push(item);
            }
        }

        let materials_scratch = (!task.materials.is_empty())
            .then(|| tempfile::tempdir_in(&store.home))
            .transpose()?;
        let materials_dir = materials_scratch.as_ref().map(|d| d.path().to_path_buf());

        enum ExtractTarget {
            VerifyOnly,
            File {
                dest: PathBuf,
                exec: bool,
            },
            EvidencePng {
                dest: PathBuf,
                digest: String,
                mat_dest: Option<PathBuf>,
            },
        }
        struct ExtractItem<'a> {
            entry: &'a UnpackEntry,
            data_off: usize,
            data_end: usize,
            target: ExtractTarget,
        }

        let mut has_base = false;
        let mut patch_slices: Vec<Option<(usize, usize)>> = vec![None; rev_count];
        let mut seen_evidence: HashSet<String> = HashSet::with_capacity(unique_evidence.len());
        let mut plan: Vec<ExtractItem<'_>> = Vec::with_capacity(entries.len());

        for (idx, item) in entries.iter().enumerate() {
            if Some(idx) == checksums_idx || Some(idx) == session_idx {
                continue;
            }
            if item.entry.is_dir {
                if item.entry.name == "base/" {
                    has_base = true;
                } else if let Some(prefix) = item.entry.name.strip_suffix("/site/")
                    && let Ok(n) = prefix.parse::<usize>()
                    && n < rev_count
                {
                    has_site[n] = true;
                }
                continue;
            }
            let name = item.entry.name.as_str();
            let exec = ((item.entry.external_attr >> 16) & 0o111) != 0;
            let target = if let Some((first, rest)) = name.split_once('/') {
                if first == "evidence" {
                    if !rest.contains('/')
                        && let Some(digest) = rest.strip_suffix(".png")
                        && unique_evidence.contains(digest)
                    {
                        seen_evidence.insert(digest.to_owned());
                        ExtractTarget::EvidencePng {
                            dest: root.join(rest),
                            digest: digest.to_owned(),
                            mat_dest: materials_dir.as_ref().map(|d| d.join(rest)),
                        }
                    } else if let Some(mat_dir) = &materials_dir {
                        ExtractTarget::File {
                            dest: mat_dir.join(rest),
                            exec: false,
                        }
                    } else {
                        ExtractTarget::VerifyOnly
                    }
                } else if first == "base" && task.standalone {
                    source::check_path(Path::new(rest))?;
                    has_base = true;
                    ExtractTarget::File {
                        dest: base.join(rest),
                        exec,
                    }
                } else if let Ok(n) = first.parse::<usize>()
                    && n < rev_count
                {
                    if let Some(site_rel) = rest.strip_prefix("site/")
                        && let Some(site_dir) = &site_targets[n]
                    {
                        source::check_path(Path::new(site_rel))?;
                        has_site[n] = true;
                        ExtractTarget::File {
                            dest: site_dir.join(site_rel),
                            exec,
                        }
                    } else if rest == "changes.patch" {
                        patch_slices[n] = Some((item.data_off, item.data_end));
                        ExtractTarget::VerifyOnly
                    } else {
                        ExtractTarget::VerifyOnly
                    }
                } else {
                    ExtractTarget::VerifyOnly
                }
            } else {
                ExtractTarget::VerifyOnly
            };
            plan.push(ExtractItem {
                entry: &item.entry,
                data_off: item.data_off,
                data_end: item.data_end,
                target,
            });
        }

        // Pre-create destination directories once before parallel extraction.
        let mut created_dirs: HashSet<PathBuf> = HashSet::new();
        for (n, site_opt) in site_targets.iter().enumerate() {
            if has_site[n]
                && let Some(site_dir) = site_opt
                && created_dirs.insert(site_dir.clone())
            {
                fs::create_dir_all(site_dir)?;
            }
        }
        if task.standalone && has_base && created_dirs.insert(base.clone()) {
            fs::create_dir_all(&base)?;
        }
        for item in &plan {
            let dest_opt = match &item.target {
                ExtractTarget::File { dest, .. } => Some(dest.as_path()),
                ExtractTarget::EvidencePng { mat_dest, .. } => mat_dest.as_deref(),
                ExtractTarget::VerifyOnly => None,
            };
            if let Some(dest) = dest_opt
                && let Some(parent) = dest.parent()
                && created_dirs.insert(parent.to_path_buf())
            {
                fs::create_dir_all(parent)?;
            }
        }

        let extract_one = |item: &ExtractItem<'_>| -> Result<()> {
            let payload = &buf[item.data_off..item.data_end];
            ensure!(
                crc32(payload) == item.entry.crc,
                "Bad CRC-32 for file '{}'",
                item.entry.name
            );
            let actual_sha = hash(payload);
            ensure!(
                expected_hashes.get(&item.entry.name).map(String::as_str)
                    == Some(actual_sha.as_str()),
                "Session checksum mismatch"
            );
            match &item.target {
                ExtractTarget::VerifyOnly => {}
                ExtractTarget::File { dest, exec } => {
                    let mut out = OpenOptions::new().write(true).create_new(true).open(dest)?;
                    out.write_all(payload)?;
                    drop(out);
                    if *exec {
                        fs::set_permissions(dest, fs::Permissions::from_mode(0o700))?;
                    }
                }
                ExtractTarget::EvidencePng {
                    dest,
                    digest,
                    mat_dest,
                } => {
                    ensure!(
                        payload.starts_with(b"\x89PNG\r\n\x1a\n") && actual_sha == *digest,
                        "Invalid evidence image"
                    );
                    let mut out = OpenOptions::new().write(true).create_new(true).open(dest)?;
                    out.write_all(payload)?;
                    drop(out);
                    if let Some(mat_path) = mat_dest {
                        fs::hard_link(dest, mat_path).or_else(|_| fs::write(mat_path, payload))?;
                    }
                }
            }
            Ok(())
        };

        // Overlap `source::capture` of the local checkout with parallel ZIP
        // verification + direct extraction of site/ and evidence/ assets.
        let req_id = crate::logs::request_id();
        type CaptureOut = (
            source::Manifest,
            Vec<u8>,
            String,
            String,
            Option<crate::scope::Scope>,
        );
        let (extract_res, capture_res): (Result<()>, Option<Result<CaptureOut>>) =
            std::thread::scope(|scope| {
                let cap_handle = (!task.standalone).then(|| {
                    let checkout_ref = &task.checkout;
                    let base_ref = &base;
                    let task_ref = &*task;
                    scope.spawn(move || -> Result<CaptureOut> {
                        crate::logs::scoped(req_id, || {
                            let manifest = source::capture(checkout_ref, base_ref)?;
                            let bytes = serde_json::to_vec(&manifest)?;
                            let manifest_hash = hash(&bytes);
                            let branch = crate::checkout::branch(checkout_ref)?;
                            let input_scope = crate::packages::plan(task_ref, base_ref);
                            Ok((manifest, bytes, manifest_hash, branch, input_scope))
                        })
                    })
                });
                let max_workers = if task.standalone { 8 } else { 6 };
                let ex = parallel_try_each_bounded(&plan, 4, max_workers, extract_one);
                let cap = cap_handle.map(|h| h.join().unwrap());
                (ex, cap)
            });

        extract_res?;
        ensure!(
            plan.len() + 1 == expected_hashes.len(),
            "Session checksum mismatch"
        );
        ensure!(
            seen_evidence.len() == unique_evidence.len(),
            "Invalid evidence image"
        );
        for (n, site_opt) in site_targets.iter().enumerate() {
            if site_opt.is_some() {
                ensure!(has_site[n], "Missing preview site");
            }
        }
        if let Some(mat_dir) = &materials_dir {
            crate::references::restore(store, task, mat_dir)?;
        }

        if task.standalone {
            ensure!(has_base, "Missing base snapshot");
            task.checkout = root.join("project");
            source::copy_tree(&base, &task.checkout)?;
            task.head = "standalone".into();
        } else {
            let (manifest, bytes, manifest_hash, branch, input_scope) = capture_res.unwrap()?;
            ensure!(
                manifest.head == data_head && data_base_hash == Some(manifest_hash),
                "Expected matching checkout {} with the same working files and index",
                data_head
            );
            task.input_scope = input_scope;
            task.head = manifest.head;
            task.index = manifest.index;
            task.branch = branch;
            fs::write(root.join("manifest.json"), bytes)?;
        }

        task.execution = crate::policy::execution(&task.checkout, &task.execution)?.into();
        task.automation =
            crate::policy::resolve(&store.home, &task.checkout, &json!({"policy":"verified"}))?;

        let base_canon = base.canonicalize()?;
        let run_import_job = |item: &DirectRevJob| -> Result<()> {
            let patch_bytes = patch_slices[item.rev_idx].map(|(s, e)| &buf[s..e]);
            match &item.restore {
                RestoreKind::None => {}
                RestoreKind::Copy { dir: copy } => {
                    fs::create_dir(copy)?;
                    restore_source_bytes(
                        &base,
                        &base_canon,
                        patch_bytes,
                        &copy.join("source"),
                        false,
                    )?;
                }
                RestoreKind::Snapshot {
                    dir: snapshot,
                    original,
                } => {
                    fs::create_dir(snapshot)?;
                    let candidate = snapshot.join("snapshot");
                    let applied_simple =
                        restore_source_bytes(&base, &base_canon, patch_bytes, &candidate, true)?;
                    let diff_against_base = original.as_deref().is_none_or(|p| p == base.as_path());
                    if applied_simple
                        && diff_against_base
                        && let Some(raw) = patch_bytes
                    {
                        fs::write(snapshot.join("changes.patch"), raw)?;
                    } else {
                        // ZIP deltas are all relative to today's checkout, but
                        // replay and delivery need this revision's original diff.
                        source::diff(
                            original.as_ref().unwrap_or(&base),
                            &candidate,
                            &snapshot.join("changes.patch"),
                        )?;
                    }
                }
            }
            Ok(())
        };
        let run_phase = |items: &[DirectRevJob]| -> Result<()> {
            parallel_try_each_bounded(items, 2, 12, run_import_job)
        };
        // Restore historical baselines first because candidates may diff against them.
        run_phase(&base_jobs)?;
        run_phase(&candidate_jobs)?;
        Ok(())
    })?;
    Ok(Some(task))
}

pub fn import_session(store: &Store, input: &Value) -> Result<Task> {
    let path = &imported(input)?;
    if let Some(task) = try_import_session_direct(store, input, path)? {
        return Ok(task);
    }
    let scratch = tempfile::tempdir_in(&store.home)?;
    let dir = scratch.path().join("session");
    zip("session-unpack", &dir, path)?;
    let data: Session = serde_json::from_slice(&fs::read(dir.join("session.json"))?)?;
    let (task, bases, data_head, data_base_hash) = build_imported_task(data, input)?;
    publish(store, task, |task, dirs| {
        let root = store.root(task);
        crate::references::restore(store, task, &dir.join("evidence"))?;
        let base = store.working_copy(task, &task.revisions[0]);
        fs::create_dir(base.parent().unwrap())?;
        if task.standalone {
            let from_base = dir.join("base");
            if !(fs::symlink_metadata(&from_base).is_ok_and(|m| m.is_dir())
                && validate_site_tree(&from_base, Path::new("")).is_ok()
                && fs::rename(&from_base, &base).is_ok())
            {
                source::copy_tree(&from_base, &base)?;
            }
            task.checkout = root.join("project");
            source::copy_tree(&base, &task.checkout)?;
            task.head = "standalone".into();
        } else {
            let manifest = source::capture(&task.checkout, &base)?;
            let bytes = serde_json::to_vec(&manifest)?;
            ensure!(
                manifest.head == data_head && data_base_hash == Some(hash(&bytes)),
                "Expected matching checkout {} with the same working files and index",
                data_head
            );
            task.input_scope = crate::packages::plan(task, &base);
            task.head = manifest.head;
            task.index = manifest.index;
            task.branch = crate::checkout::branch(&task.checkout)?;
            fs::write(root.join("manifest.json"), bytes)?;
        }
        task.execution = crate::policy::execution(&task.checkout, &task.execution)?.into();
        task.automation =
            crate::policy::resolve(&store.home, &task.checkout, &json!({"policy":"verified"}))?;
        enum RestoreKind {
            None,
            Copy {
                dir: PathBuf,
            },
            Snapshot {
                dir: PathBuf,
                original: Option<PathBuf>,
            },
        }
        struct ImportRevJob {
            site_copy: Option<(PathBuf, PathBuf)>,
            patch: PathBuf,
            restore: RestoreKind,
        }
        let mut base_jobs = Vec::with_capacity(bases);
        let mut candidate_jobs = Vec::with_capacity(task.revisions.len().saturating_sub(bases));
        let mut seen_evidence: HashSet<String> = HashSet::new();
        let mut unique_evidence: Vec<String> = Vec::new();
        for (n, r) in task.revisions.iter_mut().enumerate() {
            let folder = dir.join(n.to_string());
            let site_copy = if r.preview.is_some() {
                let (key, site) = job(store, dirs)?;
                r.attempt = Some(key);
                Some((folder.join("site"), site))
            } else {
                ensure!(
                    r.editable() || r.status == RevisionStatus::Superseded,
                    "Missing static preview"
                );
                None
            };
            let restore = if n > 0 {
                if n < bases || r.editable() || r.attempt.is_none() {
                    RestoreKind::Copy {
                        dir: root.join(&r.id),
                    }
                } else {
                    let snapshot = root.join(r.attempt.as_ref().context("Missing imported build")?);
                    let original = r.base_id.as_ref().map(|id| root.join(id).join("source"));
                    RestoreKind::Snapshot {
                        dir: snapshot,
                        original,
                    }
                }
            } else {
                RestoreKind::None
            };
            let mut previous = HashMap::new();
            for obs in &mut r.observations {
                obs.attempt = if obs.attempt.is_empty() {
                    r.attempt.clone().context("Evidence without a build")?
                } else {
                    previous
                        .entry(obs.attempt.clone())
                        .or_insert_with(id)
                        .clone()
                };
                if let Some(digest) = &obs.hash
                    && seen_evidence.insert(digest.clone())
                {
                    unique_evidence.push(digest.clone());
                }
            }
            let item = ImportRevJob {
                site_copy,
                patch: folder.join("changes.patch"),
                restore,
            };
            if n < bases {
                base_jobs.push(item);
            } else {
                candidate_jobs.push(item);
            }
        }
        let evidence_dir = dir.join("evidence");
        parallel_try_each_bounded(&unique_evidence, 4, 8, |digest| {
            let name = format!("{digest}.png");
            let src = evidence_dir.join(&name);
            let mut file = File::open(&src)?;
            let meta = file.metadata()?;
            let mut bytes = Vec::with_capacity(meta.len() as usize);
            file.read_to_end(&mut bytes)?;
            drop(file);
            ensure!(
                bytes.starts_with(b"\x89PNG\r\n\x1a\n") && hash(&bytes) == *digest,
                "Invalid evidence image"
            );
            let dst = root.join(&name);
            if !dst.exists() {
                if (meta.mode() & 0o111) != 0 {
                    let _ =
                        fs::set_permissions(&src, fs::Permissions::from_mode(meta.mode() & !0o111));
                }
                if fs::hard_link(&src, &dst).is_err() {
                    fs::write(&dst, &bytes)?;
                }
            }
            Ok(())
        })?;
        let run_import_job = |item: &ImportRevJob| -> Result<()> {
            if let Some((from_site, to_site)) = &item.site_copy {
                move_site(from_site, to_site)?;
            }
            match &item.restore {
                RestoreKind::None => {}
                RestoreKind::Copy { dir: copy } => {
                    fs::create_dir(copy)?;
                    restore_source(&base, &item.patch, &copy.join("source"), false)?;
                }
                RestoreKind::Snapshot {
                    dir: snapshot,
                    original,
                } => {
                    fs::create_dir(snapshot)?;
                    let candidate = snapshot.join("snapshot");
                    let applied_simple = restore_source(&base, &item.patch, &candidate, true)?;
                    let diff_against_base = original.as_deref().is_none_or(|p| p == base.as_path());
                    if applied_simple && diff_against_base {
                        let patch_dst = snapshot.join("changes.patch");
                        fs::hard_link(&item.patch, &patch_dst)
                            .or_else(|_| fs::copy(&item.patch, &patch_dst).map(|_| ()))?;
                    } else {
                        // ZIP deltas are all relative to today's checkout, but
                        // replay and delivery need this revision's original diff.
                        source::diff(
                            original.as_ref().unwrap_or(&base),
                            &candidate,
                            &snapshot.join("changes.patch"),
                        )?;
                    }
                }
            }
            Ok(())
        };
        let run_phase = |items: &[ImportRevJob]| -> Result<()> {
            parallel_try_each_bounded(items, 2, 12, run_import_job)
        };
        // Restore historical baselines first because candidates may diff against them.
        run_phase(&base_jobs)?;
        run_phase(&candidate_jobs)?;
        Ok(())
    })
}

// Every page receives a fresh preview origin. The read-only sites share
// ordinary files, so recovery doesn't copy every asset once for each page.
fn link_site(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir(to)?;
    for item in fs::read_dir(from)? {
        let item = item?;
        let path = to.join(item.file_name());
        if item.file_type()?.is_dir() {
            link_site(&item.path(), &path)?;
        } else {
            ensure!(
                item.file_type()?.is_file(),
                "Expected an ordinary archive asset"
            );
            fs::hard_link(item.path(), path)?;
        }
    }
    Ok(())
}

pub fn import_archive_with_pool(store: &Store, pool: &RenderPool, input: &Value) -> Result<Task> {
    import_archive_inner(store, Some(pool), input)
}

fn import_archive_inner(store: &Store, pool: Option<&RenderPool>, input: &Value) -> Result<Task> {
    let path = &imported(input)?;
    let html = path
        .extension()
        .and_then(|v| v.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "html" | "htm"));
    let name = input["name"]
        .as_str()
        .or_else(|| path.file_stem()?.to_str())
        .unwrap_or("Recovered project");
    let task = Task::new(
        &json!({"standalone":true, "name":name, "story":"archive","baseline":true}),
        PathBuf::new(),
        String::new(),
        String::new(),
    )?;
    publish(store, task, |task, dirs| {
        let root = store.root(task);
        let source = store.working_copy(task, &task.revisions[0]);
        fs::create_dir(source.parent().unwrap())?;
        let original = if html {
            "original.html"
        } else {
            "original.zip"
        };
        let saved = root.join(original);
        fs::copy(path, &saved)?;
        let mut gaps = vec!["The standalone archive omits chats and comments.".to_owned()];
        if html {
            fs::create_dir(&source)?;
            fs::copy(&saved, source.join("index.html"))?;
        } else {
            gaps.extend(zip("unpack", &source, &saved)?);
        }
        task.checkout = source.clone();
        task.head = "standalone".into();
        // A ZIP downloaded as a single enclosing folder often uses absolute
        // URLs rooted at that folder. Do not rewrite the archived HTML.
        let children = fs::read_dir(&source)?.collect::<std::io::Result<Vec<_>>>()?;
        let published = match children.as_slice() {
            [child] if child.file_type()?.is_dir() => child.path(),
            _ => source.clone(),
        };
        // The offline runtime is added to a preview copy only. Preserve the
        // original archive and the extracted source byte for byte.
        let preview = tempfile::tempdir_in(&store.home)?;
        let prepared = preview.path().join("site");
        source::copy_tree(&published, &prepared)?;
        let mut pages = render_with_pool(pool, &json!({"format":"inspect","output":prepared}))?;
        let mut first = true;
        for page in pages.as_array_mut().context("Expected archive pages")? {
            let name = arg(page, "path")?.to_owned();
            for gap in page["gaps"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                gaps.push(if gap.starts_with(&name) {
                    gap.to_owned()
                } else {
                    format!("{name} — {gap}")
                });
            }
            let Some(path) = page["route"].as_str() else {
                continue;
            };
            let (attempt, site) = job(store, dirs)?;
            link_site(&prepared, &site)?;
            let revision = if !first {
                task.revisions.push(Revision::draft(name.clone(), None));
                task.revisions.last_mut().unwrap()
            } else {
                first = false;
                &mut task.revisions[0]
            };
            revision.title = Some(name);
            revision.explorer = Some("archive".into());
            revision.status = RevisionStatus::Ready;
            revision.attempt = Some(attempt);
            revision.preview = Some(route(path)?.into());
            page["revisionId"] = json!(revision.id);
        }
        if first {
            let reason = "No supported HTML pages. The original archive is preserved.";
            gaps.push(reason.into());
            task.revisions[0].status = RevisionStatus::Failed;
            task.revisions[0].error = Some(reason.into());
        }
        task.options = json!({"archive":{"original":original,"pages":pages,"gaps":gaps}});
        Ok(())
    })
}

fn imported(input: &Value) -> Result<PathBuf> {
    ensure!(
        input["trusted"] == true,
        "Confirm trust before opening imported code"
    );
    let path = Path::new(arg(input, "path")?).canonicalize()?;
    ensure!(
        path.is_file() && path.metadata()?.len() <= 512 * 1024 * 1024,
        "Expected an archive up to 512 MiB"
    );
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn crc32_matches_ieee_standard_check_vector() {
        assert_eq!(crc32(b""), 0x0000_0000);
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        // Verify incremental update across arbitrary chunk splits matches single-shot.
        let payload = b"The quick brown fox jumps over the lazy dog 0123456789!";
        let full = crc32(payload);
        let inc = crc32_update(crc32_update(0, &payload[..13]), &payload[13..]);
        assert_eq!(full, inc);
    }

    #[test]
    fn native_zip_roundtrip_and_executable_bit_preservation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let src = tmp.path().join("src");
        fs::create_dir_all(src.join("nested/dir"))?;
        fs::write(src.join("index.html"), b"<h1>Hello</h1>")?;
        fs::write(src.join("empty.txt"), b"")?;
        let script = src.join("nested/dir/run.sh");
        fs::write(&script, b"#!/bin/sh\necho ok\n")?;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755))?;
        let data = src.join("nested/data.bin");
        fs::write(&data, (0u8..=255).collect::<Vec<_>>())?;
        fs::set_permissions(&data, fs::Permissions::from_mode(0o644))?;

        let archive = tmp.path().join("session.zip");
        assert!(zip_pack_native(&src, &archive, true)?.is_some());
        // Must refuse to overwrite an existing archive (matching Python 'x').
        assert!(zip_pack_native(&src, &archive, true).is_err());

        let dst = tmp.path().join("dst");
        let warnings = zip_unpack_native(&dst, &archive, true)?.expect("native unpack");
        assert!(warnings.is_empty());
        assert_eq!(fs::read(dst.join("index.html"))?, b"<h1>Hello</h1>");
        assert_eq!(fs::read(dst.join("empty.txt"))?, b"");
        assert_eq!(
            fs::read(dst.join("nested/dir/run.sh"))?,
            b"#!/bin/sh\necho ok\n"
        );
        assert_eq!(
            fs::read(dst.join("nested/data.bin"))?,
            (0u8..=255).collect::<Vec<_>>()
        );
        assert_eq!(
            fs::metadata(dst.join("nested/dir/run.sh"))?.mode() & 0o777,
            0o700
        );
        assert_eq!(fs::metadata(dst.join("nested/data.bin"))?.mode() & 0o111, 0);
        assert!(dst.join("checksums.json").is_file());
        Ok(())
    }

    #[test]
    fn native_zip_parallel_batch_pack_and_python_interop() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let src = tmp.path().join("many");
        fs::create_dir_all(src.join("assets"))?;
        for i in 0..24 {
            fs::write(
                src.join(format!("assets/file_{i:02}.txt")),
                format!("payload number {i}\n").repeat(64),
            )?;
        }
        let exec = src.join("bin.sh");
        fs::write(&exec, b"#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&exec, fs::Permissions::from_mode(0o755))?;

        let archive = tmp.path().join("many.zip");
        assert!(zip_pack_native(&src, &archive, true)?.is_some());

        // Verify python3 zipfile reads our native archive, passes testzip() (CRC-32),
        // sees Unix executable mode bits, and verifies checksums.json.
        let py_out = Command::new("python3")
            .args([
                "-I",
                "-c",
                r#"
import hashlib, json, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.testzip() is None, 'CRC check failed'
    info = z.getinfo('bin.sh')
    assert stat.S_IFMT(info.external_attr >> 16) == stat.S_IFREG
    assert (info.external_attr >> 16) & 0o111 != 0
    sums = json.loads(z.read('checksums.json'))
    assert len(sums) == 25
    for name, expected in sums.items():
        assert hashlib.sha256(z.read(name)).hexdigest() == expected
print('ok')
"#,
            ])
            .arg(&archive)
            .output()?;
        assert!(
            py_out.status.success(),
            "python3 interop failed: {}",
            String::from_utf8_lossy(&py_out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&py_out.stdout).trim(), "ok");

        // Unpack back natively and verify files.
        let dst = tmp.path().join("unpacked");
        assert!(zip_unpack_native(&dst, &archive, true)?.is_some());
        assert_eq!(fs::metadata(dst.join("bin.sh"))?.mode() & 0o777, 0o700);
        assert_eq!(
            fs::read_to_string(dst.join("assets/file_23.txt"))?,
            "payload number 23\n".repeat(64)
        );
        Ok(())
    }

    #[test]
    fn native_zip_rejects_symlinks_traversal_duplicates_and_bad_checksums() -> Result<()> {
        let tmp = tempfile::tempdir()?;

        // 1. Pack rejects symlinks without creating archive.
        let src = tmp.path().join("with_link");
        fs::create_dir(&src)?;
        fs::write(src.join("ok.txt"), b"ok")?;
        symlink(src.join("ok.txt"), src.join("bad_link"))?;
        let link_zip = tmp.path().join("link.zip");
        let err = zip_pack_native(&src, &link_zip, false).unwrap_err();
        assert!(err.to_string().contains("Links are unsupported"));
        assert!(!link_zip.exists());

        // 2. Unpack rejects symlink entry in ZIP without creating target dir.
        let sym_zip = tmp.path().join("sym.zip");
        let status = Command::new("python3")
            .args([
                "-I",
                "-c",
                r#"
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    info = zipfile.ZipInfo('link')
    info.external_attr = 0o120777 << 16
    z.writestr(info, '../outside')
"#,
            ])
            .arg(&sym_zip)
            .status()?;
        assert!(status.success());
        let sym_dst = tmp.path().join("sym_dst");
        let err = zip_unpack_native(&sym_dst, &sym_zip, false).unwrap_err();
        assert!(err.to_string().contains("Unsupported ZIP entry"));
        assert!(!sym_dst.exists());

        // 3. Unpack rejects traversal & case-insensitive duplicates before creating dir.
        for (label, script) in [
            ("traversal", "z.writestr('../escape', 'x')"),
            (
                "duplicate",
                "z.writestr('Index.html', 'a'); z.writestr('index.html', 'b')",
            ),
        ] {
            let bad_zip = tmp.path().join(format!("{label}.zip"));
            let status = Command::new("python3")
                .args([
                    "-I",
                    "-c",
                    &format!("import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n    {script}\n"),
                ])
                .arg(&bad_zip)
                .status()?;
            assert!(status.success());
            let dst = tmp.path().join(format!("{label}_dst"));
            let err = zip_unpack_native(&dst, &bad_zip, false).unwrap_err();
            assert!(err.to_string().contains("Unsafe or duplicate ZIP path"));
            assert!(!dst.exists());
        }

        // 4. Session checksum mismatch is rejected.
        let good_src = tmp.path().join("good_session");
        fs::create_dir(&good_src)?;
        fs::write(good_src.join("session.json"), b"{\"ok\":true}")?;
        let good_zip = tmp.path().join("good.zip");
        zip_pack_native(&good_src, &good_zip, true)?;
        let tampered_zip = tmp.path().join("tampered.zip");
        let status = Command::new("python3")
            .args([
                "-I",
                "-c",
                r#"
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as src, zipfile.ZipFile(sys.argv[2], 'w') as dst:
    for name in src.namelist():
        dst.writestr(name, src.read(name) + (b' ' if name == 'session.json' else b''))
"#,
            ])
            .arg(&good_zip)
            .arg(&tampered_zip)
            .status()?;
        assert!(status.success());
        let tampered_dst = tmp.path().join("tampered_dst");
        let err = zip_unpack_native(&tampered_dst, &tampered_zip, true).unwrap_err();
        assert!(err.to_string().contains("Session checksum mismatch"));
        Ok(())
    }

    #[test]
    fn native_zip_excludes_private_files_and_falls_back_for_deflated_and_unicode() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let src = tmp.path().join("site");
        fs::create_dir_all(src.join(".git"))?;
        fs::create_dir_all(src.join("node_modules/pkg"))?;
        fs::create_dir_all(src.join("__MACOSX"))?;
        fs::write(src.join("index.html"), b"<p>ok</p>")?;
        fs::write(src.join(".git/config"), b"secret")?;
        fs::write(src.join(".env.local"), b"TOKEN=1")?;
        fs::write(src.join("node_modules/pkg/index.js"), b"x")?;
        fs::write(src.join("__MACOSX/._index.html"), b"mac")?;
        fs::write(src.join(".DS_Store"), b"ds")?;

        let stored_zip = tmp.path().join("stored.zip");
        assert!(zip_pack_native(&src, &stored_zip, false)?.is_some());
        let dst = tmp.path().join("preview");
        let warnings = zip_unpack_native(&dst, &stored_zip, false)?.expect("native unpack");
        assert_eq!(
            warnings,
            vec![
                ".env.local was excluded from the preview.",
                ".git was excluded from the preview.",
                "node_modules was excluded from the preview.",
            ]
        );
        assert!(dst.join("index.html").is_file());
        assert!(!dst.join(".git").exists());
        assert!(!dst.join(".env.local").exists());
        assert!(!dst.join("node_modules").exists());
        assert!(!dst.join("__MACOSX").exists());
        assert!(!dst.join(".DS_Store").exists());

        // Deflated ZIP falls back to python3 transparently via zip().
        let deflated_zip = tmp.path().join("deflated.zip");
        let status = Command::new("python3")
            .args([
                "-I",
                "-c",
                r#"
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED) as z:
    z.writestr('hello.txt', 'compressed content' * 100)
"#,
            ])
            .arg(&deflated_zip)
            .status()?;
        assert!(status.success());
        let def_dst = tmp.path().join("def_dst");
        assert!(zip_unpack_native(&def_dst, &deflated_zip, false)?.is_none());
        assert!(!def_dst.exists());
        let w = zip("unpack", &def_dst, &deflated_zip)?;
        assert!(w.is_empty());
        assert_eq!(
            fs::read_to_string(def_dst.join("hello.txt"))?,
            "compressed content".repeat(100)
        );

        // Non-ASCII filename falls back to python3 cleanly for both pack and unpack.
        let uni_src = tmp.path().join("uni_src");
        fs::create_dir(&uni_src)?;
        fs::write(uni_src.join("café.txt"), b"coffee")?;
        let uni_zip = tmp.path().join("uni.zip");
        assert!(zip_pack_native(&uni_src, &uni_zip, false)?.is_none());
        assert!(!uni_zip.exists());
        zip("pack", &uni_src, &uni_zip)?;
        let uni_dst = tmp.path().join("uni_dst");
        zip("unpack", &uni_dst, &uni_zip)?;
        assert_eq!(fs::read(uni_dst.join("café.txt"))?, b"coffee");
        Ok(())
    }

    #[test]
    fn native_zip_streams_files_over_4_mib_and_trees_differ_matches_git() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let src = tmp.path().join("big_src");
        fs::create_dir(&src)?;
        let payload: Vec<u8> = (0..(4 * 1024 * 1024 + 137))
            .map(|i| ((i * 31 + 7) & 0xFF) as u8)
            .collect();
        fs::write(src.join("blob.bin"), &payload)?;
        let archive = tmp.path().join("big.zip");
        assert!(zip_pack_native(&src, &archive, true)?.is_some());

        let dst = tmp.path().join("big_dst");
        assert!(zip_unpack_native(&dst, &archive, true)?.is_some());
        assert_eq!(fs::read(dst.join("blob.bin"))?, payload);

        // Verify trees_differ ignores empty directories and detects content/mode changes.
        let a = tmp.path().join("tree_a");
        let b = tmp.path().join("tree_b");
        fs::create_dir_all(a.join("empty_only_a"))?;
        fs::create_dir_all(&b)?;
        fs::write(a.join("f.txt"), b"same")?;
        fs::write(b.join("f.txt"), b"same")?;
        assert!(!trees_differ(&a, &b)?);
        fs::set_permissions(b.join("f.txt"), fs::Permissions::from_mode(0o755))?;
        assert!(trees_differ(&a, &b)?);
        fs::set_permissions(b.join("f.txt"), fs::Permissions::from_mode(0o644))?;
        fs::set_permissions(a.join("f.txt"), fs::Permissions::from_mode(0o644))?;
        assert!(!trees_differ(&a, &b)?);
        fs::write(b.join("f.txt"), b"diff")?;
        assert!(trees_differ(&a, &b)?);
        Ok(())
    }

    #[test]
    fn session_roundtrip_deduplicates_evidence_moves_sites_and_shares_snapshot_inodes() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let root_path = tmp.path().canonicalize()?;
        let checkout = root_path.join("checkout");
        fs::create_dir(&checkout)?;
        fs::write(checkout.join("picker.txt"), "line1\nline2\nDestination")?;
        fs::write(checkout.join("unchanged.txt"), "keep me unchanged\n")?;
        for args in [
            vec!["init", "--quiet"],
            vec!["add", "."],
            vec![
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--quiet",
                "--no-gpg-sign",
                "-m",
                "init",
            ],
        ] {
            let status = Command::new("git")
                .current_dir(&checkout)
                .args(args)
                .status()?;
            assert!(status.success());
        }

        let src_store = Store::open(root_path.join("src_home"), 0)?;
        let mut task = Task::new(
            &json!({"name": "Session Perf", "brief": "Test roundtrip"}),
            checkout.clone(),
            String::new(),
            String::new(),
        )?;
        let base_dir = src_store.working_copy(&task, &task.revisions[0]);
        fs::create_dir_all(base_dir.parent().unwrap())?;
        let manifest = source::capture(&checkout, &base_dir)?;
        task.head = manifest.head.clone();
        task.index = manifest.index.clone();
        fs::write(
            src_store.root(&task).join("manifest.json"),
            serde_json::to_vec(&manifest)?,
        )?;

        // Create 5 distinct valid PNGs (>= 4 exercises parallel evidence verification)
        // plus reuse the first PNG across multiple observations/revisions to exercise dedup.
        let mut png_hashes = Vec::new();
        for i in 0..5u8 {
            let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
            png.extend_from_slice(&[i; 64]);
            let digest = src_store.put_image(&task, &png)?;
            png_hashes.push((digest, png));
        }

        // Populate Current baseline preview site + observation.
        let base_attempt = id();
        let base_site = src_store.home.join("jobs").join(&base_attempt).join("site");
        fs::create_dir_all(base_site.join("assets"))?;
        fs::write(base_site.join("index.html"), b"<h1>Current</h1>")?;
        fs::write(base_site.join("assets/app.js"), b"console.log('base');")?;
        task.revisions[0].status = RevisionStatus::Ready;
        task.revisions[0].attempt = Some(base_attempt.clone());
        task.revisions[0].preview = Some("/index.html".into());
        task.revisions[0].observe("capture", Some(png_hashes[0].0.clone()))?;

        // Create 4 candidate revisions sharing base_id, with duplicate + unique evidence PNGs.
        let base_rev_id = task.revisions[0].id.clone();
        for i in 0..4usize {
            let mut rev = Revision::draft(
                format!("1{}", (b'a' + i as u8) as char),
                Some(base_rev_id.clone()),
            );
            rev.base_id = Some(base_rev_id.clone());
            let attempt = id();
            rev.attempt = Some(attempt.clone());
            rev.status = RevisionStatus::Ready;
            rev.preview = Some("/index.html".into());

            let archive_dir = src_store.root(&task).join(&attempt);
            fs::create_dir(&archive_dir)?;
            let snap = archive_dir.join("snapshot");
            source::copy_tree(&base_dir, &snap)?;
            fs::write(
                snap.join("picker.txt"),
                format!("line1\nline2\nVariant_{i}"),
            )?;
            source::diff(&base_dir, &snap, &archive_dir.join("changes.patch"))?;

            let rev_site = src_store.home.join("jobs").join(&attempt).join("site");
            fs::create_dir_all(rev_site.join("assets"))?;
            fs::write(rev_site.join("index.html"), format!("<h1>Var {i}</h1>"))?;
            fs::write(
                rev_site.join("assets/app.js"),
                format!("console.log('var {i}');"),
            )?;

            // Duplicate png_hashes[0] on every revision + unique png_hashes[i + 1].
            rev.observe("capture", Some(png_hashes[0].0.clone()))?;
            rev.observe("capture", Some(png_hashes[i + 1].0.clone()))?;
            task.revisions.push(rev);
        }
        src_store.insert(&task)?;

        let exported = export_session(&src_store, &task)?;
        let zip_path = PathBuf::from(arg(&exported, "path")?);
        assert!(zip_path.is_file());

        // Import into a completely separate store against the matching checkout.
        let dst_store = Store::open(root_path.join("dst_home"), 0)?;
        let imported = import_session(
            &dst_store,
            &json!({"path": zip_path, "trusted": true, "checkout": checkout}),
        )?;
        assert_eq!(imported.revisions.len(), 5);

        let dst_base = dst_store.working_copy(&imported, &imported.revisions[0]);
        let dst_base_unchanged_ino = fs::metadata(dst_base.join("unchanged.txt"))?.ino();
        for (i, rev) in imported.revisions[1..].iter().enumerate() {
            let attempt = rev.attempt.as_deref().expect("imported attempt");
            let site_dir = dst_store.home.join("jobs").join(attempt).join("site");
            assert_eq!(
                fs::read_to_string(site_dir.join("index.html"))?,
                format!("<h1>Var {i}</h1>")
            );
            assert_eq!(
                fs::read_to_string(site_dir.join("assets/app.js"))?,
                format!("console.log('var {i}');")
            );
            let snap_dir = dst_store.root(&imported).join(attempt).join("snapshot");
            assert_eq!(
                fs::read_to_string(snap_dir.join("picker.txt"))?,
                format!("line1\nline2\nVariant_{i}")
            );
            assert_eq!(
                fs::metadata(snap_dir.join("unchanged.txt"))?.ino(),
                dst_base_unchanged_ino,
                "immutable snapshot should hardlink unchanged files to base"
            );
            let patch_text = fs::read_to_string(
                dst_store
                    .root(&imported)
                    .join(attempt)
                    .join("changes.patch"),
            )?;
            assert!(patch_text.contains(&format!("+Variant_{i}")));
        }

        // All 5 unique evidence PNGs exist in dst_store root with exact bytes and non-exec mode.
        for (digest, expected_png) in &png_hashes {
            let img_path = dst_store.root(&imported).join(format!("{digest}.png"));
            assert_eq!(fs::read(&img_path)?, *expected_png);
            assert_eq!(fs::metadata(&img_path)?.mode() & 0o111, 0);
        }

        // Verify move_site rejects private files (like .env) for security parity.
        let bad_site = root_path.join("bad_site");
        fs::create_dir(&bad_site)?;
        fs::write(bad_site.join(".env"), b"SECRET=1")?;
        let bad_dst = root_path.join("bad_site_dst");
        assert!(move_site(&bad_site, &bad_dst).is_err());
        assert!(!bad_dst.exists());

        // Verify restore_source falls back to git apply cleanly for added/deleted/mode files.
        let mod_base = root_path.join("mod_base");
        let mod_target = root_path.join("mod_target");
        fs::create_dir(&mod_base)?;
        fs::write(mod_base.join("a.txt"), b"hello\nworld\n")?;
        fs::write(mod_base.join("remove.txt"), b"bye\n")?;
        source::copy_tree(&mod_base, &mod_target)?;
        fs::write(mod_target.join("a.txt"), b"hello\nrust\n")?;
        fs::remove_file(mod_target.join("remove.txt"))?;
        fs::write(mod_target.join("added.txt"), b"new file")?;
        let complex_patch = root_path.join("complex.patch");
        source::diff(&mod_base, &mod_target, &complex_patch)?;
        let restored_parent = root_path.join("restored_complex");
        fs::create_dir(&restored_parent)?;
        let restored_dir = restored_parent.join("out");
        assert!(!restore_source(
            &mod_base,
            &complex_patch,
            &restored_dir,
            true
        )?);
        assert_eq!(fs::read(restored_dir.join("a.txt"))?, b"hello\nrust\n");
        assert!(!restored_dir.join("remove.txt").exists());
        assert_eq!(fs::read(restored_dir.join("added.txt"))?, b"new file");
        Ok(())
    }

    #[test]
    fn stage_html_site_hardlinks_immutable_assets_and_isolates_html_json() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let src = tmp.path().join("site");
        fs::create_dir_all(src.join("assets"))?;
        fs::write(src.join("index.html"), b"<html>orig</html>")?;
        fs::write(src.join("index.json"), b"{\"entries\":{}}")?;
        fs::write(src.join("assets/app.js"), b"console.log('hi')")?;
        fs::write(src.join("assets/style.css"), b"body{margin:0}")?;

        let dst = tmp.path().join("staged");
        stage_html_site(&src, &dst)?;

        // Immutable assets share inode with source (zero-copy).
        assert_eq!(
            fs::metadata(src.join("assets/app.js"))?.ino(),
            fs::metadata(dst.join("assets/app.js"))?.ino()
        );
        assert_eq!(
            fs::metadata(src.join("assets/style.css"))?.ino(),
            fs::metadata(dst.join("assets/style.css"))?.ino()
        );
        // Editable HTML/JSON are independent copies so in-place edits never touch source.
        assert_ne!(
            fs::metadata(src.join("index.html"))?.ino(),
            fs::metadata(dst.join("index.html"))?.ino()
        );
        assert_ne!(
            fs::metadata(src.join("index.json"))?.ino(),
            fs::metadata(dst.join("index.json"))?.ino()
        );
        fs::write(dst.join("index.html"), b"<html>edited</html>")?;
        fs::write(dst.join("index.json"), b"{\"entries\":{\"a\":1}}")?;
        assert_eq!(fs::read(src.join("index.html"))?, b"<html>orig</html>");
        assert_eq!(fs::read(src.join("index.json"))?, b"{\"entries\":{}}");

        // Symlinks are rejected.
        symlink(src.join("assets/app.js"), src.join("bad.js"))?;
        let bad_dst = tmp.path().join("staged_bad");
        assert!(stage_html_site(&src, &bad_dst).is_err());
        Ok(())
    }
}
