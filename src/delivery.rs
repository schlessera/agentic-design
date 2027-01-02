//! A delivery is pinned to one reviewed attempt. Its patch is a diff from the
//! captured working tree, never from the user's index. Only the reviewer can
//! write the checkout. The coding agent can also take the patch to its host.
use crate::logs::process::LoggedCommand;
use crate::status::{
    CaseStatus, CheckStatus, EvidenceStatus, ImplementationStatus, PatchStatus, RevisionStatus,
};
use crate::verification::{self, Receipt, Registry, Requirement, check};
use crate::{
    checkout::{self, Tree, atomic, branch, entry, git, hash, tree, tree_hash, validate_path},
    implementation,
    model::{Revision, Task, arg, candidate, id},
    runs::{self, Lease},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    ffi::OsStr,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

/// Pure-Rust FIPS 180-4 SHA-1 used for Git blob OID comparison (`dirty_paths`)
/// and `.git/index` trailer checksum verification (`check_head`).
struct Sha1 {
    state: [u32; 5],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha1 {
    fn new() -> Self {
        Self {
            state: [
                0x6745_2301,
                0xEFCD_AB89,
                0x98BA_DCFE,
                0x1032_5476,
                0xC3D2_E1F0,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(state: &mut [u32; 5], block: &[u8; 64]) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = *state;
        for &wi in &w[0..20] {
            let temp = a
                .rotate_left(5)
                .wrapping_add((b & c) | ((!b) & d))
                .wrapping_add(e)
                .wrapping_add(0x5A82_7999)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        for &wi in &w[20..40] {
            let temp = a
                .rotate_left(5)
                .wrapping_add(b ^ c ^ d)
                .wrapping_add(e)
                .wrapping_add(0x6ED9_EBA1)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        for &wi in &w[40..60] {
            let temp = a
                .rotate_left(5)
                .wrapping_add((b & c) | (b & d) | (c & d))
                .wrapping_add(e)
                .wrapping_add(0x8F1B_BCDC)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        for &wi in &w[60..80] {
            let temp = a
                .rotate_left(5)
                .wrapping_add(b ^ c ^ d)
                .wrapping_add(e)
                .wrapping_add(0xCA62_C1D6)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len += data.len() as u64;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let block: &[u8; 64] = data[..64].try_into().unwrap();
            Self::compress(&mut self.state, block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 20] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);
        let mut out = [0u8; 20];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

fn git_blob_sha1(data: &[u8]) -> [u8; 20] {
    use std::io::Write;
    let mut sha = Sha1::new();
    let mut hdr = [0u8; 32];
    let mut cursor = std::io::Cursor::new(&mut hdr[..]);
    let _ = write!(cursor, "blob {}\0", data.len());
    let len = cursor.position() as usize;
    sha.update(&hdr[..len]);
    sha.update(data);
    sha.finalize()
}

fn adler32(bytes: &[u8]) -> u32 {
    const MOD: u32 = 65521;
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for chunk in bytes.chunks(5552) {
        for &b in chunk {
            s1 += u32::from(b);
            s2 += s1;
        }
        s1 %= MOD;
        s2 %= MOD;
    }
    (s2 << 16) | s1
}

struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
    buf: u64,
    cnt: u32,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            buf: 0,
            cnt: 0,
        }
    }

    #[inline]
    fn refill(&mut self) {
        while self.cnt <= 56 && self.pos < self.data.len() {
            self.buf |= u64::from(self.data[self.pos]) << self.cnt;
            self.cnt += 8;
            self.pos += 1;
        }
    }

    #[inline]
    fn read_bits(&mut self, n: u32) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        if self.cnt < n {
            self.refill();
            if self.cnt < n {
                return None;
            }
        }
        let v = (self.buf & ((1u64 << n) - 1)) as u32;
        self.buf >>= n;
        self.cnt -= n;
        Some(v)
    }

    fn align_byte(&mut self) {
        let drop_bits = self.cnt & 7;
        self.buf >>= drop_bits;
        self.cnt -= drop_bits;
        let back = (self.cnt / 8) as usize;
        self.pos -= back;
        self.buf = 0;
        self.cnt = 0;
    }

    fn read_bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        if end > self.data.len() {
            return None;
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Some(slice)
    }
}

const HUFF_FAST_BITS: u32 = 9;
const HUFF_FAST_SIZE: usize = 1 << HUFF_FAST_BITS;
const HUFF_FAST_MASK: usize = HUFF_FAST_SIZE - 1;

struct HuffTable {
    fast: [u16; HUFF_FAST_SIZE],
    counts: [u16; 16],
    symbols: [u16; 288],
}

impl HuffTable {
    fn build(lengths: &[u8]) -> Option<Self> {
        if lengths.len() > 288 {
            return None;
        }
        let mut counts = [0u16; 16];
        for &len in lengths {
            if len > 15 {
                return None;
            }
            if len != 0 {
                counts[usize::from(len)] += 1;
            }
        }
        let mut left = 1i32;
        for &count in &counts[1..=15] {
            left = (left << 1) - i32::from(count);
            if left < 0 {
                return None;
            }
        }
        let mut offsets = [0usize; 16];
        let mut total = 0usize;
        for len in 1..=15 {
            offsets[len] = total;
            total += usize::from(counts[len]);
        }
        let mut symbols = [0u16; 288];
        for (sym, &len) in lengths.iter().enumerate() {
            if len != 0 {
                let slot = offsets[usize::from(len)];
                symbols[slot] = sym as u16;
                offsets[usize::from(len)] = slot + 1;
            }
        }
        let mut fast = [0u16; HUFF_FAST_SIZE];
        let mut code = 0u32;
        let mut idx = 0usize;
        for len in 1..=15u32 {
            let count = usize::from(counts[len as usize]);
            if len <= HUFF_FAST_BITS {
                let step = 1usize << len;
                for _ in 0..count {
                    let sym = symbols[idx];
                    idx += 1;
                    let rev = (code.reverse_bits() >> (32 - len)) as usize;
                    let entry = (sym << 4) | (len as u16);
                    let mut slot = rev;
                    while slot < HUFF_FAST_SIZE {
                        fast[slot] = entry;
                        slot += step;
                    }
                    code += 1;
                }
            } else {
                idx += count;
                code += count as u32;
            }
            code <<= 1;
        }
        Some(Self {
            fast,
            counts,
            symbols,
        })
    }

    #[inline]
    fn decode(&self, br: &mut BitReader<'_>) -> Option<u16> {
        if br.cnt < 15 {
            br.refill();
        }
        let entry = self.fast[(br.buf as usize) & HUFF_FAST_MASK];
        if entry != 0 {
            let len = u32::from(entry & 0x0f);
            if br.cnt >= len {
                br.buf >>= len;
                br.cnt -= len;
                return Some(entry >> 4);
            }
            return None;
        }
        let mut code = 0i32;
        let mut first = 0i32;
        let mut index = 0usize;
        for len in 1..=15 {
            code |= br.read_bits(1)? as i32;
            let count = i32::from(self.counts[len]);
            if code - count < first {
                return Some(self.symbols[index + (code - first) as usize]);
            }
            index += count as usize;
            first = (first + count) << 1;
            code <<= 1;
        }
        None
    }
}

/// Pure-Rust RFC 1950 (zlib) + RFC 1951 (DEFLATE) decompressor with Adler-32
/// integrity check for reading Git loose commit and tree objects without
/// spawning `git`. Returns `None` on any invalid, unsupported, or oversized
/// input so callers fall back cleanly to `git ls-tree`.
fn inflate_zlib(data: &[u8]) -> Option<Vec<u8>> {
    const MAX_OBJ_BYTES: usize = 16 * 1024 * 1024;
    const CL_ORDER: [usize; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];
    const LEN_BASE: [usize; 29] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
        131, 163, 195, 227, 258,
    ];
    const LEN_EXTRA: [u32; 29] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    const DIST_BASE: [usize; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
        2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ];
    const DIST_EXTRA: [u32; 30] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
        13, 13,
    ];

    if data.len() < 6 {
        return None;
    }
    let cmf = data[0];
    let flg = data[1];
    if (cmf & 0x0f) != 8
        || (cmf >> 4) > 7
        || (flg & 0x20) != 0
        || !((u16::from(cmf) << 8) | u16::from(flg)).is_multiple_of(31)
    {
        return None;
    }

    let mut br = BitReader::new(&data[2..]);
    let mut out = Vec::with_capacity(data.len().saturating_mul(2).min(64 * 1024));

    loop {
        let bfinal = br.read_bits(1)?;
        let btype = br.read_bits(2)?;
        match btype {
            0 => {
                br.align_byte();
                let hdr = br.read_bytes(4)?;
                let len = u16::from_le_bytes([hdr[0], hdr[1]]);
                let nlen = u16::from_le_bytes([hdr[2], hdr[3]]);
                if len != !nlen {
                    return None;
                }
                let n = usize::from(len);
                if out.len().checked_add(n)? > MAX_OBJ_BYTES {
                    return None;
                }
                out.extend_from_slice(br.read_bytes(n)?);
            }
            1 | 2 => {
                let (litlen_tbl, dist_tbl) = if btype == 1 {
                    let mut ll = [0u8; 288];
                    ll[..144].fill(8);
                    ll[144..256].fill(9);
                    ll[256..280].fill(7);
                    ll[280..288].fill(8);
                    let dl = [5u8; 32];
                    (HuffTable::build(&ll)?, HuffTable::build(&dl)?)
                } else {
                    let hlit = br.read_bits(5)? as usize + 257;
                    let hdist = br.read_bits(5)? as usize + 1;
                    let hclen = br.read_bits(4)? as usize + 4;
                    if hlit > 286 || hdist > 30 || hclen > 19 {
                        return None;
                    }
                    let mut cl_lens = [0u8; 19];
                    for &idx in &CL_ORDER[..hclen] {
                        cl_lens[idx] = br.read_bits(3)? as u8;
                    }
                    let cl_tbl = HuffTable::build(&cl_lens)?;
                    let total = hlit + hdist;
                    let mut lens = [0u8; 316];
                    let mut i = 0usize;
                    while i < total {
                        let sym = cl_tbl.decode(&mut br)?;
                        match sym {
                            0..=15 => {
                                lens[i] = sym as u8;
                                i += 1;
                            }
                            16 => {
                                if i == 0 {
                                    return None;
                                }
                                let rep = br.read_bits(2)? as usize + 3;
                                if i + rep > total {
                                    return None;
                                }
                                let prev = lens[i - 1];
                                lens[i..i + rep].fill(prev);
                                i += rep;
                            }
                            17 => {
                                let rep = br.read_bits(3)? as usize + 3;
                                if i + rep > total {
                                    return None;
                                }
                                lens[i..i + rep].fill(0);
                                i += rep;
                            }
                            18 => {
                                let rep = br.read_bits(7)? as usize + 11;
                                if i + rep > total {
                                    return None;
                                }
                                lens[i..i + rep].fill(0);
                                i += rep;
                            }
                            _ => return None,
                        }
                    }
                    (
                        HuffTable::build(&lens[..hlit])?,
                        HuffTable::build(&lens[hlit..total])?,
                    )
                };

                loop {
                    let sym = litlen_tbl.decode(&mut br)?;
                    if sym < 256 {
                        if out.len() >= MAX_OBJ_BYTES {
                            return None;
                        }
                        out.push(sym as u8);
                    } else if sym == 256 {
                        break;
                    } else if sym <= 285 {
                        let li = usize::from(sym - 257);
                        let length = LEN_BASE[li] + br.read_bits(LEN_EXTRA[li])? as usize;
                        let dsym = usize::from(dist_tbl.decode(&mut br)?);
                        if dsym >= 30 {
                            return None;
                        }
                        let dist = DIST_BASE[dsym] + br.read_bits(DIST_EXTRA[dsym])? as usize;
                        if dist == 0 || dist > out.len() {
                            return None;
                        }
                        if out.len().checked_add(length)? > MAX_OBJ_BYTES {
                            return None;
                        }
                        let start = out.len() - dist;
                        if dist == 1 {
                            let b = out[start];
                            out.resize(out.len() + length, b);
                        } else if dist >= length {
                            out.extend_from_within(start..start + length);
                        } else {
                            out.reserve(length);
                            for off in 0..length {
                                let b = out[start + off];
                                out.push(b);
                            }
                        }
                    } else {
                        return None;
                    }
                }
            }
            _ => return None,
        }
        if bfinal == 1 {
            break;
        }
    }

    br.align_byte();
    let trailer = br.read_bytes(4)?;
    if br.pos != br.data.len() {
        return None;
    }
    let expected = u32::from_be_bytes([trailer[0], trailer[1], trailer[2], trailer[3]]);
    if adler32(&out) != expected {
        return None;
    }
    Some(out)
}

fn read_loose_git_object(
    objects_dir: &Path,
    oid_hex: &str,
    expected_kind: &[u8],
) -> Option<Vec<u8>> {
    if oid_hex.len() != 40 {
        return None;
    }
    let path = objects_dir.join(&oid_hex[..2]).join(&oid_hex[2..]);
    let raw = fs::read(path).ok()?;
    let mut inflated = inflate_zlib(&raw)?;
    let nul = inflated.iter().position(|&b| b == 0)?;
    let header = &inflated[..nul];
    let rest = header.strip_prefix(expected_kind)?;
    let size_bytes = rest.strip_prefix(b" ")?;
    let expected_size: usize = std::str::from_utf8(size_bytes).ok()?.parse().ok()?;
    let body_start = nul + 1;
    if inflated.len() - body_start != expected_size {
        return None;
    }
    inflated.drain(..body_start);
    Some(inflated)
}

fn walk_loose_tree(
    objects_dir: &Path,
    tree_hex: &str,
    prefix: &str,
    depth: usize,
    head_files: &mut HashMap<String, (u32, [u8; 20])>,
    submodules: &mut BTreeSet<PathBuf>,
) -> Option<()> {
    if depth >= 256 {
        return None;
    }
    let body = read_loose_git_object(objects_dir, tree_hex, b"tree")?;
    let mut pos = 0usize;
    let mut sub_hex_buf = [0u8; 40];
    while pos < body.len() {
        let sp = body[pos..].iter().position(|&b| b == b' ')?;
        let mode_bytes = &body[pos..pos + sp];
        pos += sp + 1;
        let nul = body[pos..].iter().position(|&b| b == 0)?;
        let name = std::str::from_utf8(&body[pos..pos + nul]).ok()?;
        if name.is_empty() || name == "." || name == ".." || name.contains('/') {
            return None;
        }
        pos += nul + 1;
        if pos + 20 > body.len() {
            return None;
        }
        let oid: [u8; 20] = body[pos..pos + 20].try_into().ok()?;
        pos += 20;
        let full_path = if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        };
        match mode_bytes {
            b"40000" | b"040000" => {
                hex_encode_lower(&oid, &mut sub_hex_buf);
                let sub_hex = std::str::from_utf8(&sub_hex_buf).ok()?;
                walk_loose_tree(
                    objects_dir,
                    sub_hex,
                    &full_path,
                    depth + 1,
                    head_files,
                    submodules,
                )?;
            }
            b"160000" => {
                submodules.insert(PathBuf::from(full_path));
            }
            b"100644" => {
                head_files.insert(full_path, (0o100644, oid));
            }
            b"100755" => {
                head_files.insert(full_path, (0o100755, oid));
            }
            b"120000" => {
                head_files.insert(full_path, (0o120000, oid));
            }
            _ => return None,
        }
    }
    Some(())
}

type HeadTreeFiles = HashMap<String, (u32, [u8; 20])>;

/// Pure-Rust replacement for `git ls-tree -r -z <head>` when the commit and
/// all reachable tree objects are present as loose SHA-1 objects under
/// `<git_dir>/objects`. Returns `None` if any object is packed, missing, or
/// non-standard so callers fall back seamlessly to `git ls-tree`.
fn try_ls_tree_loose(git_dir: &Path, head: &str) -> Option<(HeadTreeFiles, BTreeSet<PathBuf>)> {
    if std::env::var_os("GIT_OBJECT_DIRECTORY").is_some()
        || std::env::var_os("GIT_ALTERNATE_OBJECT_DIRECTORIES").is_some()
    {
        return None;
    }
    let objects_dir = git_dir.join("objects");
    let commit = read_loose_git_object(&objects_dir, head, b"commit")?;
    let rest = commit.strip_prefix(b"tree ")?;
    if rest.len() < 41 || rest[40] != b'\n' {
        return None;
    }
    let root_tree_hex = std::str::from_utf8(&rest[..40]).ok()?;
    if !root_tree_hex
        .bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let mut head_files = HashMap::new();
    let mut submodules = BTreeSet::new();
    walk_loose_tree(
        &objects_dir,
        root_tree_hex,
        "",
        0,
        &mut head_files,
        &mut submodules,
    )?;
    Some((head_files, submodules))
}

fn hex_to_oid20(hex: &[u8]) -> Option<[u8; 20]> {
    if hex.len() != 40 {
        return None;
    }
    let nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            _ => None,
        }
    };
    let mut out = [0u8; 20];
    for i in 0..20 {
        out[i] = (nibble(hex[i * 2])? << 4) | nibble(hex[i * 2 + 1])?;
    }
    Some(out)
}

fn hex_encode_lower(bytes: &[u8], out: &mut [u8]) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for (i, &b) in bytes.iter().enumerate() {
        out[i * 2] = HEX[(b >> 4) as usize];
        out[i * 2 + 1] = HEX[(b & 0x0f) as usize];
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    path: String,
    kind: String,
    before: Option<String>,
    after: Option<String>,
}

fn changes(before: &Tree, after: &Tree) -> Vec<Change> {
    before
        .keys()
        .chain(after.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|&p| before.get(p) != after.get(p))
        .map(|p| Change {
            path: p.clone(),
            kind: (if !before.contains_key(p) {
                "added"
            } else if !after.contains_key(p) {
                "deleted"
            } else {
                "modified"
            })
            .into(),
            before: before.get(p).cloned(),
            after: after.get(p).cloned(),
        })
        .collect()
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    task_id: String,
    revision_id: String,
    #[serde(default)]
    candidate_id: Option<String>,
    #[serde(default)]
    plan_id: Option<String>,
    #[serde(default)]
    run_id: Option<String>,
    #[serde(default)]
    replay: Receipt,
    #[serde(default)]
    destination_checks: Receipt,
    baseline_id: String,
    attempt: String,
    patch_id: String,
    head: String,
    index: String,
    branch: String,
    destination: PathBuf,
    design_hash: String,
    before: String,
    after: String,
    files: Vec<Change>,
    status: PatchStatus,
    // Kept for historical inspection only. Legacy checks cannot authorize a write.
    checks: Vec<Value>,
    #[serde(default)]
    verification_scope: Option<String>,
    operation_id: Option<String>,
    attribution: Value,
}

impl Plan {
    fn target(&self) -> &str {
        self.candidate_id.as_deref().unwrap_or(&self.revision_id)
    }

    fn verifying(&self) -> bool {
        self.run_id.as_deref().is_some_and(runs::running)
    }

    fn receipt(&self) -> &Receipt {
        if self.verification_scope.as_deref() == Some("destination") {
            &self.destination_checks
        } else {
            &self.replay
        }
    }

    fn receipt_mut(&mut self) -> &mut Receipt {
        if self.verification_scope.as_deref() == Some("destination") {
            &mut self.destination_checks
        } else {
            &mut self.replay
        }
    }

    fn registry(&self, store: &Store, board: &Task) -> Result<Option<Registry>> {
        let Some(expected) = &self.plan_id else {
            return Ok(None);
        };
        let current = Registry::load(store, board, &self.revision_id, self.target())?
            .context("Missing verification plan")?;
        ensure!(
            &current.plan_id == expected,
            "The verification plan was replaced. Prepare a new patch."
        );
        Ok(Some(current))
    }

    fn board(&self, store: &Store, task: &Task) -> Result<Task> {
        ensure!(
            task.locked_id.as_ref() == Some(&self.revision_id)
                && task.revisions[0].id == self.baseline_id
                && task.checkout == self.destination,
            "The source or locked design changed"
        );
        let mut seen_images = HashSet::new();
        let mut to_check = Vec::new();
        let r_design =
            collect_review_images(task, &self.revision_id, &mut seen_images, &mut to_check)?;
        let (board, attempt) = if self.candidate_id.is_some() {
            let board = implementation::target(store, task, self.candidate_id.as_deref())?;
            let attempt =
                collect_review_images(&board, self.target(), &mut seen_images, &mut to_check)?
                    .attempt
                    .clone();
            verify_review_images(store, &to_check)?;
            crate::policy::check_delivery(store, task, &self.revision_id)?;
            (board, attempt)
        } else {
            verify_review_images(store, &to_check)?;
            (task.clone(), r_design.attempt.clone())
        };
        ensure!(
            attempt.as_ref() == Some(&self.attempt),
            "Choose the current reviewed build"
        );
        crate::policy::check_delivery(store, &board, self.target())?;
        Ok(board)
    }

    fn check_gaps(&self, task: &Task, board: &Task) -> Result<()> {
        let gaps = task.gaps();
        ensure!(
            gaps.is_empty(),
            "Outstanding design reviews: {}",
            gaps.join(", ")
        );
        let gaps = board.gaps();
        ensure!(gaps.is_empty(), "Outstanding reviews: {}", gaps.join(", "));
        if self.candidate_id.is_some() {
            let gaps = candidate::gaps(task);
            ensure!(
                gaps.is_empty(),
                "Outstanding implementation checks: {}",
                gaps.join(", ")
            );
        } else {
            ensure!(
                !implementation::requires_candidate(task),
                "Request and verify an implementation before delivery."
            );
        }
        Ok(())
    }

    // One authorization decision for the report, checkout preflight and CI
    // evidence. Approval to write and the actual checkout position are separate.
    fn requirements(&self, store: &Store, task: &Task) -> Result<Registry> {
        let board = self.board(store, task)?;
        self.check_gaps(task, &board)?;
        self.registry(store, &board)?
            .context("Register project checks with verification.plan on the checkout machine.")
    }
}

struct Inputs {
    dir: PathBuf,
    base: PathBuf,
    result: PathBuf,
}

impl Inputs {
    fn new(store: &Store, task: &Task, revision: &Revision, patch_id: &str) -> Result<Self> {
        ensure!(
            patch_id.len() == 64 && patch_id.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid patch ID"
        );
        Ok(Self {
            dir: store.root(task).join("deliveries").join(patch_id),
            base: store.snapshot(task, &task.revisions[0]),
            result: store.snapshot(task, revision),
        })
    }

    fn save(&self, plan: &Plan) -> Result<()> {
        atomic(&self.dir.join("operation.json"), &serde_json::to_vec(plan)?)
    }

    fn load(store: &Store, task: &Task, input: &Value) -> Result<(Self, Plan)> {
        let patch_id = arg(input, "patchId")?;
        let inputs = Self::new(store, task, &task.revisions[0], patch_id)?;
        let plan: Plan = serde_json::from_slice(
            &fs::read(inputs.dir.join("operation.json")).context("Unknown patch for this task")?,
        )?;
        ensure!(
            plan.task_id == task.id
                && plan.patch_id == patch_id
                && input["revisionId"]
                    .as_str()
                    .is_none_or(|r| r == plan.revision_id),
            "Patch belongs to a different revision"
        );
        ensure!(
            input["candidateId"]
                .as_str()
                .is_none_or(|c| Some(c) == plan.candidate_id.as_deref())
                && input["planId"]
                    .as_str()
                    .is_none_or(|id| Some(id) == plan.plan_id.as_deref()),
            "Patch belongs to a different candidate or verification plan"
        );
        let revision = task.revision(plan.target())?;
        let mut paths = Self::new(store, task, revision, patch_id)?;
        paths.base = store.snapshot(task, task.revision(&plan.baseline_id)?);
        Ok((paths, plan))
    }

    fn validate_trees(&self, plan: &Plan) -> Result<(Tree, Tree)> {
        let patch = self.dir.join("design.patch");
        let (trees_res, digest_res) = std::thread::scope(|s| {
            let d = s.spawn(|| source::digest(&patch));
            let t = checkout::trees_pair(&self.base, &self.result);
            (t, d.join().unwrap())
        });
        let (before_tree, after_tree) = trees_res?;
        let (before_hash, after_hash) = std::thread::scope(|s| {
            let bh = s.spawn(|| tree_hash(&before_tree));
            let ah = tree_hash(&after_tree);
            (bh.join().unwrap(), ah)
        });
        ensure!(
            before_hash? == plan.before
                && after_hash? == plan.after
                && digest_res? == plan.design_hash,
            "The reviewed source, base or patch changed. Review a new revision."
        );
        Ok((before_tree, after_tree))
    }

    fn validate(&self, plan: &Plan) -> Result<()> {
        self.validate_trees(plan).map(|_| ())
    }
}

type ReviewImageCheck<'a> = (&'a Task, &'a crate::model::Observation, Option<&'a str>);

fn collect_review_images<'a>(
    task: &'a Task,
    rid: &str,
    checked_images: &mut HashSet<String>,
    to_check: &mut Vec<ReviewImageCheck<'a>>,
) -> Result<&'a Revision> {
    if let Some(replacement) = task.reconciliation["supersededBy"].as_str() {
        bail!(
            "This pending patch was superseded by {replacement} in task {}",
            arg(&task.reconciliation, "ownerId")?
        );
    }
    let r = task.revision(rid)?;
    ensure!(
        task.locked_id.as_deref() == Some(rid) && !r.superseded,
        "Lock the current design before preparing a patch"
    );
    ensure!(
        r.status == RevisionStatus::Ready && r.id != task.revisions[0].id,
        "This revision is not ready"
    );
    let mut queue_image = |obs: &'a crate::model::Observation, case_title: Option<&'a str>| {
        if let Some(h) = obs.hash.as_deref()
            && !checked_images.insert(h.to_owned())
        {
            return;
        }
        to_check.push((task, obs, case_title));
    };
    let obs = r
        .observations
        .iter()
        .find(|o| Some(&o.id) == r.review.as_ref() && Some(&o.attempt) == r.attempt.as_ref())
        .context("The review does not match the current build")?;
    queue_image(obs, None);
    if let Some(oid) = &r.screen_review {
        let evidence = r
            .observations
            .iter()
            .find(|o| &o.id == oid && Some(&o.attempt) == r.attempt.as_ref())
            .context("The screen review does not match the current build")?;
        queue_image(evidence, None);
    }
    for case in task
        .cases
        .iter()
        .filter(|case| case.required && case.status == CaseStatus::Ready)
    {
        let obs = r
            .observations
            .iter()
            .find(|o| {
                Some(&o.id) == case.observation_id.as_ref()
                    && Some(&o.attempt) == r.attempt.as_ref()
                    && o.context.get("caseId").and_then(Value::as_str) == Some(case.id.as_str())
            })
            .with_context(|| format!("Review {} again on this revision", case.title))?;
        queue_image(obs, Some(case.title.as_str()));
    }
    Ok(r)
}

fn verify_review_images(store: &Store, to_check: &[ReviewImageCheck<'_>]) -> Result<()> {
    let check_one = |(task, obs, title): &ReviewImageCheck<'_>| -> Result<()> {
        match title {
            Some(title) => {
                store
                    .image(task, obs)
                    .with_context(|| format!("Missing visual evidence for {title}"))?;
            }
            None => {
                store.image(task, obs)?;
            }
        }
        Ok(())
    };
    if to_check.len() < 2 {
        for item in to_check {
            check_one(item)?;
        }
        return Ok(());
    }
    let workers = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .min(4)
        .min(to_check.len());
    let chunk_size = to_check.len().div_ceil(workers);
    std::thread::scope(|s| -> Result<()> {
        let mut handles = Vec::with_capacity(workers.saturating_sub(1));
        let mut chunks = to_check.chunks(chunk_size);
        let first = chunks.next().unwrap_or(&[]);
        for chunk in chunks {
            let check_one = &check_one;
            handles.push(s.spawn(move || -> Result<()> {
                for item in chunk {
                    check_one(item)?;
                }
                Ok(())
            }));
        }
        let first_res = (|| -> Result<()> {
            for item in first {
                check_one(item)?;
            }
            Ok(())
        })();
        let mut first_err = first_res.err();
        for handle in handles {
            if let Err(err) = handle.join().unwrap()
                && first_err.is_none()
            {
                first_err = Some(err);
            }
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    })
}

fn reviewed_with_seen<'a>(
    store: &Store,
    task: &'a Task,
    rid: &str,
    checked_images: &mut HashSet<String>,
) -> Result<&'a Revision> {
    let mut to_check = Vec::new();
    let r = collect_review_images(task, rid, checked_images, &mut to_check)?;
    verify_review_images(store, &to_check)?;
    Ok(r)
}

type PreparedPatch = (
    Inputs,
    Plan,
    Task,
    Option<Registry>,
    bool,
    Option<Vec<u8>>,
    bool,
);

fn prepare(store: &Store, task: &Task, input: &Value) -> Result<PreparedPatch> {
    let rid = input["revisionId"]
        .as_str()
        .or(task.locked_id.as_deref())
        .context("Choose a locked revision")?;
    let mut seen_images = HashSet::new();
    let candidate = input["candidateId"].as_str();
    let (board, r_owned);
    let r = {
        let mut to_check = Vec::new();
        let r_design = collect_review_images(task, rid, &mut seen_images, &mut to_check)?;
        if let Some(cid) = candidate {
            board = implementation::target(store, task, Some(cid))?;
            r_owned = collect_review_images(&board, cid, &mut seen_images, &mut to_check)?.clone();
            verify_review_images(store, &to_check)?;
            &r_owned
        } else {
            verify_review_images(store, &to_check)?;
            board = task.clone();
            r_design
        }
    };
    let registry = if candidate.is_none() && implementation::requires_candidate(task) {
        None
    } else {
        Registry::load(store, &board, rid, &r.id)?
    };
    let plan_id = registry.as_ref().map(|p| p.plan_id.clone());
    ensure!(
        input["planId"]
            .as_str()
            .is_none_or(|v| Some(v) == plan_id.as_deref()),
        "Unknown or stale verification plan"
    );
    let attempt = r.attempt.as_deref().context("No reviewed build")?;
    let original = store.root(task).join(attempt).join("changes.patch");
    let design_hash = source::digest(&original)?;
    let patch_id = hash(serde_json::to_vec(&(
        &task.id,
        rid,
        candidate,
        &plan_id,
        attempt,
        &task.head,
        &task.index,
        &task.branch,
        &design_hash,
    ))?);
    let paths = Inputs::new(store, task, r, &patch_id)?;
    let attribution = json!({"include":input["include"],"exclude":input["exclude"],"taskEdits":input["taskEdits"],"featureFiles":input["featureFiles"]});
    if paths.dir.join("operation.json").is_file() {
        let (_, mut plan) = Inputs::load(store, task, &json!({"patchId":patch_id}))?;
        let needs_save = attribution
            .as_object()
            .unwrap()
            .values()
            .any(|v| !v.is_null());
        if needs_save {
            plan.attribution = attribution;
        }
        return Ok((paths, plan, board, registry, false, None, needs_save));
    }
    let manifest = (!task.standalone).then(|| store.manifest(task));
    let (submodules_res, trees_res) = std::thread::scope(|s| {
        let sub = s.spawn(|| -> Result<()> {
            if let Some(manifest) = &manifest {
                source::check_submodules(manifest, &paths.base, &paths.result)?;
            }
            Ok(())
        });
        let pair = checkout::trees_pair(&paths.base, &paths.result);
        (sub.join().unwrap(), pair)
    });
    submodules_res?;
    let (before, after) = trees_res?;
    let (before_hash, after_hash) = std::thread::scope(|s| {
        let bh = s.spawn(|| tree_hash(&before));
        let ah = tree_hash(&after);
        (bh.join().unwrap(), ah)
    });
    let (before_hash, after_hash) = (before_hash?, after_hash?);
    if candidate.is_some() {
        let impact = &task.implementation["privateFacts"]["impact"];
        if impact.is_object() {
            ensure!(
                impact["before"] == before_hash && impact["after"] == after_hash,
                "The approved implementation source changed. Rebuild and review it."
            );
        }
    }
    let files = changes(&before, &after);
    ensure!(!files.is_empty(), "This design has no changes");
    for file in &files {
        ensure!(
            !file
                .before
                .iter()
                .chain(file.after.iter())
                .any(|s| s.starts_with("link:")),
            "Delivery cannot change symbolic links: {}",
            file.path
        );
        if let (Some(a), Some(b)) = (&file.before, &file.after) {
            let mode = |stamp: &str| u32::from_str_radix(stamp.split_once(':').unwrap().0, 8);
            ensure!(
                (mode(a)? ^ mode(b)?) & !0o111 == 0,
                "Git cannot represent the permission change in {}. Preserve the original read/write bits.",
                file.path
            );
        }
    }
    fs::create_dir_all(&paths.dir)?;
    let patch = paths.dir.join("design.patch");
    let changed_paths: Vec<PathBuf> = files.iter().map(|c| PathBuf::from(&c.path)).collect();
    let patch_bytes = source::diff_known(&paths.base, &paths.result, &changed_paths, &patch)?;
    ensure!(
        hash(&patch_bytes) == design_hash,
        "This source no longer matches the reviewed patch"
    );
    let plan = Plan {
        task_id: task.id.clone(),
        revision_id: rid.into(),
        candidate_id: candidate.map(str::to_owned),
        plan_id,
        run_id: None,
        replay: Receipt::default(),
        destination_checks: Receipt::default(),
        baseline_id: task.revisions[0].id.clone(),
        attempt: attempt.into(),
        patch_id,
        head: task.head.clone(),
        index: task.index.clone(),
        branch: if task.standalone {
            String::new()
        } else if task.branch.is_empty() {
            branch(&task.checkout)?
        } else {
            task.branch.clone()
        },
        destination: task.checkout.clone(),
        design_hash,
        before: before_hash,
        after: after_hash,
        files,
        status: PatchStatus::Prepared,
        checks: vec![],
        verification_scope: None,
        operation_id: None,
        attribution,
    };
    Ok((paths, plan, board, registry, true, Some(patch_bytes), true))
}

fn git_config_has_no_filters(git_dir: &Path) -> bool {
    if std::env::var_os("GIT_CONFIG_PARAMETERS").is_some()
        || std::env::var_os("GIT_CONFIG_COUNT").is_some()
        || git_dir.join("commondir").exists()
    {
        return false;
    }
    if let Ok(attrs) = fs::read_to_string(git_dir.join("info/attributes"))
        && attrs.lines().any(|line| {
            let trimmed = line.trim();
            !trimmed.is_empty() && !trimmed.starts_with('#')
        })
    {
        return false;
    }
    let Ok(config) = fs::read_to_string(git_dir.join("config")) else {
        return false;
    };
    let lower = config.to_ascii_lowercase();
    !lower.contains("autocrlf")
        && !lower.contains("eol")
        && !lower.contains("filter")
        && !lower.contains("safecrlf")
        && !lower.contains("worktree")
        && !lower.contains("include")
}

// Fast 0-process (loose objects) / 1-process (packed fallback) dirty_paths:
// reads loose commit & tree objects in pure Rust (falling back to
// `git ls-tree -r -z <head>` when packed) + pure-Rust parallel Git blob SHA-1
// comparison against `base`. Returns Ok(None) to fall back to the 3-command
// git path whenever attributes, filters, CRLF conversion, or non-SHA1 formats
// could apply.
fn try_dirty_paths_fast(
    plan: &Plan,
    base: &Path,
    git_dir: &Path,
    manifest_submodules: Option<&BTreeSet<PathBuf>>,
) -> Result<Option<BTreeSet<String>>> {
    if plan.head.len() != 40
        || !plan
            .head
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        || !git_config_has_no_filters(git_dir)
    {
        return Ok(None);
    }
    let req_id = crate::logs::request_id();
    let (loose_res, live_subs_res) = if let Some(subs) = manifest_submodules {
        (try_ls_tree_loose(git_dir, &plan.head), Ok(subs.clone()))
    } else {
        std::thread::scope(|s| {
            let sub = s.spawn(|| {
                crate::logs::scoped(req_id.clone(), || source::submodules(&plan.destination))
            });
            let loose = try_ls_tree_loose(git_dir, &plan.head);
            (loose, sub.join().unwrap())
        })
    };
    let mut submodules = live_subs_res?;
    let head_files: HashMap<String, (u32, [u8; 20])> = if let Some((files, tree_subs)) = loose_res {
        submodules.extend(tree_subs);
        files
    } else {
        let output = Command::new("git")
            .current_dir(base)
            .env("GIT_DIR", git_dir)
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_WORK_TREE")
            .args([
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                "ls-tree",
                "-r",
                "-z",
                &plan.head,
            ])
            .logged_output("ls-tree")?;
        ensure!(
            output.status.success(),
            "The original feature base is unavailable"
        );
        let mut head_files: HashMap<String, (u32, [u8; 20])> = HashMap::new();
        for row in output.stdout.split(|&b| b == 0).filter(|r| !r.is_empty()) {
            let Some(tab) = row.iter().position(|&b| b == b'\t') else {
                return Ok(None);
            };
            let meta = &row[..tab];
            let Ok(path) = std::str::from_utf8(&row[tab + 1..]) else {
                return Ok(None);
            };
            let mut parts = meta.split(|&b| b == b' ');
            let (Some(mode_bytes), Some(kind), Some(oid_hex), None) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            else {
                return Ok(None);
            };
            if mode_bytes == b"160000" {
                submodules.insert(PathBuf::from(path));
                continue;
            }
            if kind != b"blob" {
                return Ok(None);
            }
            let mode = match mode_bytes {
                b"100644" => 0o100644u32,
                b"100755" => 0o100755u32,
                b"120000" => 0o120000u32,
                _ => return Ok(None),
            };
            let Some(oid) = hex_to_oid20(oid_hex) else {
                return Ok(None);
            };
            head_files.insert(path.to_owned(), (mode, oid));
        }
        head_files
    };

    let mut base_entries: Vec<(String, PathBuf)> = Vec::new();
    let mut found_gitattributes = false;
    fn walk_base(
        root: &Path,
        dir: &Path,
        submodules: &BTreeSet<PathBuf>,
        out: &mut Vec<(String, PathBuf)>,
        found_attrs: &mut bool,
    ) -> Result<()> {
        let has_subs = !submodules.is_empty();
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            let rel_path = path.strip_prefix(root)?;
            if has_subs && rel_path.ancestors().any(|d| submodules.contains(d)) {
                continue;
            }
            let rel = rel_path.to_str().context("Non-UTF8 path in snapshot")?;
            validate_path(rel)?;
            let ty = item.file_type()?;
            if ty.is_dir() {
                walk_base(root, &path, submodules, out, found_attrs)?;
            } else {
                if item.file_name() == OsStr::new(".gitattributes") {
                    *found_attrs = true;
                    return Ok(());
                }
                out.push((rel.to_owned(), path));
            }
        }
        Ok(())
    }
    walk_base(
        base,
        base,
        &submodules,
        &mut base_entries,
        &mut found_gitattributes,
    )?;
    if found_gitattributes {
        return Ok(None);
    }

    let mut base_names: HashSet<&str> = HashSet::with_capacity(base_entries.len());
    for (rel, _) in &base_entries {
        base_names.insert(rel.as_str());
    }

    enum CheckOutcome {
        Clean,
        Dirty,
        Fallback,
    }
    let check_one = |(rel, path): &(String, PathBuf), buf: &mut Vec<u8>| -> Result<CheckOutcome> {
        let Some(&(head_mode, head_oid)) = head_files.get(rel) else {
            return Ok(CheckOutcome::Dirty);
        };
        let meta = fs::symlink_metadata(path)?;
        if meta.is_symlink() {
            if head_mode != 0o120000 {
                return Ok(CheckOutcome::Dirty);
            }
            let target = fs::read_link(path)?;
            let oid = git_blob_sha1(target.as_os_str().as_encoded_bytes());
            return Ok(if oid == head_oid {
                CheckOutcome::Clean
            } else {
                CheckOutcome::Dirty
            });
        }
        if !meta.is_file() || (head_mode != 0o100644 && head_mode != 0o100755) {
            return Ok(CheckOutcome::Dirty);
        }
        let exec = (meta.permissions().mode() & 0o100) != 0;
        if exec != (head_mode == 0o100755) {
            return Ok(CheckOutcome::Dirty);
        }
        buf.clear();
        File::open(path)?.read_to_end(buf)?;
        if git_blob_sha1(buf) == head_oid {
            return Ok(CheckOutcome::Clean);
        }
        if buf.contains(&b'\r') {
            return Ok(CheckOutcome::Fallback);
        }
        Ok(CheckOutcome::Dirty)
    };

    let mut dirty = BTreeSet::new();
    let workers = if base_entries.len() < 8 {
        1
    } else {
        std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(8)
            .min(base_entries.len())
    };
    if workers <= 1 {
        let mut buf = Vec::with_capacity(8192);
        for entry in &base_entries {
            match check_one(entry, &mut buf)? {
                CheckOutcome::Clean => {}
                CheckOutcome::Dirty => {
                    dirty.insert(entry.0.clone());
                }
                CheckOutcome::Fallback => return Ok(None),
            }
        }
    } else {
        let chunk = (base_entries.len() / (workers * 4)).clamp(1, 16);
        let next = AtomicUsize::new(0);
        let fallback = AtomicBool::new(false);
        let failed = AtomicBool::new(false);
        let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
        let local_dirty: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let run_worker = || {
            let mut mine = Vec::new();
            let mut buf = Vec::with_capacity(8192);
            loop {
                if failed.load(Ordering::Relaxed) || fallback.load(Ordering::Relaxed) {
                    break;
                }
                let start = next.fetch_add(chunk, Ordering::Relaxed);
                if start >= base_entries.len() {
                    break;
                }
                let end = (start + chunk).min(base_entries.len());
                for entry in &base_entries[start..end] {
                    if failed.load(Ordering::Relaxed) || fallback.load(Ordering::Relaxed) {
                        break;
                    }
                    match check_one(entry, &mut buf) {
                        Ok(CheckOutcome::Clean) => {}
                        Ok(CheckOutcome::Dirty) => mine.push(entry.0.clone()),
                        Ok(CheckOutcome::Fallback) => {
                            fallback.store(true, Ordering::Relaxed);
                            break;
                        }
                        Err(err) => {
                            failed.store(true, Ordering::Relaxed);
                            let mut slot = first_err.lock().unwrap();
                            if slot.is_none() {
                                *slot = Some(err);
                            }
                            break;
                        }
                    }
                }
            }
            if !mine.is_empty() {
                local_dirty.lock().unwrap().extend(mine);
            }
        };
        std::thread::scope(|s| {
            for _ in 1..workers {
                s.spawn(run_worker);
            }
            run_worker();
        });
        if let Some(err) = first_err.into_inner().unwrap() {
            return Err(err);
        }
        if fallback.load(Ordering::Relaxed) {
            return Ok(None);
        }
        dirty.extend(local_dirty.into_inner().unwrap());
    }

    for path in head_files.keys() {
        if !base_names.contains(path.as_str()) {
            validate_path(path)?;
            if !Path::new(path)
                .ancestors()
                .any(|dir| submodules.contains(dir))
            {
                dirty.insert(path.clone());
            }
        }
    }
    Ok(Some(dirty))
}

// Full feature attribution is deliberately separate from the shippable patch.
// A dirty path is not a task edit until the caller supplies history or resolves
// ownership. Only materialize the affected subset of HEAD to keep Git untouched.
fn dirty_paths(plan: &Plan, base: &Path) -> Result<BTreeSet<String>> {
    type DirtyCacheKey = (PathBuf, String, String, PathBuf);
    static DIRTY_CACHE: std::sync::LazyLock<
        std::sync::Mutex<std::collections::HashMap<DirtyCacheKey, BTreeSet<String>>>,
    > = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let cache_key = (
        plan.destination.clone(),
        plan.head.clone(),
        plan.before.clone(),
        base.to_path_buf(),
    );
    if let Some(cached) = DIRTY_CACHE.lock().unwrap().get(&cache_key).cloned() {
        return Ok(cached);
    }
    let git_dir = checkout::git_dir(&plan.destination)?;
    let submodules_from_manifest = (|| -> Option<BTreeSet<PathBuf>> {
        #[derive(Deserialize)]
        struct StoredManifest {
            head: String,
            index: String,
            #[serde(default)]
            submodules: BTreeSet<PathBuf>,
        }
        let path = base.parent()?.join("manifest.json");
        let bytes = fs::read(path).ok()?;
        let stored: StoredManifest = serde_json::from_slice(&bytes).ok()?;
        (stored.head == plan.head && stored.index == plan.index).then_some(stored.submodules)
    })();
    if let Some(result) =
        try_dirty_paths_fast(plan, base, &git_dir, submodules_from_manifest.as_ref())?
    {
        let mut cache = DIRTY_CACHE.lock().unwrap();
        if cache.len() >= 64 {
            cache.clear();
        }
        cache.insert(cache_key, result.clone());
        return Ok(result);
    }
    let private = tempfile::tempdir()?;
    let index_file = private.path().join("index");
    let run = |args: &[&str]| -> Result<Vec<u8>> {
        let output = Command::new("git")
            .current_dir(base)
            .env("GIT_DIR", &git_dir)
            .env("GIT_INDEX_FILE", &index_file)
            .env("GIT_WORK_TREE", base)
            .args(["--no-optional-locks", "-c", "core.fsmonitor=false"])
            .args(args)
            .logged_output(args[0])?;
        ensure!(
            output.status.success(),
            "The original feature base is unavailable"
        );
        Ok(output.stdout)
    };
    let req_id = crate::logs::request_id();
    let (read_tree_res, live_submodules_res) = if let Some(subs) = submodules_from_manifest {
        (run(&["read-tree", &plan.head]), Ok(subs))
    } else {
        std::thread::scope(|s| {
            let sub = s.spawn(|| {
                crate::logs::scoped(req_id.clone(), || source::submodules(&plan.destination))
            });
            let rt = run(&["read-tree", &plan.head]);
            (rt, sub.join().unwrap())
        })
    };
    read_tree_res?;
    // A submodule belongs to another repository, so it has no edits to attribute.
    let mut submodules = live_submodules_res?;
    let (diff_res, ls_res) = std::thread::scope(|s| {
        let req_d = req_id.clone();
        let req_ls = req_id;
        let run_ref = &run;
        let d = s.spawn(move || {
            crate::logs::scoped(req_d, || {
                run_ref(&[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--name-only",
                    "-z",
                ])
            })
        });
        let ls = s.spawn(move || {
            crate::logs::scoped(req_ls, || {
                run_ref(&["ls-files", "-t", "--stage", "--others", "-z"])
            })
        });
        (d.join().unwrap(), ls.join().unwrap())
    });
    let diff_names = diff_res?;
    let ls_out = ls_res?;
    let mut raw_paths: Vec<&[u8]> = diff_names
        .split(|&v| v == 0)
        .filter(|v| !v.is_empty())
        .collect();
    for row in ls_out.split(|&v| v == 0).filter(|v| !v.is_empty()) {
        ensure!(
            row.len() >= 3 && row[1] == b' ',
            "The original feature base is unavailable"
        );
        let tag = row[0];
        let rest = &row[2..];
        if tag == b'?' {
            raw_paths.push(rest);
        } else if rest.starts_with(b"160000 ")
            && let Some((_, path)) = std::str::from_utf8(rest)?.split_once('\t')
        {
            submodules.insert(path.into());
        }
    }
    let mut result = BTreeSet::new();
    for path in raw_paths {
        let p = std::str::from_utf8(path)?;
        validate_path(p)?;
        if !Path::new(p).ancestors().any(|dir| submodules.contains(dir)) {
            result.insert(p.to_owned());
        }
    }
    let mut cache = DIRTY_CACHE.lock().unwrap();
    if cache.len() >= 64 {
        cache.clear();
    }
    cache.insert(cache_key, result.clone());
    Ok(result)
}

fn materialize(path: &Path, data: &[u8], executable: bool) -> Result<()> {
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, data)?;
    fs::set_permissions(
        path,
        fs::Permissions::from_mode(if executable { 0o700 } else { 0o600 }),
    )?;
    Ok(())
}

fn as_set(v: &Value) -> Result<BTreeSet<String>> {
    if v.is_null() {
        return Ok(BTreeSet::new());
    }
    Ok(serde_json::from_value(v.clone())?)
}

fn replay_edit(body: &mut String, before: &str, after: &str) -> Result<()> {
    ensure!(
        !before.is_empty() && body.matches(before).count() == 1,
        "Edit does not have a unique match"
    );
    *body = body.replacen(before, after, 1);
    Ok(())
}

// When the implementation changed a single span, retain the same change in
// the reconstructed task file without carrying unrelated same-line edits.
fn replay_design(body: &mut String, old: &str, new: &str) -> Result<()> {
    if old == new {
        return Ok(());
    }
    if *body == old {
        *body = new.into();
        return Ok(());
    }
    let n: usize = old
        .chars()
        .zip(new.chars())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum();
    let m: usize = old[n..]
        .chars()
        .rev()
        .zip(new[n..].chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum();
    replay_edit(body, &old[n..old.len() - m], &new[n..new.len() - m])
}

type FeatureCacheKey = (String, String, String, String, String, PathBuf, String);
type FeatureCacheValue = (String, Vec<String>, String);
type FeatureCacheMap = std::collections::HashMap<FeatureCacheKey, FeatureCacheValue>;

static FEATURE_CACHE: std::sync::LazyLock<std::sync::Mutex<FeatureCacheMap>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

fn feature_cache_key(plan: &Plan) -> FeatureCacheKey {
    (
        plan.patch_id.clone(),
        plan.before.clone(),
        plan.after.clone(),
        plan.head.clone(),
        plan.branch.clone(),
        plan.destination.clone(),
        plan.attribution.to_string(),
    )
}

fn feature_cached(plan: &Plan, paths: &Inputs) -> Option<FeatureCacheValue> {
    if !paths.dir.join("design.patch").is_file() {
        return None;
    }
    let key = feature_cache_key(plan);
    FEATURE_CACHE.lock().unwrap().get(&key).cloned()
}

fn feature(plan: &Plan, paths: &Inputs) -> Result<FeatureCacheValue> {
    let cache_key = feature_cache_key(plan);
    if paths.dir.join("design.patch").is_file()
        && let Some(cached) = FEATURE_CACHE.lock().unwrap().get(&cache_key).cloned()
    {
        return Ok(cached);
    }
    let computed = compute_feature(plan, paths)?;
    let mut cache = FEATURE_CACHE.lock().unwrap();
    if cache.len() >= 64 {
        cache.clear();
    }
    cache.insert(cache_key, computed.clone());
    Ok(computed)
}

fn compute_feature(plan: &Plan, paths: &Inputs) -> Result<(String, Vec<String>, String)> {
    if plan.branch.is_empty() {
        let work = tempfile::tempdir()?;
        let h = work.path().join("head");
        fs::create_dir(&h)?;
        let patch = work.path().join("feature.patch");
        source::diff(&h, &paths.result, &patch)?;
        return Ok((fs::read_to_string(patch)?, vec![], String::new()));
    }
    let include = as_set(&plan.attribution["include"])?;
    let exclude = as_set(&plan.attribution["exclude"])?;
    ensure!(
        include.is_disjoint(&exclude),
        "A file cannot be both included and excluded"
    );
    let dirty = dirty_paths(plan, &paths.base)?;
    if dirty.is_empty() {
        return Ok((
            fs::read_to_string(paths.dir.join("design.patch"))?,
            vec![],
            String::new(),
        ));
    }
    let work = tempfile::tempdir()?;
    let h = work.path().join("head");
    let f = work.path().join("feature");
    fs::create_dir(&h)?;
    fs::create_dir(&f)?;
    let mut disputed = Vec::new();
    let mut paths_to_show = dirty.clone();
    paths_to_show.extend(plan.files.iter().map(|c| c.path.clone()));
    let proposed = work.path().join("unfinished");
    fs::create_dir(&proposed)?;
    for path in paths_to_show {
        validate_path(&path)?;
        let current = paths.base.join(&path);
        let final_file = paths.result.join(&path);
        let obj = format!("{}:{}", plan.head, path);
        let mode = git(
            &plan.destination,
            &[
                "--literal-pathspecs",
                "ls-tree",
                "-z",
                &plan.head,
                "--",
                &path,
            ],
        )?;
        let origin = if mode.starts_with(b"100") {
            let bytes = git(&plan.destination, &["cat-file", "blob", &obj])?;
            materialize(&h.join(&path), &bytes, mode.starts_with(b"100755"))?;
            Some(bytes)
        } else {
            ensure!(mode.is_empty(), "Cannot attribute non-file path {path}");
            None
        };
        let write_snapshot = |from: &Path, destination: &Path| -> Result<()> {
            match fs::symlink_metadata(from) {
                Ok(m) => {
                    ensure!(m.is_file(), "Cannot attribute link {path}");
                    materialize(
                        &destination.join(&path),
                        &fs::read(from)?,
                        m.permissions().mode() & 0o111 != 0,
                    )?;
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            Ok(())
        };
        write_snapshot(&current, &proposed)?;
        if !dirty.contains(&path) || include.contains(&path) {
            write_snapshot(&final_file, &f)?;
            continue;
        }
        if let Some(exact) = plan.attribution["featureFiles"].get(&path) {
            if !exact.is_null() {
                materialize(
                    &f.join(&path),
                    exact
                        .as_str()
                        .context("Expected full task-owned file contents")?
                        .as_bytes(),
                    mode.starts_with(b"100755"),
                )?;
            }
            continue;
        }
        let history = plan.attribution["taskEdits"]
            .get(&path)
            .and_then(|e| e.as_array());
        let attributed = history.is_some() || exclude.contains(&path);
        let design = plan.files.iter().any(|c| c.path == path);
        if !attributed {
            disputed.push(path.clone());
        }
        let reconstructed = (|| -> Result<Option<Vec<u8>>> {
            if !design && history.is_none() {
                return Ok(origin.clone());
            }
            let mut body = String::from_utf8(origin.clone().context("The file is new")?)?;
            if let Some(edits) = history {
                for edit in edits {
                    replay_edit(
                        &mut body,
                        arg(edit, "before")?,
                        edit["after"].as_str().context("Missing replacement")?,
                    )?;
                }
            }
            if design {
                replay_design(
                    &mut body,
                    &fs::read_to_string(&current)?,
                    &fs::read_to_string(&final_file)?,
                )?;
            }
            Ok(Some(body.into_bytes()))
        })();
        match reconstructed {
            Ok(Some(bytes)) => materialize(&f.join(&path), &bytes, mode.starts_with(b"100755"))?,
            Ok(None) => {}
            Err(_) => {
                if attributed {
                    disputed.push(path.clone());
                }
                write_snapshot(&final_file, &f)?;
            }
        }
    }
    let patch_feature = work.path().join("feature.patch");
    let patch_proposed = work.path().join("proposed.patch");
    let difference = |base: &Path, result: &Path, out: &Path| -> Result<String> {
        if tree(base)? == tree(result)? {
            return Ok(String::new());
        }
        source::diff(base, result, out)?;
        Ok(fs::read_to_string(out)?)
    };
    let (feature_diff, proposed_diff) = std::thread::scope(|s| {
        let a = s.spawn(|| difference(&h, &f, &patch_feature));
        let b = s.spawn(|| difference(&h, &proposed, &patch_proposed));
        (a.join().unwrap(), b.join().unwrap())
    });
    Ok((feature_diff?, disputed, proposed_diff?))
}

// A new ignore rule could hide a file after a successful physical write.
// Check the proposed files against the target index and the replayed rules
// before changing the checkout.
fn ignored_inputs(plan: &Plan, work: &Path) -> Result<()> {
    if plan.branch.is_empty() {
        return Ok(());
    }
    let git_dir = checkout::git_dir(&plan.destination)?;
    let output = Command::new("git")
        .current_dir(work)
        .env("GIT_DIR", &git_dir)
        .env("GIT_WORK_TREE", work)
        .env_remove("GIT_INDEX_FILE")
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
        ])
        .logged_output("ls-files")?;
    ensure!(
        output.status.success(),
        "Cannot check ignored delivery files"
    );
    ensure!(
        output.stdout.is_empty(),
        "Proposed files would be ignored by Git: {}",
        String::from_utf8_lossy(&output.stdout).replace('\0', " ")
    );
    Ok(())
}

fn same_git_view(a: &Tree, b: &Tree) -> Result<bool> {
    if a.len() != b.len() {
        return Ok(false);
    }
    for ((ka, va), (kb, vb)) in a.iter().zip(b.iter()) {
        if ka != kb {
            return Ok(false);
        }
        if va == vb {
            continue;
        }
        match (va.split_once(':'), vb.split_once(':')) {
            (Some((ma, ha)), Some((mb, hb))) if ma != "link" && mb != "link" => {
                if ha != hb
                    || (u32::from_str_radix(ma, 8)? & 0o100)
                        != (u32::from_str_radix(mb, 8)? & 0o100)
                {
                    return Ok(false);
                }
            }
            _ => return Ok(false),
        }
    }
    Ok(true)
}

fn parse_hunk_range(token: &[u8], prefix: u8) -> Option<(usize, usize)> {
    let rest = token.strip_prefix(&[prefix])?;
    let text = std::str::from_utf8(rest).ok()?;
    match text.split_once(',') {
        Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
        None => Some((text.parse().ok()?, 1)),
    }
}

fn parse_hunk_header(line: &[u8]) -> Option<(usize, usize, usize, usize)> {
    let rest = line.strip_prefix(b"@@ ")?;
    let end = rest.windows(3).position(|w| w == b" @@")?;
    let header = &rest[..end];
    let mut parts = header.split(|&b| b == b' ');
    let old = parts.next()?;
    let new = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let (old_start, old_count) = parse_hunk_range(old, b'-')?;
    let (new_start, new_count) = parse_hunk_range(new, b'+')?;
    Some((old_start, old_count, new_start, new_count))
}

fn matches_diff_line(actual: &[u8], content: &[u8], has_nl: bool) -> bool {
    if has_nl {
        actual.len() == content.len() + 1
            && actual.ends_with(b"\n")
            && &actual[..content.len()] == content
    } else {
        actual == content
    }
}

// Pure-Rust exact unified-diff replay for standard text edits, additions, and
// deletions inside `work`. Validates every path, target, and hunk in memory
// before mutating disk; returns Ok(false) without touching `work` on any
// binary patch, mode change, symlink, offset, or conflict so callers fall back
// cleanly to `git apply`.
fn parents_are_real_dirs(dest: &Path, rel: &str) -> bool {
    let mut cur = dest.to_path_buf();
    if let Some(parent) = Path::new(rel).parent() {
        for comp in parent.components() {
            cur.push(comp);
            match fs::symlink_metadata(&cur) {
                Ok(m) if m.is_dir() => {}
                _ => return false,
            }
        }
    }
    true
}

#[cfg(test)]
fn try_apply_simple_patch(dest: &Path, patch: &[u8]) -> Result<bool> {
    try_apply_simple_patch_tracking(dest, patch, None)
}

fn try_apply_simple_patch_tracking(
    dest: &Path,
    patch: &[u8],
    mut tracked_tree: Option<&mut Tree>,
) -> Result<bool> {
    if patch.is_empty() {
        return Ok(false);
    }
    let trimmed = patch.strip_suffix(b"\n").unwrap_or(patch);
    let lines: Vec<&[u8]> = trimmed.split(|&b| b == b'\n').collect();
    if lines.is_empty() {
        return Ok(false);
    }
    let mut seen_paths: HashSet<String> = HashSet::new();
    enum PatchAction {
        Write {
            rel: String,
            target: PathBuf,
            bytes: Vec<u8>,
            mode: u32,
            set_mode: bool,
        },
        Delete {
            rel: String,
            target: PathBuf,
        },
    }
    let mut actions: Vec<PatchAction> = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        let Some(rest) = lines[i].strip_prefix(b"diff --git a/") else {
            return Ok(false);
        };
        if rest.len() < 5 || !(rest.len() - 3).is_multiple_of(2) {
            return Ok(false);
        }
        let half = (rest.len() - 3) / 2;
        if &rest[half..half + 3] != b" b/" || rest[..half] != rest[half + 3..] {
            return Ok(false);
        }
        let Ok(rel) = std::str::from_utf8(&rest[..half]) else {
            return Ok(false);
        };
        if rel.is_empty()
            || rel.contains(['\r', '\0', '\t', '"', '\\'])
            || validate_path(rel).is_err()
            || !seen_paths.insert(rel.to_owned())
        {
            return Ok(false);
        }
        i += 1;

        enum FileKind {
            Modify,
            Add(u32),
            Delete(u32),
        }
        let kind = if let Some(m) = lines.get(i).and_then(|l| l.strip_prefix(b"new file mode ")) {
            let mode = match m {
                b"100644" => 0o600,
                b"100755" => 0o700,
                _ => return Ok(false),
            };
            i += 1;
            FileKind::Add(mode)
        } else if let Some(m) = lines
            .get(i)
            .and_then(|l| l.strip_prefix(b"deleted file mode "))
        {
            let mode = match m {
                b"100644" => 0o644,
                b"100755" => 0o755,
                _ => return Ok(false),
            };
            i += 1;
            FileKind::Delete(mode)
        } else {
            FileKind::Modify
        };

        if let Some(index_line) = lines.get(i).and_then(|l| l.strip_prefix(b"index ")) {
            if index_line.ends_with(b"\r") {
                return Ok(false);
            }
            let parts: Vec<&[u8]> = index_line.split(|&b| b == b' ').collect();
            match parts.as_slice() {
                [_hashes] => {}
                [_hashes, mode] if *mode == b"100644" || *mode == b"100755" => {}
                _ => return Ok(false),
            }
            i += 1;
        }

        let target = dest.join(rel);
        match kind {
            FileKind::Add(mode) => {
                if lines.get(i).copied() != Some(b"--- /dev/null".as_slice())
                    || lines.get(i + 1).and_then(|l| l.strip_prefix(b"+++ b/"))
                        != Some(rel.as_bytes())
                {
                    return Ok(false);
                }
                i += 2;
                if fs::symlink_metadata(&target).is_ok() {
                    return Ok(false);
                }
                let mut cur = dest.to_path_buf();
                if let Some(parent) = Path::new(rel).parent() {
                    for comp in parent.components() {
                        cur.push(comp);
                        match fs::symlink_metadata(&cur) {
                            Ok(m) if m.is_dir() => {}
                            Ok(_) => return Ok(false),
                            Err(e) if e.kind() == ErrorKind::NotFound => break,
                            Err(_) => return Ok(false),
                        }
                    }
                }
                let Some((0, 0, 1, new_count)) = lines.get(i).and_then(|l| parse_hunk_header(l))
                else {
                    return Ok(false);
                };
                i += 1;
                let mut out = Vec::new();
                let mut seen_new = 0usize;
                while seen_new < new_count {
                    let Some(&raw_line) = lines.get(i) else {
                        return Ok(false);
                    };
                    if raw_line.first() != Some(&b'+') {
                        return Ok(false);
                    }
                    let content = &raw_line[1..];
                    i += 1;
                    let has_nl = if lines.get(i).copied()
                        == Some(b"\\ No newline at end of file".as_slice())
                    {
                        i += 1;
                        false
                    } else {
                        true
                    };
                    out.extend_from_slice(content);
                    if has_nl {
                        out.push(b'\n');
                    }
                    seen_new += 1;
                }
                if let Some(&next_line) = lines.get(i)
                    && !next_line.starts_with(b"diff --git ")
                {
                    return Ok(false);
                }
                actions.push(PatchAction::Write {
                    rel: rel.to_owned(),
                    target,
                    bytes: out,
                    mode,
                    set_mode: true,
                });
            }
            FileKind::Delete(mode) => {
                if lines.get(i).and_then(|l| l.strip_prefix(b"--- a/")) != Some(rel.as_bytes())
                    || lines.get(i + 1).copied() != Some(b"+++ /dev/null".as_slice())
                {
                    return Ok(false);
                }
                i += 2;
                if !parents_are_real_dirs(dest, rel) {
                    return Ok(false);
                }
                let meta = match fs::symlink_metadata(&target) {
                    Ok(m) if m.is_file() => m,
                    _ => return Ok(false),
                };
                if ((meta.permissions().mode() & 0o100) != 0) != ((mode & 0o100) != 0) {
                    return Ok(false);
                }
                let orig = fs::read(&target)?;
                let orig_lines: Vec<&[u8]> = orig.split_inclusive(|&b| b == b'\n').collect();
                let Some((1, old_count, 0, 0)) = lines.get(i).and_then(|l| parse_hunk_header(l))
                else {
                    return Ok(false);
                };
                if old_count != orig_lines.len() {
                    return Ok(false);
                }
                i += 1;
                for orig_line in &orig_lines {
                    let Some(&raw_line) = lines.get(i) else {
                        return Ok(false);
                    };
                    if raw_line.first() != Some(&b'-') {
                        return Ok(false);
                    }
                    let content = &raw_line[1..];
                    i += 1;
                    let has_nl = if lines.get(i).copied()
                        == Some(b"\\ No newline at end of file".as_slice())
                    {
                        i += 1;
                        false
                    } else {
                        true
                    };
                    if !matches_diff_line(orig_line, content, has_nl) {
                        return Ok(false);
                    }
                }
                if let Some(&next_line) = lines.get(i)
                    && !next_line.starts_with(b"diff --git ")
                {
                    return Ok(false);
                }
                actions.push(PatchAction::Delete {
                    rel: rel.to_owned(),
                    target,
                });
            }
            FileKind::Modify => {
                if lines.get(i).and_then(|l| l.strip_prefix(b"--- a/")) != Some(rel.as_bytes())
                    || lines.get(i + 1).and_then(|l| l.strip_prefix(b"+++ b/"))
                        != Some(rel.as_bytes())
                {
                    return Ok(false);
                }
                i += 2;
                if !parents_are_real_dirs(dest, rel) {
                    return Ok(false);
                }
                let meta = match fs::symlink_metadata(&target) {
                    Ok(m) if m.is_file() => m,
                    _ => return Ok(false),
                };
                let existing_mode = meta.permissions().mode() & 0o777;
                if existing_mode & 0o200 == 0 {
                    return Ok(false);
                }
                let orig = fs::read(&target)?;
                let orig_lines: Vec<&[u8]> = orig.split_inclusive(|&b| b == b'\n').collect();
                let mut out = Vec::with_capacity(orig.len() + 64);
                let mut orig_pos = 0usize;
                let mut hunk_count = 0usize;

                while i < lines.len() && !lines[i].starts_with(b"diff --git ") {
                    let Some((old_start, old_count, _new_start, new_count)) =
                        parse_hunk_header(lines[i])
                    else {
                        return Ok(false);
                    };
                    let target_idx = if old_count == 0 {
                        old_start
                    } else {
                        match old_start.checked_sub(1) {
                            Some(v) => v,
                            None => return Ok(false),
                        }
                    };
                    if target_idx < orig_pos || target_idx > orig_lines.len() {
                        return Ok(false);
                    }
                    for line in &orig_lines[orig_pos..target_idx] {
                        out.extend_from_slice(line);
                    }
                    orig_pos = target_idx;
                    i += 1;

                    let mut seen_old = 0usize;
                    let mut seen_new = 0usize;
                    while seen_old < old_count || seen_new < new_count {
                        let Some(&raw_line) = lines.get(i) else {
                            return Ok(false);
                        };
                        let Some(&tag) = raw_line.first() else {
                            return Ok(false);
                        };
                        let content = &raw_line[1..];
                        i += 1;
                        let has_nl = if lines.get(i).copied()
                            == Some(b"\\ No newline at end of file".as_slice())
                        {
                            i += 1;
                            false
                        } else {
                            true
                        };
                        match tag {
                            b' ' => {
                                if orig_pos >= orig_lines.len()
                                    || !matches_diff_line(orig_lines[orig_pos], content, has_nl)
                                {
                                    return Ok(false);
                                }
                                out.extend_from_slice(orig_lines[orig_pos]);
                                orig_pos += 1;
                                seen_old += 1;
                                seen_new += 1;
                            }
                            b'-' => {
                                if orig_pos >= orig_lines.len()
                                    || !matches_diff_line(orig_lines[orig_pos], content, has_nl)
                                {
                                    return Ok(false);
                                }
                                orig_pos += 1;
                                seen_old += 1;
                            }
                            b'+' => {
                                out.extend_from_slice(content);
                                if has_nl {
                                    out.push(b'\n');
                                }
                                seen_new += 1;
                            }
                            _ => return Ok(false),
                        }
                    }
                    if seen_old != old_count || seen_new != new_count {
                        return Ok(false);
                    }
                    if let Some(&next_line) = lines.get(i)
                        && !next_line.starts_with(b"@@ ")
                        && !next_line.starts_with(b"diff --git ")
                    {
                        return Ok(false);
                    }
                    hunk_count += 1;
                }

                if hunk_count == 0 {
                    return Ok(false);
                }
                for line in &orig_lines[orig_pos..] {
                    out.extend_from_slice(line);
                }
                actions.push(PatchAction::Write {
                    rel: rel.to_owned(),
                    target,
                    bytes: out,
                    mode: existing_mode,
                    set_mode: false,
                });
            }
        }
    }

    if actions.is_empty() {
        return Ok(false);
    }
    for action in actions {
        match action {
            PatchAction::Write {
                rel,
                target,
                bytes,
                mode,
                set_mode,
            } => {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(&target, &bytes)?;
                if set_mode {
                    fs::set_permissions(&target, fs::Permissions::from_mode(mode))?;
                }
                if let Some(tree_map) = tracked_tree.as_deref_mut() {
                    tree_map.insert(rel, format!("{mode:o}:{}", hash(&bytes)));
                }
            }
            PatchAction::Delete { rel, target } => {
                fs::remove_file(&target)?;
                if let Some(tree_map) = tracked_tree.as_deref_mut() {
                    tree_map.remove(&rel);
                }
            }
        }
    }
    Ok(true)
}

fn tree_with_inodes(root: &Path, known_inodes: &HashMap<(u64, u64), String>) -> Result<Tree> {
    fn visit(
        root: &Path,
        dir: &Path,
        known: &HashMap<(u64, u64), String>,
        out: &mut Tree,
        to_hash: &mut Vec<(String, PathBuf, fs::Metadata)>,
    ) -> Result<()> {
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            let rel = path
                .strip_prefix(root)?
                .to_str()
                .context("Non-UTF8 path in patch")?;
            validate_path(rel)?;
            let meta = fs::symlink_metadata(&path)?;
            if meta.is_dir() {
                visit(root, &path, known, out, to_hash)?;
            } else if meta.is_symlink() {
                out.insert(
                    rel.into(),
                    format!("link:{}", fs::read_link(&path)?.display()),
                );
            } else {
                ensure!(meta.is_file(), "Expected a file at {}", path.display());
                if let Some(stamp) = known.get(&(meta.dev(), meta.ino())) {
                    out.insert(rel.into(), stamp.clone());
                } else {
                    to_hash.push((rel.into(), path, meta));
                }
            }
        }
        Ok(())
    }
    let mut out = Tree::new();
    let mut to_hash = Vec::new();
    visit(root, root, known_inodes, &mut out, &mut to_hash)?;
    if to_hash.len() < 4 {
        for (rel, path, meta) in to_hash {
            let stamp = format!(
                "{:o}:{}",
                meta.permissions().mode() & 0o777,
                source::digest_with_meta(&path, &meta)?
            );
            out.insert(rel, stamp);
        }
        return Ok(out);
    }
    let workers = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .min(8)
        .min(to_hash.len());
    let chunk_size = to_hash.len().div_ceil(workers);
    let hashed = std::thread::scope(|s| -> Result<Vec<(String, String)>> {
        let mut handles = Vec::with_capacity(workers.saturating_sub(1));
        let mut chunks = to_hash.chunks(chunk_size);
        let first = chunks.next().unwrap_or(&[]);
        for chunk in chunks {
            handles.push(s.spawn(move || -> Result<Vec<(String, String)>> {
                let mut local = Vec::with_capacity(chunk.len());
                for (rel, path, meta) in chunk {
                    let stamp = format!(
                        "{:o}:{}",
                        meta.permissions().mode() & 0o777,
                        source::digest_with_meta(path, meta)?
                    );
                    local.push((rel.clone(), stamp));
                }
                Ok(local)
            }));
        }
        let mut all = Vec::with_capacity(to_hash.len());
        for (rel, path, meta) in first {
            let stamp = format!(
                "{:o}:{}",
                meta.permissions().mode() & 0o777,
                source::digest_with_meta(path, meta)?
            );
            all.push((rel.clone(), stamp));
        }
        for h in handles {
            all.extend(h.join().unwrap()?);
        }
        Ok(all)
    })?;
    out.extend(hashed);
    Ok(out)
}

fn replay_copied_work(
    paths: &Inputs,
    plan: &Plan,
    work: &Path,
    checked_before: bool,
    patch_bytes: &[u8],
    before_tree: &Tree,
) -> Result<(Tree, Result<()>)> {
    let mut work_tree = before_tree.clone();
    let applied_fast = try_apply_simple_patch_tracking(work, patch_bytes, Some(&mut work_tree))?;
    // When start_verification just proved Position::Before (every file in
    // `paths.base` is non-ignored under the checkout's index and rules) and
    // this patch neither adds files nor edits any `.gitignore`, no file in
    // `work` can newly become ignored.
    let skip_ignored = checked_before
        && !plan.branch.is_empty()
        && plan.files.iter().all(|c| {
            c.before.is_some() && Path::new(&c.path).file_name() != Some(OsStr::new(".gitignore"))
        });
    if applied_fast {
        let ignored_res = if skip_ignored {
            Ok(())
        } else {
            ignored_inputs(plan, work)
        };
        return Ok((work_tree, ignored_res));
    }
    let patch_path = paths.dir.join("design.patch");
    let result = Command::new("git")
        .current_dir(work)
        .env("GIT_CEILING_DIRECTORIES", work.parent().unwrap())
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .args(["apply", "--no-index", "--binary", "--whitespace=nowarn"])
        .arg(&patch_path)
        .logged_output("apply")?;
    ensure!(
        result.status.success(),
        "Patch does not replay: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    if skip_ignored {
        return Ok((tree(work)?, Ok(())));
    }
    // Git stores only the executable bit. Delivery additionally guards the
    // complete mode, including changes by an editor or a different umask.
    let req_id = crate::logs::request_id();
    let (work_tree_res, ignored_res) = std::thread::scope(|s| {
        let wt = s.spawn(|| tree(work));
        let ig = s.spawn(|| crate::logs::scoped(req_id, || ignored_inputs(plan, work)));
        (wt.join().unwrap(), ig.join().unwrap())
    });
    Ok((work_tree_res?, ignored_res))
}

fn capture_destination(plan: &Plan, work: &Path) -> Result<Tree> {
    let captured = source::capture(&plan.destination, work)?;
    let cur_branch = branch(&plan.destination)?;
    let work_tree = tree(work)?;
    ensure!(
        captured.head == plan.head
            && captured.index == plan.index
            && cur_branch == plan.branch
            && tree_hash(&work_tree)? == plan.after,
        "The captured destination differs from the reviewed source"
    );
    Ok(work_tree)
}

pub(crate) struct Run {
    lease: Lease,
    task: Task,
    plan: Plan,
    paths: Inputs,
    destination: bool,
    checked_before: bool,
    background: bool,
    checks: Vec<Requirement>,
    diagnostics: Vec<Vec<String>>,
    private: bool,
    claim: Option<String>,
}

pub(crate) fn start_verification(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    background: bool,
) -> Result<(Value, Run)> {
    let _guard = checkout::lock(&store.home, &task.checkout)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    let (paths, mut plan) = Inputs::load(store, &current, input)?;
    ensure!(!plan.verifying(), "Verification already running");
    ensure!(
        input.get("argv").is_none() && input.get("checks").is_none(),
        "Register project commands with verification.plan"
    );
    let ids: Vec<String> = input
        .get("checkIds")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()?
        .unwrap_or_default();
    let diagnostics = if let Some(raw) = input.get("commands") {
        ensure!(private, "Run project commands from the trusted CLI");
        ensure!(
            ids.is_empty(),
            "A registered check cannot accept a replacement command"
        );
        serde_json::from_value(raw.clone())?
    } else {
        Vec::new()
    };
    let pos_result = position(&plan)?;
    ensure!(
        matches!(
            pos_result.0,
            Position::Before | Position::Detached | Position::After
        ),
        "Checkout moved. Inspect it before verifying."
    );
    let destination = pos_result.0 == Position::After;
    let checked_before = pos_result.0 == Position::Before;
    let files = plan.files.iter().map(|file| &file.path).collect::<Vec<_>>();
    let lease = Lease::new(&task.id, plan.target(), serde_json::to_string(&files)?);
    plan.run_id = Some(lease.id.clone());
    plan.verification_scope = Some(if destination { "destination" } else { "replay" }.into());
    if !destination {
        plan.status = PatchStatus::Prepared;
        // A reversion followed by another application is a new destination.
        plan.destination_checks = Receipt::default();
    }
    let claim = input["claimId"].as_str();
    let (current, board, registry, checks) =
        store.participant(&task.id, private, claim, |task| {
            let board = plan.board(store, task)?;
            let registry = plan.registry(store, &board)?;
            let checks = if ids.is_empty() {
                Vec::new()
            } else {
                registry
                    .as_ref()
                    .context(
                        "Register project checks with verification.plan before running checks by ID",
                    )?
                    .select(&ids)?
            };
            plan.receipt_mut().begin(&checks, destination);
            paths.save(&plan)?;
            Ok((task.clone(), board, registry, checks))
        })?;
    let report = if background {
        report_with(
            store,
            &current,
            &plan,
            &paths,
            private,
            Some(pos_result),
            false,
            true,
            Some((&board, registry.as_ref())),
            None,
            None,
        )?
    } else {
        let mut gaps = current.gaps();
        let required = plan.check_gaps(&current, &board).and_then(|()| {
            registry
                .as_ref()
                .context("Register project checks with verification.plan on the checkout machine.")
        });
        let required_reg = match required {
            Ok(reg) => Some(reg),
            Err(e) => {
                gaps.push(e.to_string());
                None
            }
        };
        let checks_plan = required_reg.or(registry.as_ref());
        let rows = plan.receipt().rows(checks_plan, true);
        if required_reg.is_some() {
            for row in &rows {
                if row["status"] != CheckStatus::Passed {
                    gaps.push(format!(
                        "{}: {}",
                        row["name"].as_str().unwrap_or("Check"),
                        row["status"].as_str().unwrap_or("missing")
                    ));
                }
            }
        }
        if let Err(e) = crate::reconcile::can_deliver(store, &current) {
            gaps.push(e.to_string());
        }
        if matches!(pos_result.0, Position::Changed | Position::Mixed) {
            gaps.push(
                "Checkout changed. Inspect the destination and refresh before applying.".into(),
            );
        }
        if plan.branch.is_empty() {
            gaps.push("Adapt to a checkout to apply this standalone design.".into());
        }
        json!({
            "patchId": plan.patch_id,
            "revisionId": plan.revision_id,
            "candidateId": plan.candidate_id,
            "planId": plan.plan_id,
            "runId": plan.run_id,
            "verificationScope": plan.verification_scope,
            "checks": rows,
            "gaps": gaps,
        })
    };
    Ok((
        report,
        Run {
            lease,
            task: current,
            plan,
            paths,
            destination,
            checked_before,
            background,
            checks,
            diagnostics,
            private,
            claim: claim.map(str::to_owned),
        },
    ))
}

impl Run {
    // Update a single receipt under a fresh short lock. Re-read the journal
    // because attribution and cancellation can change during project commands.
    fn publish(
        &self,
        store: &Store,
        edit: impl FnOnce(&mut Receipt),
        finish: bool,
        validated: bool,
        precomputed_patch: Option<&[u8]>,
    ) -> Result<Option<Value>> {
        self.publish_with(
            store,
            edit,
            finish,
            validated,
            precomputed_patch,
            None,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_with(
        &self,
        store: &Store,
        edit: impl FnOnce(&mut Receipt),
        finish: bool,
        validated: bool,
        precomputed_patch: Option<&[u8]>,
        pre_guard: Option<checkout::Guard>,
        pre_pos: Option<Result<(Position, Vec<String>)>>,
        cleanup_scratch: Option<tempfile::TempDir>,
    ) -> Result<Option<Value>> {
        let _guard = match pre_guard {
            Some(guard) => guard,
            None => checkout::lock(&store.home, &self.task.checkout)?,
        };
        self.lease.current()?;
        let (paths, mut plan) =
            Inputs::load(store, &self.task, &json!({"patchId":self.plan.patch_id}))?;
        ensure!(
            plan.run_id.as_ref() == Some(&self.lease.id),
            "Verification was superseded"
        );
        let cached_pos = if finish {
            let pos_result = match pre_pos {
                Some(res) => res?,
                None => position(&plan)?,
            };
            ensure!(
                if self.destination {
                    pos_result.0 == Position::After
                } else {
                    matches!(pos_result.0, Position::Before | Position::Detached)
                },
                "Checkout changed during verification"
            );
            Some(pos_result)
        } else {
            None
        };
        let commit_and_report = || -> Result<Option<Value>> {
            let (task, board, registry) =
                store.participant(&self.task.id, self.private, self.claim.as_deref(), |task| {
                    let board = plan.board(store, task)?;
                    let registry = plan.registry(store, &board)?;
                    edit(plan.receipt_mut());
                    if finish {
                        plan.run_id = None;
                        if !self.destination {
                            plan.status = if plan.replay.passed(registry.as_ref()) {
                                PatchStatus::Verified
                            } else if plan
                                .replay
                                .rows(registry.as_ref(), false)
                                .iter()
                                .any(|c| c["status"] == CheckStatus::Failed)
                            {
                                PatchStatus::Failed
                            } else {
                                PatchStatus::Prepared
                            };
                        }
                    } else if task.implementation["runId"] == self.lease.id
                        && task.implementation["patchId"] == plan.patch_id
                        && task.implementation.status() == Some(ImplementationStatus::Verifying)
                    {
                        task.implementation["checks"] = json!(
                            plan.receipt()
                                .rows(registry.as_ref(), true)
                                .iter()
                                .filter(|row| row["id"].is_string())
                                .map(|row| json!({"id":row["id"],"status":row["status"]}))
                                .collect::<Vec<_>>()
                        );
                    }
                    self.lease.current()?;
                    paths.save(&plan)?;
                    Ok((task.clone(), board, registry))
                })?;
            if finish {
                let mut result = report_with(
                    store,
                    &task,
                    &plan,
                    &paths,
                    self.private,
                    cached_pos,
                    validated,
                    true,
                    Some((&board, registry.as_ref())),
                    precomputed_patch,
                    None,
                )?;
                result["runId"] = json!(self.lease.id);
                Ok(Some(result))
            } else {
                Ok(None)
            }
        };
        if let Some(scratch) = cleanup_scratch {
            std::thread::scope(|s| {
                s.spawn(move || drop(scratch));
                commit_and_report()
            })
        } else {
            commit_and_report()
        }
    }
}

fn check_protected<'a>(
    work: &Path,
    protected: &[(&'a str, Option<&str>)],
) -> Result<Option<&'a str>> {
    if protected.len() < 4 {
        for &(path, expected) in protected {
            if entry(&work.join(path))?.as_deref() != expected {
                return Ok(Some(path));
            }
        }
        return Ok(None);
    }
    let threads = std::thread::available_parallelism()
        .map_or(4, |n| n.get())
        .min(8)
        .min(protected.len());
    let chunk_size = protected.len().div_ceil(threads);
    std::thread::scope(|s| {
        let mut chunks = protected.chunks(chunk_size);
        let first = chunks.next().unwrap_or(&[]);
        let handles: Vec<_> = chunks
            .map(|chunk| {
                s.spawn(move || -> Result<Option<&'a str>> {
                    for &(path, expected) in chunk {
                        if entry(&work.join(path))?.as_deref() != expected {
                            return Ok(Some(path));
                        }
                    }
                    Ok(None)
                })
            })
            .collect();
        let mut first_modified = None;
        for &(path, expected) in first {
            if entry(&work.join(path))?.as_deref() != expected {
                first_modified = Some(path);
                break;
            }
        }
        for handle in handles {
            let found = handle.join().unwrap()?;
            if first_modified.is_none() && found.is_some() {
                first_modified = found;
            }
        }
        Ok(first_modified)
    })
}

pub(crate) fn finish_verification(store: &Store, run: Run) -> Result<Value> {
    run.lease.current()?;
    let mut scratch = Some(tempfile::tempdir()?);
    let work = scratch.as_ref().unwrap().path().join("verification");
    let mut cached_patch_bytes: Option<Vec<u8>> = None;
    let result: Result<Tree> = (|| {
        let patch = run.paths.dir.join("design.patch");
        let patch_bytes = fs::read(&patch)?;
        ensure!(
            hash(&patch_bytes) == run.plan.design_hash,
            "The reviewed source, base or patch changed. Review a new revision."
        );
        let req_id = crate::logs::request_id();
        if run.destination {
            let (trees_res, scope_res, work_res) = std::thread::scope(|s| {
                let run_ref = &run;
                let work_ref = &work;
                let req_sc = req_id.clone();
                let req_wk = req_id;
                let t = s.spawn(move || -> Result<(Tree, Tree)> {
                    let (before_tree, after_tree) =
                        checkout::trees_pair(&run_ref.paths.base, &run_ref.paths.result)?;
                    let (before_hash, after_hash) = std::thread::scope(|s2| {
                        let bh = s2.spawn(|| tree_hash(&before_tree));
                        let ah = tree_hash(&after_tree);
                        (bh.join().unwrap(), ah)
                    });
                    ensure!(
                        before_hash? == run_ref.plan.before && after_hash? == run_ref.plan.after,
                        "The reviewed source, base or patch changed. Review a new revision."
                    );
                    Ok((before_tree, after_tree))
                });
                let sc = s.spawn(move || -> Result<()> {
                    crate::logs::scoped(req_sc, || {
                        if run_ref.plan.candidate_id.is_some() {
                            crate::write_scope::validate(
                                &run_ref.paths.base,
                                &run_ref.paths.result,
                                &run_ref.task.implementation["scope"],
                            )?;
                        }
                        Ok(())
                    })
                });
                let wk = s.spawn(move || -> Result<Tree> {
                    crate::logs::scoped(req_wk, || capture_destination(&run_ref.plan, work_ref))
                });
                (t.join().unwrap(), sc.join().unwrap(), wk.join().unwrap())
            });
            let _ = trees_res?;
            scope_res?;
            let work_tree = work_res?;
            cached_patch_bytes = Some(patch_bytes);
            return Ok(work_tree);
        }
        // Single-pass copy + hash of immutable `base` into independent `work`
        // inodes (never hardlinked!), overlapped with write_scope validation.
        let (copy_res, scope_res) = std::thread::scope(|s| {
            let run_ref = &run;
            let req_sc = req_id.clone();
            let sc = s.spawn(move || -> Result<()> {
                crate::logs::scoped(req_sc, || {
                    if run_ref.plan.candidate_id.is_some() {
                        crate::write_scope::validate(
                            &run_ref.paths.base,
                            &run_ref.paths.result,
                            &run_ref.task.implementation["scope"],
                        )?;
                    }
                    Ok(())
                })
            });
            let cp = source::copy_tree_and_hash(&run_ref.paths.base, &work);
            (cp, sc.join().unwrap())
        });
        let (before_tree, base_inodes) = copy_res?;
        let (before_hash_res, after_res, replay_res) = std::thread::scope(|s| {
            let run_ref = &run;
            let work_ref = &work;
            let patch_ref = &patch_bytes;
            let before_ref = &before_tree;
            let inodes_ref = &base_inodes;
            let bh = s.spawn(move || tree_hash(before_ref));
            let af = s.spawn(move || -> Result<(Tree, String)> {
                let after_tree = tree_with_inodes(&run_ref.paths.result, inodes_ref)?;
                let after_hash = tree_hash(&after_tree)?;
                Ok((after_tree, after_hash))
            });
            let rp = s.spawn(move || -> Result<(Tree, Result<()>)> {
                crate::logs::scoped(req_id, || {
                    replay_copied_work(
                        &run_ref.paths,
                        &run_ref.plan,
                        work_ref,
                        run_ref.checked_before,
                        patch_ref,
                        before_ref,
                    )
                })
            });
            (bh.join().unwrap(), af.join().unwrap(), rp.join().unwrap())
        });
        let before_hash = before_hash_res?;
        let (after_tree, after_hash) = after_res?;
        ensure!(
            before_hash == run.plan.before && after_hash == run.plan.after,
            "The reviewed source, base or patch changed. Review a new revision."
        );
        scope_res?;
        let (work_tree, ignored_res) = replay_res?;
        ensure!(
            same_git_view(&work_tree, &after_tree)?,
            "Replayed patch differs from the reviewed snapshot"
        );
        ignored_res?;
        cached_patch_bytes = Some(patch_bytes);
        Ok(work_tree)
    })();
    let name = if run.destination {
        "Destination capture"
    } else {
        "Patch replay"
    };
    let (base, before) = match result {
        Ok(before_tree) => (
            check(
                name,
                CheckStatus::Passed,
                "Matches the entire reviewed source copy",
            ),
            Some(before_tree),
        ),
        Err(e) => (check(name, CheckStatus::Failed, &e.to_string()), None),
    };
    if base["status"] == CheckStatus::Failed
        || (run.checks.is_empty() && run.diagnostics.is_empty())
    {
        return run
            .publish_with(
                store,
                |receipt| receipt.replay = Some(base),
                true,
                false,
                cached_patch_bytes.as_deref(),
                None,
                None,
                scratch.take(),
            )?
            .context("Missing verification report");
    }
    let mut pending_replay = if run.background {
        run.publish(
            store,
            |receipt| receipt.replay = Some(base),
            false,
            false,
            None,
        )?;
        None
    } else {
        if run.claim.is_some() {
            store.claimed(&run.task.id, run.claim.as_deref(), None, |_| Ok(()))?;
        }
        Some(base)
    };
    let logs = run.paths.dir.join("checks");
    fs::create_dir_all(&logs)?;
    let before = before.unwrap();
    // Checks may share generated artifacts, but deleted source files must
    // stay absent from the replay just as on the reviewed candidate.
    let protected = before
        .iter()
        .map(|(path, stamp)| (path.as_str(), Some(stamp.as_str())))
        .chain(
            run.plan
                .files
                .iter()
                .filter(|file| file.after.is_none())
                .map(|file| (file.path.as_str(), None)),
        )
        .collect::<Vec<_>>();
    let checks = run
        .checks
        .iter()
        .map(|c| (Some(c), &[][..]))
        .chain(run.diagnostics.iter().map(|argv| (None, argv.as_slice())));
    let mut checks = checks.peekable();
    while let Some((requirement, argv)) = checks.next() {
        let mut item = verification::execute(&run.lease, store, &work, &logs, requirement, argv)?;
        let last = checks.peek().is_none();
        let (pre_guard, modified, validated_res, pre_pos) = if last {
            let guard = checkout::lock(&store.home, &run.task.checkout)?;
            let req_id = crate::logs::request_id();
            let (m, v, p) = std::thread::scope(|s| {
                let v = s.spawn(|| run.paths.validate(&run.plan));
                let p = s.spawn(|| crate::logs::scoped(req_id, || position(&run.plan)));
                let m = check_protected(&work, &protected);
                (m, v.join().unwrap(), p.join().unwrap())
            });
            (Some(guard), m, Some(v), Some(p))
        } else {
            (None, check_protected(&work, &protected), None, None)
        };
        let mut issue = None;
        if let Some(path) = modified? {
            issue = Some(check(
                "Source integrity",
                CheckStatus::Failed,
                &format!("Project checks modified {path}"),
            ));
            item["status"] = json!(CheckStatus::Failed);
            item["detail"] = json!("The check modified the source");
        }
        // Never save the final pass separately from the generation commit.
        // A crash between those writes would let a replay-only retry earn it.
        let finish = issue.is_some() || last;
        if finish {
            match validated_res {
                Some(res) => res?,
                None => run.paths.validate(&run.plan)?,
            }
        }
        let cleanup_scratch = finish.then(|| scratch.take()).flatten();
        let replay_row = pending_replay.take();
        let report = run.publish_with(
            store,
            |receipt| {
                if let Some(replay_row) = replay_row {
                    receipt.replay = Some(replay_row);
                }
                if let Some(test) = requirement {
                    receipt.results.insert(test.id.clone(), item);
                } else {
                    receipt.diagnostics.push(item);
                }
                if let Some(failure) = issue {
                    receipt.diagnostics.push(failure);
                }
            },
            finish,
            finish,
            finish.then_some(cached_patch_bytes.as_deref()).flatten(),
            pre_guard,
            pre_pos,
            cleanup_scratch,
        )?;
        if let Some(report) = report {
            return Ok(report);
        }
    }
    bail!("Missing verification report")
}

fn contents(stamp: &str) -> &str {
    stamp.split_once(':').map_or(stamp, |(_, data)| data)
}

#[derive(PartialEq, Eq, Debug)]
enum Position {
    Before,
    After,
    Mixed,
    Changed,
    Detached,
}

fn index_hash_fast(root: &Path) -> Option<String> {
    if std::env::var_os("GIT_DIR").is_some()
        || std::env::var_os("GIT_COMMON_DIR").is_some()
        || std::env::var_os("GIT_INDEX_FILE").is_some()
        || std::env::var_os("GIT_WORK_TREE").is_some()
    {
        return None;
    }
    let dot_git = root.join(".git");
    if !fs::symlink_metadata(&dot_git).ok()?.is_dir() || dot_git.join("reftable").exists() {
        return None;
    }
    let config = fs::read_to_string(dot_git.join("config")).ok()?;
    let lower = config.to_ascii_lowercase();
    if lower.contains("fsmonitor") || lower.contains("worktree") || lower.contains("include") {
        return None;
    }
    let index_path = dot_git.join("index");
    if !fs::symlink_metadata(&index_path).ok()?.is_file() {
        return None;
    }
    let raw = fs::read(&index_path).ok()?;
    if raw.len() < 32 || &raw[0..4] != b"DIRC" {
        return None;
    }
    let version = u32::from_be_bytes(raw[4..8].try_into().ok()?);
    if version != 2 && version != 3 {
        return None;
    }
    let num_entries = u32::from_be_bytes(raw[8..12].try_into().ok()?) as usize;
    let body_end = raw.len() - 20;
    let mut trailer = Sha1::new();
    trailer.update(&raw[..body_end]);
    if trailer.finalize() != raw[body_end..] {
        return None;
    }
    let mut pos = 12usize;
    let mut sha = Sha256::new();
    let mut oid_hex = [0u8; 40];
    let mut hdr_buf = [0u8; 64];
    for _ in 0..num_entries {
        if pos + 62 > body_end {
            return None;
        }
        let mode = u32::from_be_bytes(raw[pos + 24..pos + 28].try_into().ok()?);
        let flags = u16::from_be_bytes(raw[pos + 60..pos + 62].try_into().ok()?);
        if (flags & 0x4000) != 0 || (mode & 0o170000) == 0o040000 {
            return None;
        }
        let stage = ((flags >> 12) & 0x3) as u8;
        let name_len_hint = (flags & 0x0FFF) as usize;
        let name_start = pos + 62;
        let name_len = if name_len_hint < 0x0FFF {
            if name_start + name_len_hint >= body_end || raw[name_start + name_len_hint] != 0 {
                return None;
            }
            name_len_hint
        } else {
            raw[name_start..body_end].iter().position(|&b| b == 0)?
        };
        hex_encode_lower(&raw[pos + 40..pos + 60], &mut oid_hex);
        let mode_str = {
            use std::io::Write;
            let mut cursor = std::io::Cursor::new(&mut hdr_buf[..]);
            write!(cursor, "{mode:06o} ").ok()?;
            cursor.position() as usize
        };
        sha.update(&hdr_buf[..mode_str]);
        sha.update(oid_hex);
        sha.update([b' ', b'0' + stage, b'\t']);
        sha.update(&raw[name_start..name_start + name_len]);
        sha.update([0u8]);
        let entry_unpadded = 62 + name_len;
        let pad = 8 - (entry_unpadded % 8);
        pos = pos.checked_add(entry_unpadded)?.checked_add(pad)?;
        if pos > body_end {
            return None;
        }
    }
    while pos < body_end {
        if pos + 8 > body_end {
            return None;
        }
        let sig = &raw[pos..pos + 4];
        if sig == b"link" || sig == b"sdir" {
            return None;
        }
        let ext_len = u32::from_be_bytes(raw[pos + 4..pos + 8].try_into().ok()?) as usize;
        pos = pos.checked_add(8)?.checked_add(ext_len)?;
        if pos > body_end {
            return None;
        }
    }
    let digest = sha.finalize();
    let mut out = [0u8; 64];
    hex_encode_lower(&digest, &mut out);
    String::from_utf8(out.to_vec()).ok()
}

fn check_head(plan: &Plan) -> Result<bool> {
    let root = &plan.destination;
    let (head, cur_branch) = checkout::head_and_branch(root)?;
    if cur_branch != plan.branch || head != plan.head {
        return Ok(false);
    }
    if let Some(index) = index_hash_fast(root) {
        return Ok(index == plan.index);
    }
    Ok(hash(git(root, &["ls-files", "--stage", "-z"])?) == plan.index)
}

fn position(plan: &Plan) -> Result<(Position, Vec<String>)> {
    if plan.branch.is_empty() {
        return Ok((Position::Detached, vec![]));
    }
    if let Ok((head, cur_branch)) = checkout::head_and_branch(&plan.destination)
        && (head != plan.head || cur_branch != plan.branch)
    {
        return Ok((
            Position::Changed,
            vec!["Git branch, HEAD or staging changed".into()],
        ));
    }
    let manifest = source::inspect(&plan.destination)?;
    let cur_branch = branch(&plan.destination)?;
    if manifest.head != plan.head || manifest.index != plan.index || cur_branch != plan.branch {
        return Ok((
            Position::Changed,
            vec!["Git branch, HEAD or staging changed".into()],
        ));
    }
    let files: BTreeMap<&str, &str> = manifest
        .files()
        .iter()
        .map(|(p, stamp)| {
            Ok((
                p.to_str().context("Non-UTF-8 manifest path")?,
                stamp.as_str(),
            ))
        })
        .collect::<Result<_>>()?;
    struct Sha256Writer(Sha256);
    impl Write for Sha256Writer {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.update(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut hasher = Sha256Writer(Sha256::new());
    serde_json::to_writer(&mut hasher, &files)?;
    let current = format!("{:x}", hasher.0.finalize());
    let mut before = true;
    let mut after = true;
    let mut conflicts = Vec::new();
    let mut completed = Vec::new();
    for edit in &plan.files {
        let owned;
        let actual = match files.get(edit.path.as_str()) {
            Some(&stamp) => Some(stamp),
            None => {
                owned = entry(&plan.destination.join(&edit.path))?;
                owned.as_deref()
            }
        };
        before &= actual == edit.before.as_deref();
        after &= actual == edit.after.as_deref();
        if actual == edit.after.as_deref() {
            completed.push(edit.path.clone());
        } else if actual != edit.before.as_deref() {
            conflicts.push(edit.path.clone());
        }
    }
    if before && current == plan.before {
        return Ok((Position::Before, vec![]));
    }
    if after && current == plan.after {
        return Ok((Position::After, vec![]));
    }
    if !conflicts.is_empty() {
        return Ok((Position::Changed, conflicts));
    }
    if !before && !after {
        return Ok((Position::Mixed, completed));
    }
    Ok((
        Position::Changed,
        vec!["Working files changed outside the reviewed patch".into()],
    ))
}

fn inspect_position(plan: &Plan) -> (Position, Vec<String>) {
    position(plan).unwrap_or_else(|e| (Position::Changed, vec![e.to_string()]))
}

// Show what remains of the interrupted operation. Comparing only the paths
// in this patch keeps unrelated working files out of the recovery view.
fn recovery_diff(plan: &Plan, paths: &Inputs) -> Result<String> {
    let scratch = tempfile::tempdir()?;
    let current = scratch.path().join("current");
    let expected = scratch.path().join("expected");
    let undo = matches!(plan.status, PatchStatus::Undoing | PatchStatus::Undone);
    let target = if undo { &paths.base } else { &paths.result };
    fs::create_dir(&current)?;
    fs::create_dir(&expected)?;
    for edit in &plan.files {
        validate_path(&edit.path)?;
        for (root, dest) in [(&plan.destination, &current), (target, &expected)] {
            let path = root.join(&edit.path);
            match fs::symlink_metadata(&path) {
                Ok(meta) => {
                    ensure!(
                        meta.is_file() && path.canonicalize()? == path,
                        "Inspect changed path {}",
                        edit.path
                    );
                    materialize(
                        &dest.join(&edit.path),
                        &fs::read(path)?,
                        meta.permissions().mode() & 0o100 != 0,
                    )?;
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
    }
    if tree(&current)? == tree(&expected)? {
        return Ok(String::new());
    }
    let patch = scratch.path().join("recovery.patch");
    source::diff(&current, &expected, &patch)?;
    Ok(fs::read_to_string(patch)?)
}

fn observed_status(plan: &Plan, pos: &Position) -> PatchStatus {
    match (&plan.status, pos) {
        (PatchStatus::Applying | PatchStatus::Applied, Position::After) => PatchStatus::Applied,
        (PatchStatus::Undoing | PatchStatus::Undone, Position::Before) => PatchStatus::Undone,
        (PatchStatus::Applying, Position::Before) => PatchStatus::Verified,
        (PatchStatus::Undoing, Position::After) => PatchStatus::Applied,
        (PatchStatus::Applied, Position::Before) => PatchStatus::Reverted,
        (_, Position::Mixed) => PatchStatus::Recovery,
        (_, Position::Changed) | (PatchStatus::Undone, Position::After) => PatchStatus::Drifted,
        // An external agent may have applied the patch using its own tools.
        // Verify its destination, but never claim authority to undo its work.
        (_, Position::After) => PatchStatus::Present,
        (PatchStatus::Verified, _) => PatchStatus::Verified,
        (PatchStatus::Failed, _) => PatchStatus::Failed,
        _ => PatchStatus::Prepared,
    }
}

fn guard_directory(root: &Path, relative: &Path) -> Result<()> {
    let mut dir = root.to_path_buf();
    for part in relative.components() {
        dir.push(part);
        match fs::symlink_metadata(&dir) {
            Ok(meta) => ensure!(meta.is_dir(), "A parent changed: {}", dir.display()),
            Err(e) if e.kind() == ErrorKind::NotFound => fs::create_dir(&dir)?,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

fn install_one(plan: &Plan, edit: &Change, inputs: &Path, undo: bool) -> Result<()> {
    let (from, to) = if undo {
        (&edit.after, &edit.before)
    } else {
        (&edit.before, &edit.after)
    };
    validate_path(&edit.path)?;
    let rel = Path::new(&edit.path);
    let at = plan.destination.join(rel);
    let parent = at.parent().context("Missing checkout parent")?;
    guard_directory(&plan.destination, rel.parent().unwrap())?;
    let temp = if let Some(expected) = to {
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        std::io::copy(&mut File::open(inputs.join(rel))?, file.as_file_mut())?;
        let (mode, _) = expected.split_once(':').context("Bad file stamp")?;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(u32::from_str_radix(mode, 8)?))?;
        file.as_file().sync_all()?;
        ensure!(
            entry(file.path())?.as_ref() == Some(expected),
            "Stored contents changed for {}",
            edit.path
        );
        Some(file)
    } else {
        None
    };
    ensure!(
        check_head(plan)? && parent.canonicalize()? == parent && entry(&at)? == *from,
        "Checkout changed before writing {}. Inspect recovery.",
        edit.path
    );
    match temp {
        Some(file) if from.is_none() => {
            file.persist_noclobber(&at)?;
        }
        Some(file) => {
            file.persist(&at)?;
        }
        None => fs::remove_file(&at)?,
    }
    File::open(parent)?.sync_all()?;
    ensure!(entry(&at)? == *to, "Check the resulting file {}", edit.path);
    Ok(())
}

fn store_before(paths: &Inputs, plan: &Plan) -> Result<()> {
    let backups = paths.dir.join("before");
    for edit in &plan.files {
        if edit.before.is_some() {
            let target = backups.join(&edit.path);
            fs::create_dir_all(target.parent().unwrap())?;
            atomic(&target, &fs::read(paths.base.join(&edit.path))?)?;
            ensure!(
                Some(source::digest(&target)?.as_str()) == edit.before.as_deref().map(contents),
                "Missing original contents for {}",
                edit.path
            );
        }
    }
    Ok(())
}

fn write(
    store: &Store,
    task: &Task,
    paths: &Inputs,
    plan: &mut Plan,
    undo: bool,
) -> Result<(Position, Vec<String>)> {
    ensure!(
        !task.standalone,
        "Adapt this design in a checkout before applying it"
    );
    ensure!(
        task.checkout == plan.destination && plan.destination.canonicalize()? == plan.destination,
        "Checkout changed"
    );
    let (pos, drift) = position(plan)?;
    let status = observed_status(plan, &pos);
    let expected = if undo {
        PatchStatus::Undone
    } else {
        PatchStatus::Applied
    };
    if status == expected {
        plan.status = status;
        paths.save(plan)?;
        return Ok((pos, drift));
    }
    if undo {
        ensure!(
            status == PatchStatus::Applied,
            "Only a verified application from this task can be undone. Inspect changes."
        );
    } else {
        crate::reconcile::can_deliver(store, task)?;
        ensure!(
            plan.run_id.is_none() && status == PatchStatus::Verified && pos == Position::Before,
            "Verify the patch against the current destination first. Inspect changes."
        );
        let required = plan.requirements(store, task)?;
        ensure!(
            plan.replay.passed(Some(&required)),
            "Run and pass the project checks on this patch"
        );
        paths.validate(plan)?;
        store_before(paths, plan)?;
    }
    let (source, start, end) = if undo {
        (paths.dir.join("before"), Position::After, Position::Before)
    } else {
        (paths.result.clone(), Position::Before, Position::After)
    };
    ensure!(
        position(plan)?.0 == start,
        "Checkout changed during preflight"
    );
    // Record the decision against the saved task. The caller's checkout lock
    // covers the writes, so other requests need not wait for them. After an
    // interruption the journal and the files show how far they came.
    store.update(&task.id, |current| {
        ensure!(current.checkout == plan.destination, "Destination changed");
        if !undo {
            let required = plan.requirements(store, current)?;
            ensure!(
                plan.replay.passed(Some(&required)),
                "Run and pass the project checks on this patch"
            );
        }
        if let Some(run) = plan.run_id.take() {
            runs::cancel(&run);
        }
        plan.destination_checks = Receipt::default();
        plan.operation_id = Some(id());
        plan.status = if undo {
            PatchStatus::Undoing
        } else {
            PatchStatus::Applying
        };
        paths.save(plan)
    })?;
    for edit in &plan.files {
        install_one(plan, edit, &source, undo)?;
    }
    let final_pos = position(plan)?;
    ensure!(
        final_pos.0 == end,
        "The checkout needs inspection after writing. Do not retry blindly."
    );
    plan.status = expected;
    paths.save(plan)?;
    Ok(final_pos)
}

fn report(store: &Store, task: &Task, plan: &Plan, paths: &Inputs, private: bool) -> Result<Value> {
    report_with(
        store, task, plan, paths, private, None, false, true, None, None, None,
    )
}

#[allow(clippy::too_many_arguments)]
fn report_with(
    store: &Store,
    task: &Task,
    plan: &Plan,
    paths: &Inputs,
    private: bool,
    cached_position: Option<(Position, Vec<String>)>,
    already_validated: bool,
    include_feature: bool,
    precomputed: Option<(&Task, Option<&Registry>)>,
    precomputed_patch: Option<&[u8]>,
    precomputed_feature: Option<Result<FeatureCacheValue>>,
) -> Result<Value> {
    let ((pos, drift), feature_result) = if let Some(feat) = precomputed_feature {
        (
            cached_position.unwrap_or_else(|| inspect_position(plan)),
            feat,
        )
    } else if include_feature {
        if let Some(pos_val) = cached_position {
            (pos_val, feature(plan, paths))
        } else if let Some(cached_feat) = feature_cached(plan, paths) {
            (inspect_position(plan), Ok(cached_feat))
        } else {
            let req_id = crate::logs::request_id();
            std::thread::scope(|s| {
                let feat = s.spawn(|| crate::logs::scoped(req_id, || feature(plan, paths)));
                let pos_val = inspect_position(plan);
                (pos_val, feat.join().unwrap())
            })
        }
    } else {
        (
            cached_position.unwrap_or_else(|| inspect_position(plan)),
            Ok((String::new(), Vec::new(), String::new())),
        )
    };
    let mut status = observed_status(plan, &pos);
    let mut gaps = task.gaps();
    let owned_board_and_reg = match precomputed {
        Some(_) => None,
        None => Some(plan.board(store, task).map(|board| {
            let reg = plan.registry(store, &board);
            (board, reg)
        })),
    };
    #[allow(clippy::too_many_arguments)]
    fn resolve_required<'a>(
        plan: &Plan,
        paths: &Inputs,
        task: &Task,
        board: &Task,
        reg_opt: Option<&'a Registry>,
        reg_err: Option<&anyhow::Error>,
        already_validated: bool,
        gaps: &mut Vec<String>,
    ) -> Option<&'a Registry> {
        if let Err(e) = plan.check_gaps(task, board) {
            gaps.push(e.to_string());
            return None;
        }
        if let Some(e) = reg_err {
            gaps.push(e.to_string());
            return None;
        }
        let Some(reg) = reg_opt else {
            gaps.push(
                "Register project checks with verification.plan on the checkout machine.".into(),
            );
            return None;
        };
        if !already_validated
            && plan.run_id.is_none()
            && plan.receipt().passed(Some(reg))
            && let Err(e) = paths.validate(plan)
        {
            gaps.push(e.to_string());
            return None;
        }
        Some(reg)
    }
    let (registry, visible_reg) = match precomputed {
        Some((board, reg)) => (
            resolve_required(
                plan,
                paths,
                task,
                board,
                reg,
                None,
                already_validated,
                &mut gaps,
            ),
            reg,
        ),
        None => match owned_board_and_reg.as_ref().unwrap() {
            Ok((board, reg_res)) => {
                let (reg_opt, reg_err) = match reg_res {
                    Ok(opt) => (opt.as_ref(), None),
                    Err(e) => (None, Some(e)),
                };
                (
                    resolve_required(
                        plan,
                        paths,
                        task,
                        board,
                        reg_opt,
                        reg_err,
                        already_validated,
                        &mut gaps,
                    ),
                    reg_opt,
                )
            }
            Err(e) => {
                gaps.push(e.to_string());
                (None, None)
            }
        },
    };
    let active = plan.verifying();
    let replay_passed = plan.run_id.is_none() && plan.replay.passed(registry);
    let destination_verified =
        pos == Position::After && plan.run_id.is_none() && plan.destination_checks.passed(registry);
    if status == PatchStatus::Verified && !replay_passed {
        status = PatchStatus::Prepared;
    }
    let checks_plan = registry.or(visible_reg);
    let mut checks = plan.receipt().rows(checks_plan, active);
    if plan.receipt().replay.is_none() && !plan.checks.is_empty() {
        checks.extend(plan.checks.clone());
    }
    if active {
        if matches!(
            status,
            PatchStatus::Prepared | PatchStatus::Verified | PatchStatus::Failed
        ) {
            status = PatchStatus::Verifying;
        }
    } else if plan.run_id.is_some() {
        if pos == Position::Before {
            status = PatchStatus::Interrupted;
        }
        gaps.push("Verification was interrupted. Rerun the selected checks.".into());
    } else if !replay_passed
        && status == PatchStatus::Prepared
        && plan
            .replay
            .replay
            .as_ref()
            .is_some_and(|r| r["status"] == CheckStatus::Passed)
    {
        status = PatchStatus::Replayed;
    }
    if registry.is_some() {
        for row in &checks {
            if row["status"] != CheckStatus::Passed {
                gaps.push(format!(
                    "{}: {}",
                    row["name"].as_str().unwrap_or("Check"),
                    row["status"].as_str().unwrap_or("missing")
                ));
            }
        }
    }
    if let Err(e) = crate::reconcile::can_deliver(store, task) {
        gaps.push(e.to_string());
    }
    if matches!(pos, Position::Changed | Position::Mixed) {
        gaps.push("Checkout changed. Inspect the destination and refresh before applying.".into());
    }
    if plan.branch.is_empty() {
        gaps.push("Adapt to a checkout to apply this standalone design.".into());
    }
    let can_apply = gaps.is_empty()
        && replay_passed
        && status == PatchStatus::Verified
        && pos == Position::Before
        && !active;
    let patch = paths.dir.join("design.patch");
    let owned_patch_bytes;
    let patch_bytes: &[u8] = if let Some(bytes) = precomputed_patch {
        bytes
    } else {
        owned_patch_bytes = fs::read(&patch)?;
        ensure!(
            hash(&owned_patch_bytes) == plan.design_hash,
            "Stored patch changed"
        );
        &owned_patch_bytes
    };
    let (feature, disputed, unfinished) = feature_result.unwrap_or_else(|err| {
        (
            String::new(),
            vec![format!("Full feature unavailable: {err}")],
            String::new(),
        )
    });
    let changes: Vec<_> = plan
        .files
        .iter()
        .map(|c| {
            json!({"path":c.path,"kind":c.kind,
        "before":c.before.as_deref().map(contents),"after":c.after.as_deref().map(contents)})
        })
        .collect();
    if !private {
        for item in &mut checks {
            if item["id"].is_null() && item["command"].is_array() {
                item["name"] = json!("Diagnostic");
            }
            if item["command"].is_array() && item["status"] == CheckStatus::Failed {
                item["detail"] = json!("Check failed. Inspect its log on the checkout machine.");
            }
            item.as_object_mut().unwrap().remove("cwd");
            item.as_object_mut().unwrap().remove("command");
            item.as_object_mut().unwrap().remove("log");
            if let Some(tests) = item.get_mut("tests").and_then(Value::as_object_mut) {
                tests.remove("names");
            }
        }
    }
    let mut v = json!({
        "patchId":plan.patch_id,"revisionId":plan.revision_id,"status":status,"files":changes,
        "candidateId":plan.candidate_id,"planId":plan.plan_id,
        "runId":plan.run_id.as_ref().filter(|_|active),
        "checkIds":checks_plan.map(|r|r.checks.iter().map(|c|&c.id).collect::<Vec<_>>()).unwrap_or_default(),
        "head":plan.head,"branch":plan.branch,"operationId":plan.operation_id,
        "designDiff":String::from_utf8_lossy(patch_bytes),
        "featureDiff":feature,"disputed":disputed,"attributionDiff":unfinished,
        "verificationScope":plan.verification_scope,"destinationVerified":destination_verified,
        "checks":checks,"gaps":gaps,"drift":drift,"canApply":can_apply,
        "canUndo":status==PatchStatus::Applied,"destination":plan.destination,
    });
    if let Some(replacement) = task.reconciliation["supersededBy"].as_str() {
        v["supersededBy"] = json!(replacement);
        v["ownerId"] = task.reconciliation["ownerId"].clone();
    }
    if matches!(pos, Position::Changed | Position::Mixed) {
        match recovery_diff(plan, paths) {
            Ok(diff) => v["recoveryDiff"] = json!(diff),
            Err(error) => v["recoveryError"] = json!(error.to_string()),
        }
    }
    if private {
        v["patchPath"] = json!(patch);
        v["checkLogs"] = json!(paths.dir.join("checks"));
    }
    Ok(v)
}

pub fn status(store: &Store, task: &Task, patch_id: &str) -> Result<Value> {
    let _guard = checkout::lock(&store.home, &task.checkout)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    let task = &current;
    let (paths, plan) = Inputs::load(store, task, &json!({"patchId":patch_id}))?;
    report(store, task, &plan, &paths, true)
}

// A verdict can be the last outstanding requirement. Re-read the same
// delivery journal as Apply without running project code or issuing a write.
pub fn refresh_readiness(store: &Store, task: &Task) -> Result<()> {
    let info = &task.implementation;
    if candidate::active(task)
        && info.status() != Some(ImplementationStatus::Verifying)
        && let Some(id) = info["patchId"].as_str()
    {
        let report = status(store, task, id)?;
        implementation::record(store, task, implementation::Progress::Reviewed, &report)?;
    }
    Ok(())
}

// A Git revert advances HEAD and can leave unrelated work in place. Check
// only the delivered paths for an exact reversal. Never infer authority to
// undo or reapply from this display-only check.
pub(crate) fn implementation_missing(store: &Store, task: &Task, patch_id: &str) -> Result<bool> {
    let (_, plan) = Inputs::load(store, task, &json!({"patchId":patch_id}))?;
    if plan.destination != task.checkout || !task.checkout.is_dir() || plan.files.is_empty() {
        return Ok(false);
    }
    for edit in &plan.files {
        validate_path(&edit.path)?;
        let current = entry(&task.checkout.join(&edit.path))?;
        if current == edit.after
            || current.as_deref().map(contents) != edit.before.as_deref().map(contents)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    title: String,
    rationale: String,
    #[serde(default)]
    patterns: Vec<String>,
    #[serde(default)]
    constraints: Vec<String>,
    #[serde(default)]
    rejected: Vec<String>,
    #[serde(default)]
    links: Vec<String>,
    path: Option<String>,
}

// Only explicitly proposed public text goes in the record. Never derive it
// from a private prompt, review note, session label or local preview path.
fn decision_note(snapshot: &Path, note: Decision) -> Result<Value> {
    ensure!(
        !note.title.trim().is_empty() && !note.rationale.trim().is_empty(),
        "Include a decision title and rationale"
    );
    let files = tree(snapshot)?;
    let mut prefix = String::new();
    if let Some(path) = &note.path {
        validate_path(path)?;
        ensure!(
            path.split('/').all(|part| !matches!(part, "" | "."))
                && matches!(
                    Path::new(path).extension().and_then(|s| s.to_str()),
                    Some("md" | "markdown" | "mdx")
                ),
            "Choose a project Markdown path"
        );
        for dir in Path::new(path)
            .ancestors()
            .skip(1)
            .filter(|p| !p.as_os_str().is_empty())
        {
            ensure!(
                !files.contains_key(dir.to_str().unwrap()),
                "Invalid decision directory"
            );
            prefix.push_str("../");
        }
        ensure!(
            !files
                .keys()
                .any(|f| f != path && Path::new(f).starts_with(path)),
            "Decision path is a directory"
        );
    }
    if prefix.is_empty() {
        prefix.push_str("./");
    }
    let mut links = vec![];
    for path in note.links {
        validate_path(&path)?;
        ensure!(
            files.get(&path).is_some_and(|s| !s.starts_with("link:"))
                && !path.contains(['\n', '\r', '[', ']', '<', '>', '#', '?', '\\']),
            "Link to a file in the reviewed source: {path}"
        );
        links.push(format!("[{path}](<{prefix}{path}>)"));
    }
    let mut text = format!("## {}\n\n{}\n", note.title.trim(), note.rationale.trim());
    for (heading, values) in [
        ("Reusable patterns", note.patterns),
        ("Constraints", note.constraints),
        ("Rejected approaches", note.rejected),
        ("Related files", links),
    ] {
        if values.is_empty() {
            continue;
        }
        text.push_str(&format!("\n### {heading}\n\n"));
        for value in values {
            ensure!(!value.trim().is_empty(), "Empty decision item");
            text.push_str(&format!("- {}\n", value.trim()));
        }
    }
    let Some(path) = note.path else {
        return Ok(json!({"text":text}));
    };
    let tmp = tempfile::tempdir()?;
    let before = tmp.path().join("before");
    let after = tmp.path().join("after");
    let patch = tmp.path().join("decision.patch");
    fs::create_dir(&before)?;
    let mut body = String::new();
    let mut executable = false;
    if let Some(stamp) = files.get(&path) {
        ensure!(
            !stamp.starts_with("link:"),
            "Choose a regular Markdown file"
        );
        body = fs::read_to_string(snapshot.join(&path))?;
        ensure!(!body.contains('\0'), "Expected a Markdown document");
        executable = u32::from_str_radix(stamp.split_once(':').unwrap().0, 8)? & 0o111 != 0;
        materialize(&before.join(&path), body.as_bytes(), executable)?;
        if !body.is_empty() {
            if !body.ends_with('\n') {
                body.push('\n');
            }
            body.push('\n');
        }
    }
    body.push_str(&text);
    materialize(&after.join(&path), body.as_bytes(), executable)?;
    source::diff(&before, &after, &patch)?;
    Ok(json!({"text":text,"path":path,"diff":fs::read_to_string(patch)?}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewTarget {
    repository: String,
    base: String,
    head: String,
    reviewer: String,
    // Protected case ID -> reviewed state ID. A routine review can use
    // the primary story without manufacturing a new direction or state.
    #[serde(default)]
    cases: BTreeMap<String, String>,
}

fn review_record(
    store: &Store,
    original: &Task,
    task: &Task,
    r: &Revision,
    input: &Value,
    snapshot: &Path,
) -> Result<Value> {
    let target: ReviewTarget = serde_json::from_value(input["ci"].clone())?;
    let current = r.id == task.revisions[0].id;
    ensure!(!task.standalone, "CI needs a Git checkout");
    crate::policy::check_delivery(store, task, &r.id)?;
    ensure!(
        task.automation["inspections"][&r.id]["passed"] != false,
        "Inspection is outstanding"
    );
    let mut checks = json!({"component":"passed","screen":"passed"});
    if !current {
        crate::reconcile::can_deliver(store, original)?;
        let (paths, plan) = Inputs::load(store, original, input)?;
        paths.validate(&plan)?;
        let registry = plan.requirements(store, original)?;
        ensure!(
            plan.run_id.is_none()
                && plan.target() == r.id
                && Some(&plan.attempt) == r.attempt.as_ref()
                && plan.replay.passed(Some(&registry))
                && plan.receipt().passed(Some(&registry)),
            "Run and pass the project checks on this patch"
        );
        checks["project"] = json!("passed");
    } else {
        let manifest: Value = serde_json::from_slice(&fs::read(store.manifest(task))?)?;
        ensure!(
            manifest["files"] == json!(tree(snapshot)?),
            "The reviewed source changed"
        );
    }
    let image = |oid: Option<&String>, view: &str, case: Option<&str>| -> Result<()> {
        let obs = r
            .observations
            .iter()
            .find(|o| {
                Some(&o.id) == oid
                    && o.kind == "render"
                    && o.revision_id == r.id
                    && Some(&o.attempt) == r.attempt.as_ref()
                    && o.context.get("view").and_then(Value::as_str) == Some(view)
                    && o.context.get("caseId").and_then(Value::as_str) == case
            })
            .with_context(|| format!("Review the current {view} render"))?;
        store.image(task, obs)?;
        Ok(())
    };
    image(r.review.as_ref(), "component", None)?;
    image(r.screen_review.as_ref(), "screen", None)?;
    let fixture = if r.simulated || r.explorer.as_deref() == Some("temporary") {
        let site = store
            .home
            .join("jobs")
            .join(r.attempt.as_ref().unwrap())
            .join("site");
        Some(tree_hash(&tree(&site)?)?)
    } else {
        None
    };
    let mut cases = target.cases;
    if cases.is_empty() {
        cases.insert(task.story.clone(), task.story.clone());
        if !current {
            cases.extend(
                task.cases
                    .iter()
                    .filter(|c| c.status == CaseStatus::Ready)
                    .map(|c| (c.id.clone(), c.id.clone())),
            );
        }
    }
    let mut results = json!({});
    let mut reviewed_cases = BTreeSet::new();
    for (id, name) in cases {
        ensure!(
            reviewed_cases.insert(name.clone()),
            "One review cannot satisfy multiple protected cases"
        );
        let mut passed = checks.clone();
        let mut app = name == task.story;
        if let Some(case) = task.cases.iter().find(|c| !current && c.id == name) {
            ensure!(
                case.revision_id.as_ref() == Some(&r.id) && case.status == CaseStatus::Ready,
                "Case {name} has no passing review on this revision"
            );
            let view = case.view.as_deref().unwrap_or("component");
            image(case.observation_id.as_ref(), view, Some(&name))?;
            passed["case"] = json!("passed");
            app |= view == "screen";
        } else {
            ensure!(app, "Unknown reviewed case {name}");
        }
        let context = if r.simulated {
            "simulated"
        } else if app {
            "app"
        } else {
            "component"
        };
        results[&id] = json!({"context":context,"status":EvidenceStatus::Passed,"checks":passed,"fixtureDigest":fixture});
    }
    crate::ci::from_review(
        &json!({
            "mode":"record","checkout":task.checkout,"repository":target.repository,
            "base":target.base,"head":target.head,"reviewer":target.reviewer,"results":results
        }),
        snapshot,
    )
}

fn delivery_record(store: &Store, task: &Task, input: &Value) -> Result<Value> {
    let rid = arg(input, "revisionId")?;
    let original = task;
    let projected;
    let mut board = task;
    let r = if rid == task.revisions[0].id {
        ensure!(
            input["candidateId"].is_null() && input["patchId"].is_null(),
            "Current cannot provide evidence for a patch"
        );
        let r = &task.revisions[0];
        ensure!(
            task.baseline
                && r.status == RevisionStatus::Ready
                && !r.superseded
                && r.review.is_some(),
            "Review Current first"
        );
        r
    } else {
        let mut seen_images = HashSet::new();
        reviewed_with_seen(store, task, rid, &mut seen_images)?;
        let candidate = if input["patchId"].is_string() {
            Inputs::load(store, task, input)?.1.candidate_id
        } else {
            input["candidateId"].as_str().map(str::to_owned)
        };
        if !input["ci"].is_null() {
            let gaps = task.gaps();
            ensure!(gaps.is_empty(), "Outstanding reviews: {}", gaps.join(", "));
            ensure!(
                candidate.is_some() || !implementation::requires_candidate(task),
                "Choose a reviewed implementation candidate"
            );
        }
        projected = implementation::target(store, task, candidate.as_deref())?;
        board = &projected;
        reviewed_with_seen(
            store,
            board,
            candidate.as_deref().unwrap_or(rid),
            &mut seen_images,
        )?
    };
    let attempt = r.attempt.as_ref().context("No reviewed build")?;
    let snapshot = store.root(task).join(attempt).join("snapshot");
    let mut out = json!({});
    if !input["decision"].is_null() {
        out["decision"] = decision_note(
            &snapshot,
            serde_json::from_value(input["decision"].clone())?,
        )?;
    }
    if !input["ci"].is_null() {
        out["ci"] = review_record(store, original, board, r, input, &snapshot)?;
    }
    ensure!(out != json!({}), "Request a decision, CI record or both");
    Ok(out)
}

// Hold the checkout and re-read the task, which may have moved while waiting.
fn current(store: &Store, task: &Task) -> Result<(checkout::Guard, Task)> {
    let guard = checkout::lock(&store.home, &task.checkout)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    Ok((guard, current))
}

/// Record the decision and review evidence for a delivery.
pub fn record_delivery(store: &Store, task: &Task, input: &Value) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    delivery_record(store, &task, input)
}

/// Register the project checks that a patch must pass.
pub fn plan_checks(store: &Store, task: &Task, input: &Value) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    store.claimed(&task.id, input["claimId"].as_str(), None, |task| {
        let design = arg(input, "revisionId")?;
        let mut seen_images = HashSet::new();
        let mut to_check = Vec::new();
        collect_review_images(task, design, &mut seen_images, &mut to_check)?;
        let candidate = input["candidateId"].as_str();
        ensure!(
            candidate.is_some() || !implementation::requires_candidate(task),
            "Register checks for the reviewed implementation candidate"
        );
        let board = implementation::target(store, task, candidate)?;
        let target = candidate.unwrap_or(design);
        collect_review_images(&board, target, &mut seen_images, &mut to_check)?;
        verify_review_images(store, &to_check)?;
        Registry::register(store, &board, design, target, input)
    })
}

pub fn prepare_patch(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    let (paths, plan, board, registry, already_validated, patch_bytes, needs_save) =
        prepare(store, &task, input)?;
    let (save_res, pos_val, feat_res) = if needs_save {
        let req_id = crate::logs::request_id();
        std::thread::scope(|s| {
            let save_h = s.spawn(|| paths.save(&plan));
            let feat_h = s.spawn(|| crate::logs::scoped(req_id, || feature(&plan, &paths)));
            let pos = inspect_position(&plan);
            (
                save_h.join().unwrap(),
                Some(pos),
                Some(feat_h.join().unwrap()),
            )
        })
    } else {
        (Ok(()), None, None)
    };
    save_res?;
    let policy_ok = (plan.candidate_id.is_none()
        || crate::policy::check_delivery(store, &task, &plan.revision_id).is_ok())
        && crate::policy::check_delivery(store, &board, plan.target()).is_ok();
    let precomputed = policy_ok.then_some((&board, registry.as_ref()));
    report_with(
        store,
        &task,
        &plan,
        &paths,
        private,
        pos_val,
        already_validated,
        true,
        precomputed,
        patch_bytes.as_deref(),
        feat_res,
    )
}

pub fn inspect_patch(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
    if private
        && input["revisionId"].is_null()
        && input.get("candidateId").is_none()
        && input.get("planId").is_none()
    {
        return status(store, task, arg(input, "patchId")?);
    }
    let (_guard, task) = current(store, task)?;
    let (paths, plan) = Inputs::load(store, &task, input)?;
    report(store, &store.get(&task.id)?, &plan, &paths, private)
}

/// Stop the verification that the caller names.
pub fn cancel_patch(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    let (paths, plan) = Inputs::load(store, &task, input)?;
    let run = arg(input, "runId")?;
    ensure!(
        plan.run_id.as_deref() == Some(run),
        "Verification is no longer current"
    );
    store.participant(&task.id, private, input["claimId"].as_str(), |_| {
        runs::cancel(run);
        Ok(())
    })?;
    report(store, &store.get(&task.id)?, &plan, &paths, private)
}

/// How the reviewer confirmed a write: in Studio, or at the terminal prompt
/// of `design apply` and `design undo`.
#[derive(Clone, Copy, PartialEq)]
pub enum Confirmed {
    Studio,
    Terminal,
}

pub fn apply_patch(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    by: Confirmed,
) -> Result<Value> {
    change_checkout(store, task, input, private, by, false)
}

pub fn undo_patch(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    by: Confirmed,
) -> Result<Value> {
    change_checkout(store, task, input, private, by, true)
}

fn change_checkout(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    by: Confirmed,
    undo: bool,
) -> Result<Value> {
    ensure!(
        private == (by == Confirmed::Terminal) && input["confirm"] == true,
        "Apply and undo require explicit reviewer confirmation for the selected patch"
    );
    let (_guard, task) = current(store, task)?;
    let (paths, mut plan) = Inputs::load(store, &task, input)?;
    let final_pos = write(store, &task, &paths, &mut plan, undo)?;
    report_with(
        store,
        &store.get(&task.id)?,
        &plan,
        &paths,
        private,
        Some(final_pos),
        false,
        true,
        None,
        None,
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Observation;

    fn fixture() -> Result<(tempfile::TempDir, Store, Task, Value)> {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let checkout = root.join("checkout");
        fs::create_dir(&checkout)?;
        git(&checkout, &["init", "--quiet"])?;
        let picker = checkout.join("picker.js");
        let retired = checkout.join("retired.md");
        fs::write(
            &picker,
            "module.exports = 'title=Model layout=list debug=false'\n",
        )?;
        fs::write(&retired, "retired\n")?;
        git(&checkout, &["add", "."])?;
        git(
            &checkout,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=t@example.org",
                "commit",
                "-qm",
                "original",
                "--no-gpg-sign",
            ],
        )?;
        fs::write(
            &picker,
            "module.exports = 'title=Model layout=list debug=true'\n",
        )?;
        git(&checkout, &["add", "picker.js"])?;
        let unfinished = "module.exports = 'title=Next message layout=list debug=true'\n";
        fs::write(&picker, unfinished)?;
        fs::write(checkout.join("private.txt"), "unrelated\n")?;
        let store = Store::open(root.join("home"), 0)?;
        let mut task =
            crate::project::open(&store, &json!({"trusted":true,"checkout":checkout}), None)?;
        let baseline = store.snapshot(&task, &task.revisions[0]);
        let mut revision = Revision::draft("1b".into(), Some(task.revisions[0].id.clone()));
        let rid = revision.id.clone();
        let attempt = id();
        revision.attempt = Some(attempt.clone());
        let build = store.root(&task).join(&attempt);
        fs::create_dir(&build)?;
        let result = store.snapshot(&task, &revision);
        source::copy_tree(&baseline, &result)?;
        let selected = "module.exports = 'title=Next message layout=grid debug=true'\n";
        fs::write(result.join("picker.js"), selected)?;
        fs::write(
            result.join("picker.test.js"),
            r#"const test = require('node:test');
            const assert = require('node:assert/strict');
            test('grid layout', () => assert.match(require('./picker.js'), /layout=grid/));
            test('planner inputs', () => assert.deepEqual(JSON.parse(process.env.DESIGN_CHANGED_FILES),
              ['picker.js', 'picker.test.js', 'retired.md']));"#,
        )?;
        fs::remove_file(result.join("retired.md"))?;
        source::diff(&baseline, &result, &build.join("changes.patch"))?;
        let png = b"\x89PNG\r\n\x1a\n0123456789abcdef0123456789abcdef";
        let digest = store.put_image(&task, png)?;
        for is_screen in [false, true] {
            let oid = id();
            let obs = Observation {
                id: oid.clone(),
                revision_id: rid.clone(),
                attempt: attempt.clone(),
                hash: Some(digest.clone()),
                kind: "render".into(),
                ..Default::default()
            };
            revision.observations.push(obs);
            if is_screen {
                revision.screen_review = Some(oid);
            } else {
                revision.review = Some(oid);
            }
        }
        revision.status = RevisionStatus::Ready;
        let mut candidate = revision.clone();
        let cid = id();
        candidate.id = cid.clone();
        candidate.label = "Implementation".into();
        let candidate_attempt = id();
        candidate.attempt = Some(candidate_attempt.clone());
        for obs in &mut candidate.observations {
            obs.attempt = candidate_attempt.clone();
            obs.revision_id = cid.clone();
            obs.id = id();
        }
        candidate.review = Some(candidate.observations[0].id.clone());
        candidate.screen_review = Some(candidate.observations[1].id.clone());
        source::copy_tree(&build, &store.root(&task).join(&candidate_attempt))?;
        task.revisions.push(revision);
        task.revisions.push(candidate);
        task.locked_id = Some(rid.clone());
        candidate::test_adopt(&mut task, &cid);
        store.update(&task.id, |t| {
            *t = task.clone();
            Ok(())
        })?;
        let registration = json!({"revisionId":rid,"candidateId":cid,"checks":[
            {"id":"picker","purpose":"Grid layout","argv":["node","--test","picker.test.js"],"expectedTest":"picker.test.js"},
            {"id":"old","purpose":"Retire old file","argv":["node","-e","require('node:assert')(!require('node:fs').existsSync('retired.md'))"],
            "evidence":"assertion","review":"Checks the old file was removed"}
        ]});
        Ok((sandbox, store, task, registration))
    }

    fn verify(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
        let (_, run) = start_verification(store, task, input, private, false)?;
        finish_verification(store, run)
    }

    fn register(store: &Store, task: &Task, input: &Value) -> Result<Value> {
        let registered = plan_checks(store, task, input)?;
        let mut request = json!({"revisionId":input["revisionId"],"candidateId":input["candidateId"],"planId":registered["planId"]});
        let patch = prepare_patch(store, task, &request, true)?;
        request["patchId"] = patch["patchId"].clone();
        request["confirm"] = json!(true);
        Ok(request)
    }

    #[test]
    fn replay_diagnostics_and_substitution_cannot_grant_readiness() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        let inspection = prepare_patch(&store, &task, &json!({"revisionId":task.locked_id}), true)?;
        let legacy = json!({"patchId":inspection["patchId"],"confirm":true});
        let (paths, mut journal) = Inputs::load(&store, &task, &legacy)?;
        journal.status = PatchStatus::Applying;
        journal
            .checks
            .push(json!({"command":["node","--version"],"status":"passed"}));
        paths.save(&journal)?;
        assert_eq!(
            inspect_patch(&store, &task, &legacy, true)?["canApply"],
            false
        );
        assert!(apply_patch(&store, &task, &legacy, true, Confirmed::Terminal).is_err());
        registration["checks"][1]["argv"][2] = json!(
            "require('node:assert').ok(require('node:fs').existsSync('retired.md'),'missing assertion')"
        );
        let mut input = register(&store, &task, &registration)?;
        let replay = verify(&store, &task, &input, false)?;
        assert_eq!(replay["status"], "replayed");
        assert_eq!(replay["checks"][1]["status"], "missing");
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert!(apply_patch(&store, &task, &input, true, Confirmed::Terminal).is_err());
        input["checkIds"] = json!(["old"]);
        let failed = verify(&store, &task, &input, false)?;
        assert_eq!(failed["checks"][2]["status"], "failed");
        assert!(!failed.to_string().contains("missing assertion"));
        input["commands"] = json!([["node", "--version"]]);
        assert!(verify(&store, &task, &input, true).is_err());
        input.as_object_mut().unwrap().remove("checkIds");
        let rerun = verify(&store, &task, &input, true)?;
        assert_eq!(rerun["status"], "failed");
        assert_eq!(rerun["checks"][2]["status"], "failed");
        assert_eq!(rerun["checks"][3]["status"], "passed");
        registration["checks"][1]["argv"] = json!(["node", "--version"]);
        assert!(plan_checks(&store, &task, &registration).is_err());
        registration["checks"].as_array_mut().unwrap().pop();
        assert!(plan_checks(&store, &task, &registration).is_err());
        Ok(())
    }

    #[test]
    fn project_checks_cannot_restore_a_deleted_source_file() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        registration["checks"][1]["argv"][2] = json!(
            "const fs=require('node:fs');require('node:assert')(!fs.existsSync('retired.md'));fs.writeFileSync('retired.md','restored')"
        );
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        let report = verify(&store, &task, &input, true)?;
        assert_eq!(report["canApply"], false);
        assert_eq!(report["checks"][2]["status"], "failed");
        assert!(arg(&report["checks"][3], "detail")?.contains("retired.md"));
        input["checkIds"] = json!(["picker"]);
        let rerun = verify(&store, &task, &input, true)?;
        assert_eq!(rerun["canApply"], false);
        assert_eq!(rerun["checks"][2]["status"], "failed");
        Ok(())
    }

    #[test]
    fn interruptions_and_replacements_retire_the_correct_results() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        let checked = verify(&store, &task, &input, false)?;
        assert_eq!(checked["canApply"], true, "{checked}");
        input["checkIds"] = json!(["old"]);
        let (running, run) = start_verification(&store, &task, &input, false, true)?;
        assert_eq!(running["status"], "verifying");
        assert_eq!(running["checks"][2]["status"], "pending");
        assert_eq!(
            inspect_patch(&store, &task, &input, false)?["canApply"],
            false
        );
        drop(run);
        let home = store.home.clone();
        drop(store);
        let store = Store::open(home, 0)?;
        let report = inspect_patch(&store, &task, &input, false)?;
        assert_eq!(report["checks"][1]["status"], "passed");
        assert_eq!(report["checks"][2]["status"], "interrupted");
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert_eq!(verify(&store, &task, &input, false)?["canApply"], true);
        let (running, run) = start_verification(&store, &task, &input, false, true)?;
        let mut cancel = input.clone();
        cancel["runId"] = running["runId"].clone();
        cancel_patch(&store, &task, &cancel, false)?;
        assert!(finish_verification(&store, run).is_err());
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert_eq!(verify(&store, &task, &input, false)?["canApply"], true);
        registration["checks"][0]["purpose"] = json!("Recheck layout");
        let changed = register(&store, &task, &registration)?;
        assert_ne!(changed["patchId"], input["patchId"]);
        assert_eq!(
            inspect_patch(&store, &task, &input, false)?["canApply"],
            false
        );
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert_eq!(
            inspect_patch(&store, &task, &changed, false)?["checks"][0]["status"],
            "missing"
        );
        Ok(())
    }

    #[test]
    fn a_disconnected_host_cannot_start_cancel_or_publish_verification() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        let task = store.update(&task.id, |t| {
            t.host = "t3".into();
            Ok(t.clone())
        })?;
        let host = json!({"host":"t3","sessionId":task.session_id,"marker":task.marker});
        let session = store.connect(&task.id, &host)?;
        assert!(plan_checks(&store, &task, &registration).is_err());
        registration["claimId"] = session["claimId"].clone();
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        assert!(start_verification(&store, &task, &input, true, true).is_err());
        input["claimId"] = session["claimId"].clone();
        let (response, run) = start_verification(&store, &task, &input, true, true)?;
        store.disconnect(&task.id, &session)?;
        input["runId"] = response["runId"].clone();
        assert!(cancel_patch(&store, &task, &input, true).is_err());
        let error = finish_verification(&store, run).unwrap_err();
        assert!(error.to_string().contains("host claim"), "{error}");
        assert!(start_verification(&store, &task, &input, true, true).is_err());
        input.as_object_mut().unwrap().remove("claimId");
        let stopped = inspect_patch(&store, &task, &input, false)?;
        assert_eq!(stopped["status"], "interrupted");
        assert_eq!(stopped["canApply"], false);
        let reviewer = verify(&store, &task, &input, false)?;
        assert_eq!(reviewer["canApply"], true, "{reviewer}");
        assert_eq!(reviewer["checks"][1]["tests"]["passed"], 2);
        assert!(reviewer["checks"][1]["tests"]["names"].is_null());
        let local = inspect_patch(&store, &task, &input, true)?;
        assert_eq!(
            local["checks"][1]["tests"]["names"],
            json!(["grid layout", "planner inputs"])
        );
        Ok(())
    }

    #[test]
    fn repairs_and_new_requests_cannot_drop_a_failed_check_in_the_same_scope() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        registration["checks"][1]["argv"][2] =
            json!("require('node:assert').ok(require('node:fs').existsSync('retired.md'))");
        let mut original = register(&store, &task, &registration)?;
        original["checkIds"] = json!(["old"]);
        let failed = verify(&store, &task, &original, true)?;
        assert_eq!(failed["checks"][2]["status"], "failed");
        let replacement = id();
        let repaired = store.update(&task.id, |t| {
            let mut r = t.revision(arg(&registration, "candidateId")?)?.clone();
            t.edit(&r.id)?.superseded = true;
            r.id = replacement.clone();
            for obs in &mut r.observations {
                obs.revision_id = replacement.clone();
            }
            t.revisions.push(r);
            t.implementation["candidateId"] = json!(replacement);
            Ok(t.clone())
        })?;
        registration["candidateId"] = json!(replacement);
        let mut reduced = registration.clone();
        reduced["checks"].as_array_mut().unwrap().pop();
        let err = plan_checks(&store, &repaired, &reduced).unwrap_err();
        assert!(
            err.to_string().contains("Retain required check old"),
            "{err}"
        );
        let repaired = store.update(&task.id, |t| {
            t.implementation_history.push(t.implementation.clone());
            t.implementation["requestId"] = json!(id());
            Ok(t.clone())
        })?;
        let err = plan_checks(&store, &repaired, &reduced).unwrap_err();
        assert!(
            err.to_string().contains("Retain required check old"),
            "{err}"
        );
        let next = register(&store, &repaired, &registration)?;
        assert_ne!(original["planId"], next["planId"]);
        assert_ne!(original["patchId"], next["patchId"]);
        Ok(())
    }

    #[test]
    fn other_requests_continue_while_a_patch_is_written() -> Result<()> {
        let (sandbox, store, task, registration) = fixture()?;
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        verify(&store, &task, &input, true)?;
        // Git asks this program for changed files before each check of a write.
        // Hold the first one after the journal says that writing has started.
        let (waiting, resume) = (sandbox.path().join("waiting"), sandbox.path().join("go"));
        let monitor = task.checkout.join(".git/monitor");
        let journal = store.root(&task).join("deliveries");
        fs::write(
            &monitor,
            format!(
                r#"#!/bin/sh
if grep -q '"status":"\(applying\|undoing\)"' '{}'/*/operation.json; then
    touch '{}'
    while ! test -f '{}'; do sleep 0.02; done
fi
printf 'token\0/\0'
"#,
                journal.display(),
                waiting.display(),
                resume.display()
            ),
        )?;
        fs::set_permissions(&monitor, fs::Permissions::from_mode(0o700))?;
        git(
            &task.checkout,
            &["config", "core.fsmonitor", ".git/monitor"],
        )?;
        for (undo, status) in [(false, "applied"), (true, "undone")] {
            let (answer, reply) = std::sync::mpsc::channel();
            let result = std::thread::scope(|s| -> Result<Value> {
                let writer = s.spawn(|| {
                    change_checkout(&store, &task, &input, false, Confirmed::Studio, undo)
                });
                while !waiting.exists() && !writer.is_finished() {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                s.spawn(|| answer.send(store.get(&task.id).is_ok()));
                let answered = reply.recv_timeout(std::time::Duration::from_secs(5));
                fs::write(&resume, "")?;
                let result = writer.join().unwrap()?;
                assert_eq!(answered, Ok(true), "{status} blocked another request");
                Ok(result)
            })?;
            assert_eq!(result["status"], status);
            fs::remove_file(&waiting)?;
            fs::remove_file(&resume)?;
        }
        Ok(())
    }

    #[test]
    fn dirty_feature_replay_apply_recover_and_undo() -> Result<()> {
        let (sandbox, store, task, registration) = fixture()?;
        let root = sandbox.path().canonicalize()?;
        let checkout = &task.checkout;
        let picker = checkout.join("picker.js");
        let retired = checkout.join("retired.md");
        let index = fs::read(checkout.join(".git/index"))?;
        let selected = "module.exports = 'title=Next message layout=grid debug=true'\n";
        let unfinished = "module.exports = 'title=Next message layout=list debug=true'\n";
        let mut input = register(&store, &task, &registration)?;
        let initial = inspect_patch(&store, &task, &input, true)?;
        assert_eq!(initial["disputed"], json!(["picker.js", "private.txt"]));
        input["taskEdits"] =
            json!({"picker.js":[{"before":"title=Model","after":"title=Next message"}]});
        input["exclude"] = json!(["private.txt"]);
        input["checkIds"] = json!(["picker", "old"]);
        let review = prepare_patch(&store, &task, &input, true)?;
        assert_eq!(review["disputed"], json!([]));
        assert!(
            arg(&review, "designDiff")?
                .contains("+module.exports = 'title=Next message layout=grid debug=true")
        );
        assert!(
            arg(&review, "featureDiff")?
                .contains("+module.exports = 'title=Next message layout=grid debug=false")
        );
        assert!(!arg(&review, "featureDiff")?.contains("private.txt"));
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        let verified = verify(&store, &task, &input, true)?;
        assert_eq!(verified["status"], "verified", "{verified}");
        assert_eq!(verified["canApply"], true);
        assert!(apply_patch(&store, &task, &input, true, Confirmed::Studio).is_err());
        fs::write(&picker, "external\n")?;
        assert_eq!(
            inspect_patch(&store, &task, &input, false)?["status"],
            "drifted"
        );
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        fs::write(&picker, unfinished)?;
        let (paths, mut plan) = Inputs::load(&store, &task, &input)?;
        store_before(&paths, &plan)?;
        plan.status = PatchStatus::Applying;
        paths.save(&plan)?;
        install_one(&plan, &plan.files[0], &paths.result, false)?;
        let recovery = inspect_patch(&store, &task, &input, false)?;
        assert_eq!(recovery["status"], "recovery");
        let remaining = arg(&recovery, "recoveryDiff")?;
        assert!(remaining.contains("picker.test.js") && remaining.contains("retired.md"));
        assert!(
            !remaining.contains("diff --git a/picker.js") && !remaining.contains("private.txt")
        );
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        for file in &plan.files[1..] {
            install_one(&plan, file, &paths.result, false)?;
        }
        drop(store);
        let store = Store::open(root.join("home"), 0)?;
        assert_eq!(
            apply_patch(&store, &task, &input, false, Confirmed::Studio)?["status"],
            "applied"
        );
        assert_eq!(fs::read_to_string(&picker)?, selected);
        assert!(!retired.exists());
        assert_eq!(fs::read(checkout.join(".git/index"))?, index);
        let mut diagnostic = input.clone();
        diagnostic.as_object_mut().unwrap().remove("checkIds");
        diagnostic["commands"] = json!([["node", "-e", "process.exit(1)"]]);
        let failed = verify(&store, &task, &diagnostic, true)?;
        assert_eq!(failed["destinationVerified"], false);
        assert_eq!(failed["canUndo"], true);
        drop(store);
        let store = Store::open(root.join("home"), 0)?;
        assert_eq!(inspect_patch(&store, &task, &input, true)?["canUndo"], true);
        let undone = undo_patch(&store, &task, &input, false, Confirmed::Studio)?;
        assert_eq!(undone["status"], "undone", "{undone}");
        assert_eq!(fs::read_to_string(&picker)?, unfinished);
        assert!(retired.exists());
        assert!(!checkout.join("picker.test.js").exists());
        assert_eq!(fs::read(checkout.join(".git/index"))?, index);
        assert_eq!(
            fs::read_to_string(checkout.join("private.txt"))?,
            "unrelated\n"
        );
        Ok(())
    }

    #[test]
    fn fast_index_hash_matches_git_and_respects_fsmonitor() -> Result<()> {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let repo = root.join("repo");
        fs::create_dir_all(repo.join("sub"))?;
        git(&repo, &["init", "--quiet"])?;
        fs::write(repo.join("a.txt"), "hello\n")?;
        fs::write(repo.join("sub/run.sh"), "#!/bin/sh\necho hi\n")?;
        fs::set_permissions(repo.join("sub/run.sh"), fs::Permissions::from_mode(0o755))?;
        std::os::unix::fs::symlink("a.txt", repo.join("link.txt"))?;
        git(&repo, &["add", "."])?;
        git(
            &repo,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=t@example.org",
                "commit",
                "-qm",
                "init",
                "--no-gpg-sign",
            ],
        )?;
        let expected = hash(git(&repo, &["ls-files", "--stage", "-z"])?);
        assert_eq!(index_hash_fast(&repo).as_deref(), Some(expected.as_str()));

        // Merge conflict (stages 1, 2, 3) still matches exact git stage output.
        git(&repo, &["branch", "other"])?;
        fs::write(repo.join("a.txt"), "ours\n")?;
        git(&repo, &["add", "a.txt"])?;
        git(
            &repo,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=t@example.org",
                "commit",
                "-qm",
                "ours",
                "--no-gpg-sign",
            ],
        )?;
        git(&repo, &["checkout", "--quiet", "other"])?;
        fs::write(repo.join("a.txt"), "theirs\n")?;
        git(&repo, &["add", "a.txt"])?;
        git(
            &repo,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=t@example.org",
                "commit",
                "-qm",
                "theirs",
                "--no-gpg-sign",
            ],
        )?;
        let _ = Command::new("git")
            .args(["--no-optional-locks", "-C"])
            .arg(&repo)
            .args(["merge", "-"])
            .output()?;
        let conflict_expected = hash(git(&repo, &["ls-files", "--stage", "-z"])?);
        assert_eq!(
            index_hash_fast(&repo).as_deref(),
            Some(conflict_expected.as_str())
        );

        // Configuring core.fsmonitor forces fallback to git so fsmonitor hooks still fire.
        git(&repo, &["config", "core.fsmonitor", ".git/monitor"])?;
        assert_eq!(index_hash_fast(&repo), None);
        Ok(())
    }

    #[test]
    fn fast_simple_patch_applies_modify_add_delete_and_falls_back_on_binary() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().join("base");
        let cand = tmp.path().join("cand");
        let dest = tmp.path().join("dest");
        fs::create_dir_all(base.join("src"))?;
        fs::create_dir_all(cand.join("src"))?;
        fs::write(base.join("src/a.js"), "one\ntwo\nthree\n")?;
        fs::write(cand.join("src/a.js"), "one\nTWO\nthree\n")?;
        fs::write(base.join("gone.txt"), "bye\n")?;
        fs::write(cand.join("sub_new.js"), "export const x = 1\n")?;
        let patch_path = tmp.path().join("changes.patch");
        source::diff(&base, &cand, &patch_path)?;
        let patch = fs::read(&patch_path)?;

        source::copy_tree(&base, &dest)?;
        assert!(try_apply_simple_patch(&dest, &patch)?);
        assert_eq!(
            fs::read_to_string(dest.join("src/a.js"))?,
            "one\nTWO\nthree\n"
        );
        assert!(!dest.join("gone.txt").exists());
        assert_eq!(
            fs::read_to_string(dest.join("sub_new.js"))?,
            "export const x = 1\n"
        );

        // Binary patch falls back cleanly without modifying dest.
        let bin_cand = tmp.path().join("bin_cand");
        source::copy_tree(&base, &bin_cand)?;
        fs::write(bin_cand.join("src/a.js"), "one\nTWO\nthree\n")?;
        fs::write(bin_cand.join("img.bin"), [0u8, 1, 2, 255])?;
        let bin_patch_path = tmp.path().join("bin.patch");
        source::diff(&base, &bin_cand, &bin_patch_path)?;
        let bin_dest = tmp.path().join("bin_dest");
        source::copy_tree(&base, &bin_dest)?;
        assert!(!try_apply_simple_patch(
            &bin_dest,
            &fs::read(&bin_patch_path)?
        )?);
        assert_eq!(
            fs::read_to_string(bin_dest.join("src/a.js"))?,
            "one\ntwo\nthree\n"
        );
        Ok(())
    }

    #[test]
    fn loose_ls_tree_matches_git_across_nested_trees_modes_symlinks_and_gc_fallback() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let repo = root.join("repo");
        fs::create_dir_all(repo.join("a/b/c"))?;
        git(&repo, &["init", "--quiet"])?;
        fs::write(repo.join("README.md"), "# Hello\n")?;
        fs::write(repo.join("a/run.sh"), "#!/bin/sh\necho ok\n")?;
        fs::set_permissions(repo.join("a/run.sh"), fs::Permissions::from_mode(0o755))?;
        // Enough files to exercise dynamic Huffman trees in git's zlib stream.
        for i in 0..80 {
            fs::write(
                repo.join(format!("a/b/c/file_{i:03}.txt")),
                format!("content {i}\n"),
            )?;
        }
        std::os::unix::fs::symlink("../run.sh", repo.join("a/b/link.sh"))?;
        git(&repo, &["add", "."])?;
        git(
            &repo,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=t@example.org",
                "commit",
                "-qm",
                "init",
                "--no-gpg-sign",
            ],
        )?;
        let (head, _) = checkout::head_and_branch(&repo)?;
        let git_dir = checkout::git_dir(&repo)?;
        let (loose_files, loose_subs) =
            try_ls_tree_loose(&git_dir, &head).expect("loose reader should succeed");
        assert!(loose_subs.is_empty());

        let git_out = git(&repo, &["ls-tree", "-r", "-z", &head])?;
        let mut expected = HashMap::new();
        for row in git_out.split(|&b| b == 0).filter(|r| !r.is_empty()) {
            let tab = row.iter().position(|&b| b == b'\t').unwrap();
            let path = std::str::from_utf8(&row[tab + 1..]).unwrap().to_owned();
            let mut parts = row[..tab].split(|&b| b == b' ');
            let mode = u32::from_str_radix(std::str::from_utf8(parts.next().unwrap()).unwrap(), 8)?;
            let _kind = parts.next().unwrap();
            let oid = hex_to_oid20(parts.next().unwrap()).unwrap();
            expected.insert(path, (mode, oid));
        }
        assert_eq!(loose_files, expected);

        // Corrupt Adler-32 trailer must be rejected cleanly.
        let obj_path = git_dir.join("objects").join(&head[..2]).join(&head[2..]);
        let mut bad = fs::read(&obj_path)?;
        *bad.last_mut().unwrap() ^= 0xff;
        assert!(inflate_zlib(&bad).is_none());

        // Stored (uncompressed) zlib block test.
        let payload = b"hello stored deflate block";
        let mut stored = vec![0x78u8, 0x01, 0x01];
        let len = payload.len() as u16;
        stored.extend_from_slice(&len.to_le_bytes());
        stored.extend_from_slice(&(!len).to_le_bytes());
        stored.extend_from_slice(payload);
        stored.extend_from_slice(&adler32(payload).to_be_bytes());
        assert_eq!(inflate_zlib(&stored).as_deref(), Some(payload.as_slice()));

        // After `git gc`, objects are packed; loose reader returns None so caller falls back.
        git(&repo, &["gc", "--quiet", "--prune=now"])?;
        assert!(try_ls_tree_loose(&git_dir, &head).is_none());
        Ok(())
    }
}
