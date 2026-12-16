use crate::{
    Core, discovery::Skills, error, field, path_str, response, text, workspace::Workspace,
};
use anyhow::{Context, Result, bail, ensure};
use base64::prelude::*;
use globset::GlobBuilder;
use ignore::{WalkState, overrides::OverrideBuilder};
use image::ImageDecoder;
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::BinaryHeap, os::unix::fs::PermissionsExt, sync::Mutex};
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

const MAX_BYTES: usize = 50 * 1024;
const MAX_LINES: usize = 2000;
type ReadPath = (PathBuf, Option<PathBuf>);

impl Core {
    fn read_path(&self, w: &Workspace, input: &str) -> Result<ReadPath> {
        match w.resolve(&self.config, input, false) {
            Ok((_, path)) => Ok((path, None)),
            Err(e) => self
                .skills
                .lock()
                .unwrap()
                .entry(w.id.clone())
                .or_insert_with(|| Skills::discover(&self.config, w))
                .external(input)
                .ok_or(e),
        }
    }

    fn activate(&self, w: &Workspace, dir: Option<PathBuf>) {
        if let Some(dir) = dir
            && let Some(skills) = self.skills.lock().unwrap().get_mut(&w.id)
        {
            skills.activate(dir);
        }
    }

    pub(super) fn file_tool(
        &self,
        w: &Workspace,
        tool: &str,
        a: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let input = field(a, "path");
        let result = match tool {
            "multi_read" => return self.multi_read(w, a, cancel),
            "read_file" => {
                let (p, activate) = self.read_path(w, input)?;
                let result = read(&p, a);
                if result.is_ok() {
                    self.activate(w, activate);
                }
                result
            }
            "write_file" | "edit_file" => {
                let _guard = self.edits.lock().unwrap();
                ensure!(!cancel.is_cancelled(), "Request cancelled");
                let (_, p) = w.resolve(&self.config, input, true)?;
                if tool == "edit_file" {
                    edit(&p, a)
                } else {
                    write(&p, field(a, "content"))
                        .map(|()| text(format!("Successfully wrote to {}", p.display())))
                }
            }
            "list_directory" => list(&w.resolve(&self.config, input, false)?.1),
            "find_files" | "grep_files" => search(
                &w.resolve(&self.config, input, false)?.1,
                a,
                tool == "grep_files",
                cancel,
            ),
            _ => bail!("Unsupported tool"),
        };
        Ok(result.unwrap_or_else(error))
    }

    fn multi_read(&self, w: &Workspace, a: &Value, cancel: &CancellationToken) -> Result<Value> {
        let max = a["maxBytesPerFile"].as_u64().unwrap_or(256000) as usize;
        let budget = a["maxTotalBytes"].as_u64().unwrap_or(1000000) as usize;
        let mut estimated = 0;
        let mut used = 0;
        let mut ok = 0;
        let mut results = vec![];
        let mut lines = vec![];
        let mut activations = vec![];
        for entry in a["reads"].as_array().unwrap() {
            ensure!(!cancel.is_cancelled(), "Request cancelled");
            let input = field(entry, "path");
            let failure = |code: &str, message: String| json!({"path":input,"status":"error","error":{"code":code,"message":message.chars().take(1024).collect::<String>()}});
            let row = (|| {
                let (p, activate) = match self.read_path(w, input) {
                    Ok(path) => path,
                    Err(e) => return failure("access_denied", e.to_string()),
                };
                let sliced = entry.get("offset").is_some() || entry.get("limit").is_some();
                let estimate = if sliced {
                    0
                } else {
                    p.metadata().map_or(0, |m| (m.len() as usize).min(max))
                };
                if estimated + estimate > budget {
                    return failure(
                        "total_limit_exceeded",
                        format!("Total bytes limit {budget} exceeded (pre-flight)"),
                    );
                }
                estimated += estimate;
                let (mut content, cut) =
                    match read_batch(&p, entry, sliced, max) {
                        Ok(Some(value)) => value,
                        Ok(None) => return failure(
                            "binary_file",
                            "Binary file; multi_read returns text only. Use read_file for images."
                                .into(),
                        ),
                        Err(e) => return failure("read_error", e.to_string()),
                    };
                let truncated = cut || content.len() > max;
                content.truncate(content.floor_char_boundary(max));
                let bytes = content.len();
                if used + bytes > budget {
                    return failure(
                        "total_limit_exceeded",
                        format!("Total bytes limit {budget} exceeded"),
                    );
                }
                used += bytes;
                ok += 1;
                activations.push(activate);
                json!({"path":input,"canonicalPath":p,"status":"ok","content":content,"truncated":truncated,"bytes":bytes})
            })();
            lines.push(if row["status"] == "ok" {
                format!(
                    "OK {input} ({} bytes{})",
                    row["bytes"],
                    if row["truncated"] == true {
                        ", truncated"
                    } else {
                        ""
                    }
                )
            } else {
                format!("ERROR {input}: {}", field(&row["error"], "message"))
            });
            results.push(row);
        }
        // A batch cannot activate a reference for an earlier or later item in that batch.
        for dir in activations {
            self.activate(w, dir);
        }
        let total = results.len();
        let summary = format!(
            "multi_read: {total} files, {ok} ok, {} error, totalBytes={used}\n{}",
            total - ok,
            lines.join("\n")
        );
        let mut result = response(
            &summary,
            json!({"result":summary,"results":results,"totalBytes":used}),
        );
        result["isError"] = json!(ok == 0);
        Ok(result)
    }
}

fn file(path: &Path) -> Result<File> {
    ensure!(
        path.metadata()?.is_file(),
        "Not a regular file: {}",
        path.display()
    );
    Ok(File::open(path)?)
}

fn read_batch(path: &Path, a: &Value, sliced: bool, max: usize) -> Result<Option<(String, bool)>> {
    if sliced {
        let r = read(path, a)?;
        return Ok(Some((
            field(&r["content"][0], "text").into(),
            r["details"]["truncation"]["truncated"] == true,
        )));
    }
    let mut buf = vec![];
    file(path)?.take((max + 4) as u64).read_to_end(&mut buf)?;
    if buf.iter().take(8192).any(|&b| b == 0) {
        return Ok(None);
    }
    Ok(Some((
        String::from_utf8_lossy(&buf).into_owned(),
        buf.len() > max,
    )))
}

fn image_type(buf: &[u8]) -> Option<&'static str> {
    if buf.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if buf.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if buf.starts_with(b"GIF87a") || buf.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if buf.starts_with(b"RIFF") && buf.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if buf.starts_with(b"BM") && buf.len() > 26 && buf[6..10] == [0; 4] {
        Some("image/bmp")
    } else {
        None
    }
}

// Reserve room for base64 expansion, metadata and the node envelope.
fn fit_image(bytes: Vec<u8>, mime: &'static str) -> Result<(Vec<u8>, &'static str)> {
    const MAX_IMAGE: usize = 750 * 1024;
    let reader = || image::ImageReader::new(std::io::Cursor::new(&bytes)).with_guessed_format();
    let (width, height) = reader()?.into_dimensions()?;
    if bytes.len() <= MAX_IMAGE && width.max(height) <= 2000 {
        return Ok((bytes, mime));
    }
    let mut decoder = reader()?.into_decoder()?;
    let orientation = decoder.orientation()?;
    let mut source = image::DynamicImage::from_decoder(decoder)?;
    source.apply_orientation(orientation);
    let mut max = 2000;
    loop {
        if source.width().max(source.height()) > max {
            source = source.thumbnail(max, max);
        }
        let mut output = Vec::new();
        let mime = if source.color().has_alpha() {
            source.write_to(
                &mut std::io::Cursor::new(&mut output),
                image::ImageFormat::Png,
            )?;
            "image/png"
        } else {
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 85)
                .encode_image(&source.to_rgb8())?;
            "image/jpeg"
        };
        if output.len() <= MAX_IMAGE {
            return Ok((output, mime));
        }
        ensure!(max > 256, "Image too large");
        max = max * 3 / 4;
    }
}

fn read(path: &Path, a: &Value) -> Result<Value> {
    let handle = file(path).map_err(|e| {
        if e.downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
        {
            anyhow::anyhow!(
                "ENOENT: no such file or directory, access '{}'",
                path.display()
            )
        } else {
            e
        }
    })?;
    let mut reader = BufReader::new(handle);
    if let Some(mime) = image_type(reader.fill_buf()?) {
        let mut image = vec![];
        reader.take(16 * 1024 * 1024 + 1).read_to_end(&mut image)?;
        ensure!(image.len() <= 16 * 1024 * 1024, "Image too large");
        let (image, mime) = fit_image(image, mime)?;
        let mut result = text(format!("Read image file [{mime}]"));
        result["content"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"image","data":BASE64_STANDARD.encode(image),"mimeType":mime}));
        return Ok(result);
    }
    let offset = a["offset"].as_u64().unwrap_or(1) as usize;
    let limit = a["limit"].as_u64().unwrap_or(u64::MAX) as usize;
    let mut total = 1usize;
    let mut lines = vec![];
    let mut bytes = 0;
    let mut first_size = 0;
    let mut cut = None;
    let mut line = vec![];
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line)?;
        let more = line.last() == Some(&b'\n');
        if more {
            line.pop();
        }
        if total >= offset && total - offset < limit && cut.is_none() {
            let s = String::from_utf8_lossy(&line);
            if total == offset {
                first_size = s.len();
            }
            if lines.len() == MAX_LINES {
                cut = Some("lines");
            } else if bytes + s.len() + usize::from(!lines.is_empty()) > MAX_BYTES {
                cut = Some("bytes");
            } else {
                bytes += s.len() + usize::from(!lines.is_empty());
                lines.push(s.into_owned());
            }
        }
        if n == 0 || !more {
            break;
        }
        total += 1;
    }
    ensure!(
        offset <= total,
        "Offset {offset} is beyond end of file ({total} lines total)"
    );
    let next = offset + lines.len();
    let mut out = lines.join("\n");
    if let Some(by) = cut {
        let detail = json!({"truncated":true,"truncatedBy":by,"content":out,"outputLines":lines.len(),"outputBytes":bytes,"firstLineExceedsLimit":lines.is_empty(),"totalLines":total});
        if lines.is_empty() {
            out = format!(
                "[Line {offset} is {:.1}KB, exceeds 50.0KB limit. Use bash: sed -n '{offset}p' {} | head -c {MAX_BYTES}]",
                first_size as f64 / 1024.,
                path.display()
            );
        } else {
            out.push_str(&format!(
                "\n\n[Showing lines {offset}-{} of {total}{}. Use offset={next} to continue.]",
                next - 1,
                if by == "bytes" { " (50.0KB limit)" } else { "" }
            ));
        }
        let mut r = text(out);
        r["details"] = json!({"truncation":detail});
        Ok(r)
    } else {
        if next <= total {
            out.push_str(&format!(
                "\n\n[{} more lines in file. Use offset={next} to continue.]",
                total - next + 1
            ));
        }
        Ok(text(out))
    }
}

fn write(path: &Path, content: &str) -> Result<()> {
    let parent = path.parent().context("Missing parent")?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::Builder::new();
    if !path.try_exists()? {
        temp.permissions(fs::Permissions::from_mode(0o666));
    }
    let mut tmp = temp.tempfile_in(parent)?;
    if let Ok(meta) = path.metadata() {
        ensure!(
            meta.is_file() && !meta.permissions().readonly(),
            "File is not writable"
        );
        tmp.as_file().set_permissions(meta.permissions())?;
    }
    tmp.write_all(content.as_bytes())?;
    tmp.persist(path)?;
    Ok(())
}

fn edit(path: &Path, a: &Value) -> Result<Value> {
    let mut original = String::new();
    file(path)?.read_to_string(&mut original)?;
    let crlf = original
        .split_once('\n')
        .is_some_and(|(first, _)| first.ends_with('\r'));
    let bom = original.starts_with('\u{feff}');
    let before = original
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n");
    let mut changes = vec![];
    for (i, e) in a["edits"].as_array().unwrap().iter().enumerate() {
        let old = field(e, "oldText").replace("\r\n", "\n");
        ensure!(!old.is_empty(), "edits[{i}].oldText must not be empty");
        let mut matches = before.match_indices(&old);
        let (start,_)=matches.next().with_context(||format!("Could not find edits[{i}] in {}. The oldText must match exactly including all whitespace and newlines.",path.display()))?;
        ensure!(
            matches.next().is_none(),
            "Each oldText must be unique. Please provide more context to make it unique."
        );
        changes.push((
            start,
            start + old.len(),
            field(e, "newText").replace("\r\n", "\n"),
        ));
    }
    changes.sort_by_key(|c| c.0);
    ensure!(
        changes.windows(2).all(|p| p[0].1 <= p[1].0),
        "Edits overlap"
    );
    let mut after = before.clone();
    for (start, end, new) in changes.iter().rev() {
        after.replace_range(*start..*end, new);
    }
    ensure!(after != before, "No changes made");
    let name = path_str(path)?;
    let details = edit_details(name, &before, &after);
    let mut content = if crlf {
        after.replace('\n', "\r\n")
    } else {
        after
    };
    if bom {
        content.insert(0, '\u{feff}');
    }
    write(path, &content)?;
    let mut result = text(format!(
        "Successfully replaced {} block(s) in {name}.",
        changes.len()
    ));
    result["details"] = details;
    Ok(result)
}

// Cards display numbered lines, while patch consumers need explicit hunk counts.
fn edit_details(name: &str, before: &str, after: &str) -> Value {
    use std::fmt::Write as _;
    let diff = similar::TextDiff::from_lines(before, after);
    let width = before
        .split('\n')
        .count()
        .max(after.split('\n').count())
        .to_string()
        .len();
    let gap = format!(" {:width$} ...", "");
    let mut display = Vec::new();
    let mut patch = format!("--- {name}\n+++ {name}\n");
    let mut first = None;
    let mut end = 0;
    for hunk in diff.unified_diff().context_radius(4).iter_hunks() {
        let ops = hunk.ops();
        let start = &ops[0];
        let last = &ops[ops.len() - 1];
        let old = start.old_range().start..last.old_range().end;
        let new = start.new_range().start..last.new_range().end;
        if old.start > end {
            display.push(gap.clone());
        }
        end = old.end;
        writeln!(
            patch,
            "@@ -{},{} +{},{} @@",
            old.start + usize::from(!old.is_empty()),
            old.len(),
            new.start + usize::from(!new.is_empty()),
            new.len()
        )
        .unwrap();
        let mut next = new.start + 1;
        for change in hunk.iter_changes() {
            let tag = change.tag();
            if tag != similar::ChangeTag::Equal {
                first.get_or_insert(next);
            }
            let number = change.old_index().map_or(next, |i| i + 1);
            let line = change.value();
            display.push(format!(
                "{tag}{number:width$} {}",
                line.trim_end_matches('\n')
            ));
            write!(patch, "{tag}{line}").unwrap();
            if change.missing_newline() {
                patch.push_str("\n\\ No newline at end of file\n");
            }
            if change.new_index().is_some() {
                next += 1;
            }
        }
    }
    if diff.old_slice(end).is_some() {
        display.push(gap);
    }
    json!({"diff":display.join("\n"),"patch":patch,"firstChangedLine":first})
}

fn bounded(mut rows: Vec<String>, limit: usize, kind: &str, empty: &str) -> Value {
    if rows.is_empty() {
        return text(empty);
    }
    let limited = rows.len() > limit;
    rows.truncate(limit);
    let mut out = rows.join("\n");
    let mut notices = vec![];
    if limited {
        notices.push(format!("{limit} {kind} limit reached"));
    }
    if out.len() > MAX_BYTES {
        out.truncate(out.floor_char_boundary(MAX_BYTES));
        notices.push("50.0KB limit reached".into());
    }
    if !notices.is_empty() {
        out.push_str(&format!("\n\n[{}]", notices.join(". ")));
    }
    text(out)
}

fn list(path: &Path) -> Result<Value> {
    let mut entries = vec![];
    for entry in fs::read_dir(path)? {
        let e = entry?;
        let mut name = e.file_name().to_string_lossy().into_owned();
        if e.file_type()?.is_dir() {
            name.push('/');
        }
        entries.push(name);
    }
    entries.sort_by_cached_key(|s| s.to_lowercase());
    Ok(bounded(entries, 500, "entries", "(empty directory)"))
}

fn search(path: &Path, a: &Value, grep: bool, cancel: &CancellationToken) -> Result<Value> {
    ensure!(path.exists(), "Path does not exist: {}", path.display());
    let pattern = field(a, "pattern");
    let re = grep.then(|| Regex::new(pattern)).transpose()?;
    let mut walk = ignore::WalkBuilder::new(path);
    walk.hidden(false)
        .threads(4)
        .filter_entry(|e| e.file_name() != ".git");
    let glob = if grep {
        if let Some(include) = a["include"].as_str() {
            let mut globs = OverrideBuilder::new(path);
            globs.add(include)?;
            walk.overrides(globs.build()?);
        }
        None
    } else {
        Some(
            GlobBuilder::new(&format!("**/{pattern}"))
                .case_insensitive(!pattern.chars().any(char::is_uppercase))
                .literal_separator(true)
                .build()?
                .compile_matcher(),
        )
    };
    let limit = if grep { 100 } else { 1000 };
    // Keep the first N sorted results plus one overflow marker, independent
    // of worker scheduling. Later lines in a rejected file can be skipped.
    let rows = Mutex::new(BinaryHeap::new());
    let push = |path: &Path, line: usize, text: String| {
        let mut rows = rows.lock().unwrap();
        rows.push((path.to_owned(), line, text));
        if rows.len() <= limit + 1 {
            return false;
        }
        let (removed, _, _) = rows.pop().unwrap();
        removed == path
    };
    walk.build_parallel().run(|| {
        Box::new(|entry| {
            if cancel.is_cancelled() {
                return WalkState::Quit;
            }
            let Ok(entry) = entry else {
                return WalkState::Continue;
            };
            let Some(kind) = entry.file_type() else {
                return WalkState::Continue;
            };
            let p = entry.path();
            let relative = if p == path {
                Path::new(entry.file_name())
            } else {
                p.strip_prefix(path).unwrap_or(p)
            };
            if let Some(glob) = &glob {
                if entry.depth() > 0 && glob.is_match(relative) {
                    let slash = if kind.is_dir() { "/" } else { "" };
                    push(relative, 0, format!("{}{slash}", relative.display()));
                }
            } else if kind.is_file()
                && let Some(re) = &re
            {
                {
                    let rows = rows.lock().unwrap();
                    if rows.len() > limit
                        && rows
                            .peek()
                            .is_some_and(|(last, _, _)| relative > last.as_path())
                    {
                        return WalkState::Continue;
                    }
                }
                let Ok(handle) = File::open(p) else {
                    return WalkState::Continue;
                };
                for (i, line) in BufReader::new(handle).split(b'\n').enumerate() {
                    if cancel.is_cancelled() {
                        return WalkState::Quit;
                    }
                    let Ok(line) = line else { break };
                    if line.contains(&0) {
                        break;
                    }
                    let line = String::from_utf8_lossy(&line);
                    if re.is_match(&line) {
                        let mut line = line
                            .trim_end_matches('\r')
                            .chars()
                            .take(501)
                            .collect::<String>();
                        if line.chars().count() > 500 {
                            line.pop();
                            line.push_str("... [truncated]");
                        }
                        if push(
                            relative,
                            i,
                            format!("{}:{}: {line}", relative.display(), i + 1),
                        ) {
                            break;
                        }
                    }
                }
            }
            WalkState::Continue
        })
    });
    ensure!(!cancel.is_cancelled(), "Request cancelled");
    let rows = rows.into_inner().unwrap().into_sorted_vec();
    let output = rows.into_iter().map(|(_, _, s)| s).collect();
    Ok(if grep {
        bounded(output, limit, "matches", "No matches found")
    } else {
        bounded(output, limit, "results", "No files found matching pattern")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageEncoder, RgbImage, Rgba, RgbaImage};

    #[test]
    fn resized_photo_keeps_exif_orientation() {
        let mut bytes = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new(&mut bytes);
        // Little-endian TIFF with one Orientation entry (6 = rotate 90 degrees).
        encoder
            .set_exif_metadata(
                b"II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0".to_vec(),
            )
            .unwrap();
        encoder.encode_image(&RgbImage::new(2400, 120)).unwrap();
        let (output, _) = fit_image(bytes, "image/jpeg").unwrap();
        let photo = image::load_from_memory(&output).unwrap();
        assert_eq!((photo.width(), photo.height()), (100, 2000));
    }

    #[test]
    fn resized_transparent_graphic_keeps_dark_ink_visible() {
        let image = RgbaImage::from_fn(2400, 120, |x, _| {
            Rgba([0, 0, 0, if x < 1200 { 0 } else { 255 }])
        });
        let mut bytes = std::io::Cursor::new(Vec::new());
        image.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        let (output, _) = fit_image(bytes.into_inner(), "image/png").unwrap();
        let graphic = image::load_from_memory(&output).unwrap().to_rgba8();
        let bg = graphic.get_pixel(50, 50);
        let ink = graphic.get_pixel(1500, 50);
        assert!(bg[3] == 0 || bg[0] > 245);
        assert!(ink[3] == 255 && ink[0] < 10);
    }

    #[test]
    fn lowercase_glob_matches_all_cases() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("README.md"), "").unwrap();
        let find = |pattern: &str| {
            search(
                dir.path(),
                &json!({"pattern":pattern}),
                false,
                &CancellationToken::new(),
            )
            .unwrap()["content"][0]["text"]
                .clone()
        };
        assert_eq!(find("readme.md"), "README.md");
        assert_ne!(find("Readme.md"), "README.md");
    }

    #[test]
    fn search_limit_keeps_the_first_sorted_matches() {
        let dir = tempfile::tempdir().unwrap();
        for n in (0..8).rev() {
            let path = dir.path().join(n.to_string());
            fs::create_dir(&path).unwrap();
            fs::write(path.join("file"), "match\n".repeat(150)).unwrap();
        }
        let result = search(
            dir.path(),
            &json!({"pattern":"match"}),
            true,
            &CancellationToken::new(),
        )
        .unwrap();
        let text = result["content"][0]["text"].as_str().unwrap();
        assert_eq!(text.lines().next(), Some("0/file:1: match"));
        assert_eq!(text.lines().nth(99), Some("0/file:100: match"));
        assert!(text.contains("100 matches limit reached"));
    }
}
