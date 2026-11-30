//! shotdrop-raw: unpack a RAW with RAWmakase's decoders and hand it to LibRaw as a plain DNG.
//!
//!   shotdrop-raw info <file>            JSON: camera, variant, levels, WB, matrix source
//!   shotdrop-raw dng  <file> <out.dng>  uncompressed CFA DNG (active area only), for `dcraw_emu`
//!
//! Exit codes: 0 ok, 2 usage, 3 unsupported/corrupt file, 4 I/O.
use std::io::Write;
use std::process::ExitCode;

use rawmakase_cancel::Cancel;
use rawmakase_raw::{MatrixSource, RawInfo, Sensor, SensorData};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let res = match args.as_slice() {
        [cmd, file] if cmd == "info" => read(file).and_then(|(b, i)| info(&b, &i)),
        [cmd, file, out] if cmd == "dng" => read(file).and_then(|(b, i)| dng(&b, &i, out)),
        _ => {
            eprintln!("usage: shotdrop-raw info <file> | dng <file> <out.dng>");
            return ExitCode::from(2);
        }
    };
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, msg)) => {
            eprintln!("shotdrop-raw: {msg}");
            ExitCode::from(code)
        }
    }
}

type Res<T> = Result<T, (u8, String)>;

fn read(file: &str) -> Res<(Vec<u8>, RawInfo)> {
    let bytes = std::fs::read(file).map_err(|e| (4, format!("{file}: {e}")))?;
    let info = rawmakase_raw::open(&bytes).map_err(|e| (3, format!("{file}: {e}")))?;
    Ok((bytes, info))
}

fn json_str(s: &str) -> String {
    let mut o = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn matrix_name(m: MatrixSource) -> &'static str {
    match m {
        MatrixSource::Absent => "absent",
        MatrixSource::AdobeDng => "adobe-dng",
        MatrixSource::CompatObserved => "compat-observed",
        MatrixSource::File => "file",
        MatrixSource::FileTungstenOnly => "file-tungsten-only",
        MatrixSource::MakerNote => "maker-note",
        MatrixSource::Neutral => "neutral",
    }
}

fn info(_bytes: &[u8], i: &RawInfo) -> Res<()> {
    let m = &i.cam_xyz;
    println!(
        "{{\"make\":{},\"model\":{},\"variant\":{},\"width\":{},\"height\":{},\"flip\":{},\"iso\":{},\"camMul\":{:?},\"matrixSource\":\"{}\",\"camXyz\":{:?},\"cfa\":{:?}}}",
        json_str(&i.make),
        json_str(&i.model),
        json_str(&format!("{:?}", i.variant)),
        i.width,
        i.height,
        i.flip,
        i.iso,
        i.cam_mul,
        matrix_name(i.matrix_source),
        m,
        i.cfa.as_ref().map(|c| c.colors.clone()).unwrap_or_default(),
    );
    Ok(())
}

/// LibRaw's flip -> TIFF Orientation.
fn orientation(flip: i32) -> u16 {
    match flip {
        3 => 3,
        5 => 8,
        6 => 6,
        _ => 1,
    }
}

fn dng(bytes: &[u8], i: &RawInfo, out: &str) -> Res<()> {
    let cfa = i.cfa.as_ref().ok_or((3, "not a Bayer mosaic".to_string()))?;
    if cfa.rows != 2 || cfa.cols != 2 {
        return Err((3, format!("unsupported CFA {}x{}", cfa.rows, cfa.cols)));
    }
    if i.matrix_source == MatrixSource::Absent || i.cam_xyz.iter().flatten().all(|v| *v == 0.) {
        return Err((3, format!("no colour matrix known for {} {}", i.make, i.model)));
    }
    let s: Sensor = rawmakase_raw::decode(i, bytes, Cancel::NEVER).map_err(|e| (3, e.to_string()))?;
    if s.channels != 1 {
        return Err((3, format!("{} channels, expected a mosaic", s.channels)));
    }
    let SensorData::U16(data) = &s.data else { return Err((3, "floating-point sensor data".into())) };
    let [left, top, w, h] = s.area;
    let (sw, sh) = (s.width as usize, s.height as usize);
    let (l, t, w, h) = (left as usize, top as usize, w as usize, h as usize);
    if l + w > sw || t + h > sh || data.len() < sw * sh {
        return Err((3, "sensor area out of bounds".into()));
    }
    // Cfa is indexed in visible coordinates already (see rawmakase_raw::Cfa), so the crop keeps its phase.
    let pat: Vec<u8> = (0..2).flat_map(|r| (0..2).map(move |c| (r, c))).map(|(r, c)| cfa.color(r, c)).collect();
    let dng_pat: Vec<u8> = pat.iter().map(|&c| if c == 3 { 1 } else { c }).collect();
    // Black per CFA position: channel black plus the repeating pattern (when it tiles 2x2).
    let (pr, pc, pv) = &s.black_pattern;
    let black: Vec<u32> = (0..4)
        .map(|k| {
            let (r, c) = (k / 2, k % 2);
            let ch = pat[k] as usize;
            let extra = if *pr > 0 && *pc > 0 && pv.len() == (*pr * *pc) as usize {
                pv[((t + r) % *pr as usize) * *pc as usize + (l + c) % *pc as usize]
            } else {
                0
            };
            s.black[ch.min(3)] + extra
        })
        .collect();

    // As-shot neutral = 1 / multipliers, green-normalised.
    let mul = i.cam_mul;
    let g = if mul[1] > 0. { mul[1] } else { 1. };
    let neutral: [f64; 3] = if mul[0] > 0. && mul[2] > 0. {
        [(g / mul[0]) as f64, 1., (g / mul[2]) as f64]
    } else {
        [1., 1., 1.]
    };

    let mut pixels = Vec::with_capacity(w * h * 2);
    for row in t..t + h {
        for v in &data[row * sw + l..row * sw + l + w] {
            pixels.extend_from_slice(&v.to_le_bytes());
        }
    }

    let make = if i.make.is_empty() { "Unknown".to_string() } else { i.make.clone() };
    let model = if i.model.is_empty() { "Unknown".to_string() } else { i.model.clone() };
    let unique = format!("{make} {model}");
    let mut ifd = Ifd::default();
    ifd.long(254, &[0]);
    ifd.long(256, &[w as u32]);
    ifd.long(257, &[h as u32]);
    ifd.short(258, &[16]);
    ifd.short(259, &[1]);
    ifd.short(262, &[32803]);
    ifd.ascii(271, &make);
    ifd.ascii(272, &model);
    ifd.strip_offset(273);
    ifd.short(274, &[orientation(i.flip)]);
    ifd.short(277, &[1]);
    ifd.long(278, &[h as u32]);
    ifd.long(279, &[(w * h * 2) as u32]);
    ifd.short(284, &[1]);
    ifd.short(33421, &[2, 2]);
    ifd.bytes(33422, &dng_pat);
    ifd.bytes(50706, &[1, 4, 0, 0]);
    ifd.bytes(50707, &[1, 1, 0, 0]);
    ifd.ascii(50708, &unique);
    ifd.bytes(50710, &[0, 1, 2]);
    ifd.short(50711, &[1]);
    ifd.short(50713, &[2, 2]);
    ifd.long(50714, &black);
    ifd.long(50717, &[s.white]);
    let cm: Vec<f64> = i.cam_xyz.iter().flatten().map(|v| *v as f64).collect();
    ifd.srational(50721, &cm);
    ifd.rational(50728, &neutral);
    ifd.short(50778, &[21]); // D65
    let buf = ifd.write(&pixels);
    let mut f = std::fs::File::create(out).map_err(|e| (4, format!("{out}: {e}")))?;
    f.write_all(&buf).map_err(|e| (4, format!("{out}: {e}")))?;
    Ok(())
}

/// A minimal little-endian single-IFD TIFF writer.
#[derive(Default)]
struct Ifd {
    entries: Vec<(u16, u16, u32, Vec<u8>)>, // tag, type, count, value bytes
    strip_tag: Option<u16>,
}

impl Ifd {
    fn push(&mut self, tag: u16, ty: u16, count: usize, v: Vec<u8>) {
        self.entries.push((tag, ty, count as u32, v));
    }
    fn bytes(&mut self, tag: u16, v: &[u8]) {
        self.push(tag, 1, v.len(), v.to_vec());
    }
    fn ascii(&mut self, tag: u16, s: &str) {
        let mut v = s.as_bytes().to_vec();
        v.push(0);
        let n = v.len();
        self.push(tag, 2, n, v);
    }
    fn short(&mut self, tag: u16, v: &[u16]) {
        self.push(tag, 3, v.len(), v.iter().flat_map(|x| x.to_le_bytes()).collect());
    }
    fn long(&mut self, tag: u16, v: &[u32]) {
        self.push(tag, 4, v.len(), v.iter().flat_map(|x| x.to_le_bytes()).collect());
    }
    fn rational(&mut self, tag: u16, v: &[f64]) {
        let d = 1_000_000u32;
        let b = v.iter().flat_map(|x| [((x * d as f64).round().max(0.) as u32).to_le_bytes(), d.to_le_bytes()].concat()).collect();
        self.push(tag, 5, v.len(), b);
    }
    fn srational(&mut self, tag: u16, v: &[f64]) {
        let d = 10_000i32;
        let b = v.iter().flat_map(|x| [((x * d as f64).round() as i32).to_le_bytes(), d.to_le_bytes()].concat()).collect();
        self.push(tag, 10, v.len(), b);
    }
    fn strip_offset(&mut self, tag: u16) {
        self.strip_tag = Some(tag);
        self.push(tag, 4, 1, vec![0; 4]);
    }
    fn write(mut self, pixels: &[u8]) -> Vec<u8> {
        self.entries.sort_by_key(|e| e.0);
        let n = self.entries.len();
        let ifd_size = 2 + n * 12 + 4;
        let mut extra_off = 8 + ifd_size;
        let extra_len: usize = self.entries.iter().filter(|e| e.3.len() > 4).map(|e| (e.3.len() + 1) & !1).sum();
        let strip_at = (extra_off + extra_len + 15) & !15;
        let mut out = Vec::with_capacity(strip_at + pixels.len());
        out.extend_from_slice(b"II*\0");
        out.extend_from_slice(&8u32.to_le_bytes());
        out.extend_from_slice(&(n as u16).to_le_bytes());
        let mut extra = Vec::new();
        for (tag, ty, count, mut v) in self.entries {
            if Some(tag) == self.strip_tag {
                v = (strip_at as u32).to_le_bytes().to_vec();
            }
            out.extend_from_slice(&tag.to_le_bytes());
            out.extend_from_slice(&ty.to_le_bytes());
            out.extend_from_slice(&count.to_le_bytes());
            if v.len() <= 4 {
                let mut x = v.clone();
                x.resize(4, 0);
                out.extend_from_slice(&x);
            } else {
                out.extend_from_slice(&(extra_off as u32).to_le_bytes());
                let padded = (v.len() + 1) & !1;
                extra.extend_from_slice(&v);
                extra.resize(extra.len() + padded - v.len(), 0);
                extra_off += padded;
            }
        }
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&extra);
        out.resize(strip_at, 0);
        out.extend_from_slice(pixels);
        out
    }
}
