//! BIL-02: the redacted picture of one supervised capture, made where the capture is made.
//!
//! The phone approves a click by the SHA-256 of this picture (`pngSha256`, platform contract
//! `approval-frame.v1`), and the click is refused unless the preview kept here has that same hash.
//! So the redaction, the encoding and the hash are native, and so is the way to the phone: the webview
//! never has the picture.
//!
//! Redaction: one flat colour per block of at least `MIN_CELL` points (not pixels: a Retina screen has
//! two per point), at most `MAX_COLUMNS` wide, averaged and cut to 16 levels. The layout stays visible;
//! text up to twice a block high (48 points) is not readable. Larger lettering can be guessed. The raw
//! picture is decoded row by row and not kept here (`computer::Preview` keeps it for the comparison before an
//! input). The blocks are then drawn at `LONG_EDGE` in the shape of
//! the window itself, so that the phone can put the point of the click where it is: the last block of a
//! row is mostly cut. Encoding: 8-bit RGB, not interlaced, only IHDR, IDAT and IEND. Any error means no
//! picture, and then no click the phone could approve.

/// What native deposits for the phone. It never goes to the webview, to a file or to a log.
#[derive(Clone, PartialEq)]
pub struct Picture {
    pub png_base64: String,
    pub sha256: String,
}

impl std::fmt::Debug for Picture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Picture({})", self.sha256)
    }
}

#[cfg(any(test, native_computer))]
pub use make::{pixels, redacted, Spot};
#[cfg(any(test, target_os = "macos"))]
pub use make::{encode_smooth, LONG_EDGE, MAX_SOURCE_PIXELS};

#[cfg(any(test, native_computer))]
mod make {
    use super::Picture;
    use base64::Engine;
    use sha2::{Digest, Sha256};

    const MAX_COLUMNS: usize = 64;
    const MIN_CELL: f64 = 24.0;
    /// The longer side of the picture. The platform takes up to 2048.
    pub const LONG_EDGE: usize = 1024;
    const MAX_BYTES: usize = 512 * 1024;
    /// Larger captures are refused, not decoded.
    pub const MAX_SOURCE_PIXELS: usize = 64_000_000;

    /// The redacted picture of the capture `source` (a PNG) with `scale` pixels per point. None = it
    /// cannot be made.
    pub fn redacted(source: &[u8], scale: f64) -> Option<Picture> {
        let (width, height, rgb) = draw(&blocks(source, scale)?)?;
        let png = encode(width, height, &rgb)?;
        Some(Picture {
            sha256: crate::computer_dispatch::hex(&Sha256::digest(&png)),
            png_base64: base64::engine::general_purpose::STANDARD.encode(&png),
        })
    }

    /// A capture as macOS or the driver gave it, to compare two of them.
    pub struct Pixels {
        width: usize,
        height: usize,
        /// Bytes per pixel.
        size: usize,
        kind: (png::ColorType, png::BitDepth),
        data: Vec<u8>,
    }

    /// Where two captures differ, in pixels: left, top, right and bottom, the last two not in it.
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct Spot(usize, usize, usize, usize);

    /// A caret is no wider and no higher, in points.
    const CARET: (f64, f64) = (4.0, 40.0);

    /// `None`: it cannot be read, or not every pixel by itself.
    pub fn pixels(source: &[u8]) -> Option<Pixels> {
        let mut decoder = png::Decoder::new(std::io::Cursor::new(source));
        decoder.set_transformations(png::Transformations::IDENTITY);
        let mut reader = decoder.read_info().ok()?;
        let (width, height, interlaced) = { let i = reader.info(); (i.width as usize, i.height as usize, i.interlaced) };
        let kind = reader.output_color_type();
        let deep = match kind.1 { png::BitDepth::Eight => 1, png::BitDepth::Sixteen => 2, _ => return None };
        if width == 0 || height == 0 || interlaced || kind.0 == png::ColorType::Indexed || width.checked_mul(height)? > MAX_SOURCE_PIXELS {
            return None;
        }
        let size = kind.0.samples() * deep;
        let mut data = vec![0; width * height * size];
        let info = reader.next_frame(&mut data).ok()?;
        (info.line_size == width * size && info.buffer_size() == data.len()).then_some(Pixels { width, height, size, kind, data })
    }

    impl Pixels {
        /// `None`: captures of another size or kind, or no pixel that differs.
        pub fn differs(&self, other: &Pixels) -> Option<Spot> {
            if (self.width, self.height, self.kind) != (other.width, other.height, other.kind) {
                return None;
            }
            let row = self.width * self.size;
            let mut spot: Option<Spot> = None;
            for (y, (a, b)) in self.data.chunks_exact(row).zip(other.data.chunks_exact(row)).enumerate() {
                if a == b {
                    continue;
                }
                let first = a.iter().zip(b).position(|(a, b)| a != b)? / self.size;
                let last = a.iter().zip(b).rposition(|(a, b)| a != b)? / self.size;
                let line = Spot(first, y, last + 1, y + 1);
                spot = Some(spot.map_or(line, |s| s.with(line)));
            }
            spot
        }
        /// Pixels per point of a window of this size in points.
        pub fn scale(&self, points: (f64, f64)) -> f64 {
            self.width as f64 / points.0
        }
    }

    impl Spot {
        /// The smallest one that holds both.
        pub fn with(self, other: Spot) -> Spot {
            Spot(self.0.min(other.0), self.1.min(other.1), self.2.max(other.2), self.3.max(other.3))
        }
        pub fn is_caret(self, scale: f64) -> bool {
            (0.5..=8.0).contains(&scale) && (self.2 - self.0) as f64 <= CARET.0 * scale && (self.3 - self.1) as f64 <= CARET.1 * scale
        }
    }

    /// The averages of a capture of `width` x `height` pixels in blocks of `cell` pixels.
    pub(super) struct Blocks {
        pub width: usize,
        pub height: usize,
        pub cell: usize,
        pub columns: usize,
        pub rows: usize,
        pub rgb: Vec<u8>,
    }

    /// Every pixel shows the block that the capture has at that place.
    pub(super) fn draw(b: &Blocks) -> Option<(u32, u32, Vec<u8>)> {
        // One colour for every block, no more and no less: a short list would put blocks at wrong places.
        if b.rgb.len() != b.columns * b.rows * 3 {
            return None;
        }
        let long = b.width.max(b.height);
        let side = |n: usize| ((n * LONG_EDGE) as f64 / long as f64).round() as usize;
        let (width, height) = (side(b.width), side(b.height));
        // So thin that rounding bends the shape: the point would be drawn at another place.
        let bent = (width * b.height) as f64 / (height * b.width) as f64;
        if width == 0 || height == 0 || !(0.99..=1.01).contains(&bent) {
            return None;
        }
        let at = |n: usize, of: usize, source: usize| ((2 * n + 1) * source / (2 * of)).min(source - 1) / b.cell;
        let mut out = Vec::with_capacity(width * height * 3);
        for y in 0..height {
            let row = at(y, height, b.height) * b.columns;
            for x in 0..width {
                let from = (row + at(x, width, b.width)) * 3;
                out.extend_from_slice(b.rgb.get(from..from + 3)?);
            }
        }
        Some((width as u32, height as u32, out))
    }

    /// Block averages as 8-bit RGB. Transparency is ignored: the result is opaque.
    pub(super) fn blocks(source: &[u8], scale: f64) -> Option<Blocks> {
        if !(0.5..=8.0).contains(&scale) {
            return None; // no screen: the block size would mean nothing
        }
        let mut decoder = png::Decoder::new(std::io::Cursor::new(source));
        decoder.set_transformations(png::Transformations::normalize_to_color8());
        let mut reader = decoder.read_info().ok()?;
        let (w, h, interlaced) = { let i = reader.info(); (i.width as usize, i.height as usize, i.interlaced) };
        if w == 0 || h == 0 || interlaced || w.checked_mul(h)? > MAX_SOURCE_PIXELS {
            return None;
        }
        let samples = reader.output_color_type().0.samples();
        // Gray and gray with alpha carry one value for all three colours.
        let (green, blue) = if samples >= 3 { (1, 2) } else { (0, 0) };
        let cell = ((MIN_CELL * scale).ceil() as usize).max(w.div_ceil(MAX_COLUMNS));
        let (columns, rows) = (w.div_ceil(cell), h.div_ceil(cell));
        if rows > LONG_EDGE {
            return None;
        }
        let mut out = Vec::with_capacity(columns * rows * 3);
        for block_row in 0..rows {
            let lines = cell.min(h - block_row * cell);
            let mut sums = vec![[0u64; 3]; columns];
            for _ in 0..lines {
                let line = reader.next_row().ok()??;
                let line = line.data();
                if line.len() != w * samples {
                    return None;
                }
                for (x, pixel) in line.chunks_exact(samples).enumerate() {
                    let sum = &mut sums[x / cell];
                    sum[0] += u64::from(pixel[0]);
                    sum[1] += u64::from(pixel[green]);
                    sum[2] += u64::from(pixel[blue]);
                }
            }
            for (column, sum) in sums.iter().enumerate() {
                let pixels = lines * cell.min(w - column * cell);
                // 16 levels, so that block values cannot be turned back into strokes.
                out.extend(sum.iter().map(|s| ((*s as f64 / pixels as f64 / 17.0).round() * 17.0) as u8));
            }
        }
        // The rest of the file must be sound too: a cut or damaged capture is no capture.
        reader.finish().ok()?;
        Some(Blocks { width: w, height: h, cell, columns, rows, rgb: out })
    }

    pub(super) fn encode(width: u32, height: u32, rgb: &[u8]) -> Option<Vec<u8>> {
        encode_with(width, height, rgb, png::Filter::NoFilter)
    }

    /// For the pixels of a window instead of flat blocks (`computer_look`).
    #[cfg(any(test, target_os = "macos"))]
    pub fn encode_smooth(width: u32, height: u32, rgb: &[u8]) -> Option<Vec<u8>> {
        encode_with(width, height, rgb, png::Filter::Adaptive)
    }

    fn encode_with(width: u32, height: u32, rgb: &[u8], filter: png::Filter) -> Option<Vec<u8>> {
        if width as usize > LONG_EDGE || height as usize > LONG_EDGE {
            return None;
        }
        let mut out = Vec::new();
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Balanced);
        encoder.set_filter(filter);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(rgb).ok()?;
        writer.finish().ok()?;
        (out.len() <= MAX_BYTES).then_some(out)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::make::{draw, encode, LONG_EDGE};
    use super::*;
    use base64::Engine;
    use sha2::{Digest, Sha256};

    fn blocks(source: &[u8], scale: f64) -> Option<(usize, usize, Vec<u8>)> {
        super::make::blocks(source, scale).map(|b| (b.columns, b.rows, b.rgb))
    }

    /// Pixels per point that make blocks of 16 pixels, for the arithmetic.
    const S: f64 = 16.0 / 24.0;

    pub(crate) fn capture(w: u32, h: u32, color: png::ColorType, pixel: impl Fn(u32, u32) -> Vec<u8>) -> Vec<u8> {
        let mut out = Vec::new();
        let mut e = png::Encoder::new(&mut out, w, h);
        e.set_color(color);
        e.set_depth(png::BitDepth::Eight);
        let mut writer = e.write_header().unwrap();
        let data: Vec<u8> = (0..h).flat_map(|y| (0..w).map(move |x| (x, y))).flat_map(|(x, y)| pixel(x, y)).collect();
        writer.write_image_data(&data).unwrap();
        writer.finish().unwrap();
        out
    }

    /// White, with a black line one pixel wide: "text".
    fn text() -> Vec<u8> {
        capture(480, 300, png::ColorType::Rgba, |x, y| if x == 200 && (100..140).contains(&y) { vec![0, 0, 0, 255] } else { vec![255; 4] })
    }

    fn chunks(png: &[u8]) -> Vec<(String, Vec<u8>)> {
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let (mut at, mut out) = (8, vec![]);
        while at < png.len() {
            let len = u32::from_be_bytes(png[at..at + 4].try_into().unwrap()) as usize;
            out.push((String::from_utf8(png[at + 4..at + 8].to_vec()).unwrap(), png[at + 8..at + 8 + len].to_vec()));
            at += 12 + len;
        }
        assert_eq!(at, png.len(), "nothing after the last chunk");
        out
    }

    #[test]
    fn text_is_not_readable_in_the_picture() {
        let (w, h, rgb) = blocks(&text(), S).unwrap();
        assert_eq!((w, h, rgb.len()), (30, 19, 30 * 19 * 3));
        assert!(rgb.iter().all(|v| v % 17 == 0), "16 levels");
        assert!(*rgb.iter().min().unwrap() > 200, "a thin dark line is no dark pixel");
    }

    /// Seven-segment digits, `height` points high, on a screen with `scale` pixels per point.
    fn digit(n: usize, height: f64, scale: f64) -> Vec<u8> {
        const ON: [u8; 10] = [0b1110111, 0b0100100, 0b1011101, 0b1101101, 0b0101110, 0b1101011, 0b1111011, 0b0100101, 0b1111111, 0b1101111];
        let (w, h) = (height * 0.55 * scale, height * scale);
        let pen = h / 9.0;
        capture((240.0 * scale) as u32, (144.0 * scale) as u32, png::ColorType::Rgb, move |x, y| {
            let (x, y) = (f64::from(x) - 60.0 * scale, f64::from(y) - 50.0 * scale);
            let inside = (0.0..w).contains(&x) && (0.0..h).contains(&y);
            let (top, middle, bottom) = (y < pen, (y - h / 2.0).abs() < pen / 2.0, y > h - pen);
            let (left, right, upper) = (x < pen, x > w - pen, y < h / 2.0);
            let lit = [top, left && upper, right && upper, middle, left && !upper, right && !upper, bottom];
            // Bits, lowest first: top, upper left, upper right, middle, lower left, lower right, bottom.
            let on = [0, 1, 2, 3, 4, 5, 6].iter().any(|&s| lit[s] && ON[n] >> s & 1 == 1);
            vec![if inside && on { 0 } else { 255 }; 3]
        })
    }

    #[test]
    fn a_large_code_covers_two_by_three_blocks_at_most_on_every_screen() {
        for scale in [1.0, 2.0, 3.0] {
            for n in 0..10 {
                let (w, _, rgb) = blocks(&digit(n, 35.0, scale), scale).unwrap();
                assert_eq!(w, 10, "24 points per block at scale {scale}");
                let touched: Vec<usize> = rgb.chunks(3).enumerate().filter(|(_, p)| p[0] < 255).map(|(i, _)| i).collect();
                let rows: std::collections::BTreeSet<usize> = touched.iter().map(|i| i / 10).collect();
                assert!(touched.len() <= 4 && rows.len() <= 2, "{n} at {scale}: {touched:?}");
            }
        }
        assert!([0.0, 0.1, 9.0, f64::NAN, f64::INFINITY].iter().all(|s| blocks(&text(), *s).is_none()));
    }

    #[test]
    fn each_block_is_the_rounded_average_of_its_own_pixels() {
        // 20 wide: a full block of 16 and a rest of 4; 17 high: a full block and one line.
        let source = capture(20, 17, png::ColorType::Rgb, |x, y| match (x < 16, y < 16) {
            (true, true) => vec![100, 0, 255],
            (false, true) => vec![0, 9, 8],
            (true, false) => vec![if x < 8 { 255 } else { 0 }, 34, 17],
            (false, false) => vec![255, 255, 255],
        });
        let (w, h, rgb) = blocks(&source, S).unwrap();
        assert_eq!((w, h), (2, 2));
        assert_eq!(rgb, [102, 0, 255, 0, 17, 0, 136, 34, 17, 255, 255, 255]);
    }

    #[test]
    fn a_wide_capture_has_at_most_64_columns_and_other_colour_types_work() {
        let (w, h, _) = blocks(&capture(1601, 30, png::ColorType::Rgb, |_, _| vec![1, 2, 3]), S).unwrap();
        assert_eq!((w, h), (62, 2));
        let (_, _, gray) = blocks(&capture(16, 16, png::ColorType::GrayscaleAlpha, |_, _| vec![170, 0]), S).unwrap();
        assert_eq!(gray, [170, 170, 170], "transparency is ignored");
        // 16 bits per sample, as a wide-gamut screen gives.
        let mut deep = Vec::new();
        let mut e = png::Encoder::new(&mut deep, 16, 16);
        e.set_color(png::ColorType::Rgba);
        e.set_depth(png::BitDepth::Sixteen);
        let mut writer = e.write_header().unwrap();
        writer.write_image_data(&[0x88u8, 0x12].repeat(16 * 16 * 4)).unwrap();
        writer.finish().unwrap();
        assert_eq!(blocks(&deep, S).unwrap().2, [136, 136, 136]);
    }

    #[test]
    fn the_picture_is_the_strict_png_the_platform_accepts_and_the_hash_is_of_its_bytes() {
        let raw = text();
        let picture = redacted(&raw, S).unwrap();
        let png = base64::engine::general_purpose::STANDARD.decode(&picture.png_base64).unwrap();
        let parts = chunks(&png);
        assert_eq!(parts.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(), ["IHDR", "IDAT", "IEND"]);
        assert_eq!(parts[0].1[8..], [8, 2, 0, 0, 0], "8-bit RGB, not interlaced");
        assert_eq!(picture.sha256, crate::computer_dispatch::hex(&Sha256::digest(&png)));
        assert_ne!(picture.sha256, crate::computer_dispatch::hex(&Sha256::digest(&raw)));
        // It decodes to the blocks, drawn in the shape of the capture.
        let mut reader = png::Decoder::new(std::io::Cursor::new(&png)).read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut pixels).unwrap();
        let drawn = draw(&super::make::blocks(&raw, S).unwrap()).unwrap();
        assert_eq!((drawn.0, drawn.1), (1024, 640), "480 x 300");
        assert_eq!((reader.info().width, reader.info().height, pixels), drawn);
        assert_eq!(format!("{picture:?}"), format!("Picture({})", picture.sha256), "a log never holds the picture");
        assert_eq!(redacted(&raw, S).unwrap(), picture, "the same capture gives the same hash");
    }

    #[test]
    fn a_place_in_the_window_is_the_same_place_in_the_picture() {
        // 20 x 17 with blocks of 16: the second column and row are cut to 4 pixels and 1 pixel.
        let source = capture(20, 17, png::ColorType::Rgb, |x, y| vec![if x < 16 { 0 } else { 255 }, if y < 16 { 0 } else { 255 }, 0]);
        let (w, h, rgb) = draw(&super::make::blocks(&source, S).unwrap()).unwrap();
        assert_eq!((w, h), (1024, 870));
        let pixel = |x: usize, y: usize| (rgb[(y * 1024 + x) * 3], rgb[(y * 1024 + x) * 3 + 1]);
        let (across, down) = (1024 * 16 / 20, 870 * 16 / 17);
        assert_eq!((pixel(0, 0), pixel(across - 1, down - 1)), ((0, 0), (0, 0)));
        assert_eq!((pixel(across + 1, 0), pixel(0, down + 1), pixel(1023, 869)), ((255, 0), (0, 255), (255, 255)));
        // A window so thin that its picture would have another shape.
        assert!(redacted(&capture(1600, 16, png::ColorType::Rgb, |_, _| vec![0; 3]), S).is_none());
        let tall = draw(&super::make::blocks(&capture(48, 480, png::ColorType::Rgb, |_, _| vec![0; 3]), S).unwrap()).unwrap();
        assert_eq!((tall.0, tall.1 as usize), (102, LONG_EDGE));
    }

    #[test]
    fn what_cannot_be_read_whole_gives_no_picture() {
        let raw = text();
        for bad in [&b""[..], b"not a png", &raw[..raw.len() / 2], &raw[..40]] {
            assert!(redacted(bad, S).is_none(), "{} bytes", bad.len());
        }
        let mut damaged = raw.clone();
        let middle = damaged.len() / 2;
        damaged[middle] ^= 0xff;
        assert!(redacted(&damaged, S).is_none());
        // The size is refused from the header, before any pixel is read.
        let mut huge = capture(16, 16, png::ColorType::Rgb, |_, _| vec![0; 3]);
        huge[16..20].copy_from_slice(&8001u32.to_be_bytes());
        huge[20..24].copy_from_slice(&8000u32.to_be_bytes());
        assert!(redacted(&huge, S).is_none());
    }

    #[test]
    fn an_oversize_picture_is_refused() {
        assert!(encode(1025, 1, &[0; 1025 * 3]).is_none());
        // Noise does not compress: 1000 x 600 is over 512 KiB.
        let mut x = 1u32;
        let noise: Vec<u8> = (0..1000 * 600 * 3).map(|_| { x ^= x << 13; x ^= x >> 17; x ^= x << 5; x as u8 }).collect();
        assert!(encode(1000, 600, &noise).is_none());
        assert!(encode(2, 1, &[0; 5]).is_none(), "the pixels must fit the size");
    }
}
